import React, { useCallback, useEffect, useMemo, useState } from 'react';

export interface Cooperative {
  id: string;
  name: string;
  slug?: string;
}

export interface CooperativeDashboardProps {
  /** Cooperatives the authenticated user belongs to. */
  cooperatives: Cooperative[];
  /** Currently active cooperative id (from the authenticated session). */
  activeCooperativeId?: string;
  /** Optional callback invoked after a successful switch. */
  onCooperativeSwitched?: (cooperative: Cooperative) => void;
  /** Endpoint used to switch the active cooperative. Defaults to /api/session/cooperative. */
  switchEndpoint?: string;
  /** Optional fetch implementation (useful for testing). */
  fetcher?: typeof fetch;
  /** Render prop / children receiving the active cooperative. */
  children?: (active: Cooperative | undefined) => React.ReactNode;
}

interface SwitchCooperativeResponse {
  cooperativeId?: string;
  activeCooperativeId?: string;
}

const DEFAULT_SWITCH_ENDPOINT = '/api/session/cooperative';

export function CooperativeDashboard({
  cooperatives,
  activeCooperativeId,
  onCooperativeSwitched,
  switchEndpoint = DEFAULT_SWITCH_ENDPOINT,
  fetcher,
  children,
}: CooperativeDashboardProps) {
  const [selectedId, setSelectedId] = useState<string | undefined>(
    activeCooperativeId ?? cooperatives[0]?.id,
  );
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeCooperativeId) {
      setSelectedId(activeCooperativeId);
    }
  }, [activeCooperativeId]);

  const selectedCooperative = useMemo(
    () => cooperatives.find((c) => c.id === selectedId),
    [cooperatives, selectedId],
  );

  const handleChange = useCallback(
    async (event: React.ChangeEvent<HTMLSelectElement>) => {
      const nextId = event.target.value;
      const nextCooperative = cooperatives.find((c) => c.id === nextId);
      if (!nextCooperative || nextId === selectedId) {
        return;
      }

      const previousId = selectedId;
      setSelectedId(nextId);
      setError(null);
      setIsSwitching(true);

      try {
        const doFetch = fetcher ?? fetch;
        const response = await doFetch(switchEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ cooperativeId: nextId }),
        });

        if (!response.ok) {
          throw new Error(`Failed to switch cooperative (${response.status})`);
        }

        const data = (await response.json().catch(() => ({}))) as SwitchCooperativeResponse;
        const confirmedId = data.cooperativeId ?? data.activeCooperativeId ?? nextId;
        const confirmed =
          cooperatives.find((c) => c.id === confirmedId) ?? nextCooperative;

        setSelectedId(confirmed.id);
        onCooperativeSwitched?.(confirmed);
      } catch (err) {
        setSelectedId(previousId);
        setError(
          err instanceof Error ? err.message : 'Failed to switch cooperative',
        );
      } finally {
        setIsSwitching(false);
      }
    },
    [cooperatives, onCooperativeSwitched, selectedId, switchEndpoint, fetcher],
  );

  const showSelector = cooperatives.length > 1;

  return (
    <div className="cooperative-dashboard">
      {showSelector && (
        <div className="cooperative-selector" role="group" aria-label="Cooperative selector">
          <label htmlFor="cooperative-selector-select">Cooperative</label>
          <select
            id="cooperative-selector-select"
            value={selectedId ?? ''}
            onChange={handleChange}
            disabled={isSwitching}
            aria-busy={isSwitching}
          >
            {cooperatives.map((cooperative) => (
              <option key={cooperative.id} value={cooperative.id}>
                {cooperative.name}
              </option>
            ))}
          </select>
          {isSwitching && <span className="cooperative-selector__status">Switching…</span>}
          {error && (
            <span className="cooperative-selector__error" role="alert">
              {error}
            </span>
          )}
        </div>
      )}

      {children ? children(selectedCooperative) : null}
    </div>
  );
}

export default CooperativeDashboard;