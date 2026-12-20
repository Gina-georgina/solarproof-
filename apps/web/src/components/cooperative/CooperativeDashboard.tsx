import React, { useCallback, useEffect, useMemo, useState } from 'react';

export interface SustainabilityReportSummary {
  period: string;
  totalKwhProduced: number;
  co2AvoidedKg: number;
  co2ConversionFactor: number;
  certificatesIssued: number;
  certificatesRetired: number;
}

export interface CooperativeDashboardProps {
  cooperativeId: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  initialPeriod?: string;
  onError?: (error: Error) => void;
}

type ReportFormat = 'pdf' | 'csv';

const DEFAULT_API_BASE_URL = '/api';

function formatNumber(value: number, maximumFractionDigits = 2): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits,
  });
}

function getDefaultPeriod(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function getFilenameFromDisposition(
  disposition: string | null,
  fallback: string,
): string {
  if (!disposition) {
    return fallback;
  }
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return fallback;
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
  if (plainMatch && plainMatch[1]) {
    return plainMatch[1];
  }
  return fallback;
}

export const CooperativeDashboard: React.FC<CooperativeDashboardProps> = ({
  cooperativeId,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl,
  initialPeriod,
  onError,
}) => {
  const [period, setPeriod] = useState<string>(initialPeriod ?? getDefaultPeriod());
  const [summary, setSummary] = useState<SustainabilityReportSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [downloadingFormat, setDownloadingFormat] = useState<ReportFormat | null>(null);

  const requestFetch = useMemo<typeof fetch>(() => {
    if (fetchImpl) {
      return fetchImpl;
    }
    return (...args: Parameters<typeof fetch>) => fetch(...args);
  }, [fetchImpl]);

  const reportEndpoint = useMemo(
    () =>
      `${apiBaseUrl.replace(/\/$/, '')}/cooperatives/${encodeURIComponent(
        cooperativeId,
      )}/sustainability-report`,
    [apiBaseUrl, cooperativeId],
  );

  const handleError = useCallback(
    (err: unknown) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      setError(normalized.message);
      if (onError) {
        onError(normalized);
      }
    },
    [onError],
  );

  const loadSummary = useCallback(async () => {
    if (!cooperativeId || !period) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ period });
      const response = await requestFetch(`${reportEndpoint}?${params.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`Failed to load sustainability report (${response.status})`);
      }
      const data = (await response.json()) as SustainabilityReportSummary;
      setSummary(data);
    } catch (err) {
      setSummary(null);
      handleError(err);
    } finally {
      setLoading(false);
    }
  }, [cooperativeId, period, reportEndpoint, requestFetch, handleError]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const handleDownload = useCallback(
    async (format: ReportFormat) => {
      if (!cooperativeId || !period) {
        return;
      }
      setDownloadingFormat(format);
      setError(null);
      try {
        const params = new URLSearchParams({ period, format });
        const response = await requestFetch(
          `${reportEndpoint}/export?${params.toString()}`,
          {
            method: 'GET',
            headers: {
              Accept:
                format === 'pdf'
                  ? 'application/pdf'
                  : 'text/csv, application/octet-stream',
            },
          },
        );
        if (!response.ok) {
          throw new Error(`Failed to export sustainability report (${response.status})`);
        }
        const blob = await response.blob();
        const fallbackName = `sustainability-report-${cooperativeId}-${period}.${format}`;
        const filename = getFilenameFromDisposition(
          response.headers.get('Content-Disposition'),
          fallbackName,
        );
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = filename;
          link.rel = 'noopener';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch (err) {
        handleError(err);
      } finally {
        setDownloadingFormat(null);
      }
    },
    [cooperativeId, period, reportEndpoint, requestFetch, handleError],
  );

  const co2Factor = summary?.co2ConversionFactor ?? 0.233;

  return (
    <section
      className="cooperative-dashboard"
      aria-labelledby="sustainability-report-heading"
    >
      <header className="cooperative-dashboard__header">
        <h2 id="sustainability-report-heading">Sustainability Report</h2>
        <div className="cooperative-dashboard__controls">
          <label htmlFor="sustainability-report-period">Period</label>
          <input
            id="sustainability-report-period"
            type="month"
            value={period}
            onChange={(event) => setPeriod(event.target.value)}
            aria-label="Report period"
          />
          <button
            type="button"
            onClick={() => void loadSummary()}
            disabled={loading}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {error && (
        <div className="cooperative-dashboard__error" role="alert">
          {error}
        </div>
      )}

      <div className="cooperative-dashboard__summary" aria-live="polite">
        {loading && !summary ? (
          <p>Loading sustainability report…</p>
        ) : summary ? (
          <dl className="sustainability-summary">
            <div className="sustainability-summary__item">
              <dt>Total kWh produced</dt>
              <dd>{formatNumber(summary.totalKwhProduced)} kWh</dd>
            </div>
            <div className="sustainability-summary__item">
              <dt>Estimated CO₂ avoided</dt>
              <dd>
                {formatNumber(summary.co2AvoidedKg)} kg
                <small> ({formatNumber(co2Factor, 3)} kg/kWh)</small>
              </dd>
            </div>
            <div className="sustainability-summary__item">
              <dt>Certificates issued</dt>
              <dd>{formatNumber(summary.certificatesIssued, 0)}</dd>
            </div>
            <div className="sustainability-summary__item">
              <dt>Certificates retired</dt>
              <dd>{formatNumber(summary.certificatesRetired, 0)}</dd>
            </div>
          </dl>
        ) : (
          <p>No sustainability data available for the selected period.</p>
        )}
      </div>

      <footer className="cooperative-dashboard__actions">
        <button
          type="button"
          onClick={() => void handleDownload('pdf')}
          disabled={downloadingFormat !== null}
          aria-label="Download sustainability report as PDF"
        >
          {downloadingFormat === 'pdf' ? 'Preparing PDF…' : 'Download PDF'}
        </button>
        <button
          type="button"
          onClick={() => void handleDownload('csv')}
          disabled={downloadingFormat !== null}
          aria-label="Download sustainability report as CSV"
        >
          {downloadingFormat === 'csv' ? 'Preparing CSV…' : 'Download CSV'}
        </button>
      </footer>
    </section>
  );
};

export default CooperativeDashboard;