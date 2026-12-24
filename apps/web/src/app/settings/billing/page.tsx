'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';

type Plan = 'free' | 'monthly' | 'annual';

interface BillingStatus {
  plan: Plan;
  metersUsed?: number;
  metersLimit?: number | null;
  readingsUsed?: number;
  readingsLimit?: number | null;
  currentPeriodEnd?: string | null;
}

interface Invoice {
  id: string;
  number?: string | null;
  amountPaid?: number | null;
  currency?: string | null;
  status?: string | null;
  created?: number | null;
  hostedInvoiceUrl?: string | null;
  invoicePdf?: string | null;
}

const PLAN_LABELS: Record<Plan, string> = {
  free: 'Free',
  monthly: 'Monthly',
  annual: 'Annual',
};

const PLAN_DETAILS: Record<Plan, { price: string; cadence: string; features: string[] }> = {
  free: {
    price: '$0',
    cadence: 'forever',
    features: ['1 meter', '100 readings / month'],
  },
  monthly: {
    price: '$29',
    cadence: 'per month',
    features: ['Unlimited meters', 'Unlimited readings', 'Priority support'],
  },
  annual: {
    price: '$290',
    cadence: 'per year',
    features: ['Unlimited meters', 'Unlimited readings', 'Priority support', '2 months free'],
  },
};

function formatCurrency(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount === null || amount === undefined) return '—';
  const code = (currency || 'usd').toUpperCase();
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: code,
    }).format(amount / 100);
  } catch {
    return `${(amount / 100).toFixed(2)} ${code}`;
  }
}

function formatDate(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export default function BillingSettingsPage() {
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [invoicesError, setInvoicesError] = useState<string | null>(null);

  const [checkoutPlan, setCheckoutPlan] = useState<'monthly' | 'annual' | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/billing/status', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to load billing status (${res.status})`);
      }
      const data = (await res.json()) as BillingStatus;
      setStatus(data);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to load billing status');
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const loadInvoices = useCallback(async () => {
    setInvoicesLoading(true);
    setInvoicesError(null);
    try {
      const res = await fetch('/api/billing/invoices', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to load invoices (${res.status})`);
      }
      const data = (await res.json()) as { invoices?: Invoice[] } | Invoice[];
      setInvoices(Array.isArray(data) ? data : data.invoices ?? []);
    } catch (err) {
      setInvoicesError(err instanceof Error ? err.message : 'Failed to load invoices');
    } finally {
      setInvoicesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadInvoices();
  }, [loadStatus, loadInvoices]);

  const handleUpgrade = async (plan: 'monthly' | 'annual') => {
    setCheckoutPlan(plan);
    setCheckoutError(null);
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Failed to start checkout (${res.status})`);
      }
      const data = (await res.json()) as { url?: string };
      if (!data.url) {
        throw new Error('Checkout session did not return a URL');
      }
      window.location.href = data.url;
    } catch (err) {
      setCheckoutError(err instanceof Error ? err.message : 'Failed to start checkout');
      setCheckoutPlan(null);
    }
  };

  const currentPlan: Plan = status?.plan ?? 'free';

  return (
    <main className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-6">
        <Link href="/settings" className="text-sm text-blue-600 hover:underline">
          ← Back to settings
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">Billing</h1>
        <p className="mt-1 text-sm text-gray-600">
          Manage your cooperative&apos;s SolarProof subscription plan and view invoices.
        </p>
      </div>

      <section className="mb-8 rounded-lg border border-gray-200 p-6">
        <h2 className="text-lg font-medium">Current plan</h2>

        {statusLoading && (
          <p className="mt-3 text-sm text-gray-500" role="status">
            Loading current plan…
          </p>
        )}

        {statusError && !statusLoading && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <p>{statusError}</p>
            <button
              type="button"
              onClick={() => void loadStatus()}
              className="mt-2 rounded border border-red-300 px-3 py-1 text-xs font-medium hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        )}

        {!statusLoading && !statusError && (
          <div className="mt-3 space-y-2 text-sm">
            <p>
              <span className="font-medium">Plan:</span> {PLAN_LABELS[currentPlan]}
            </p>
            {status?.metersLimit !== undefined && (
              <p>
                <span className="font-medium">Meters:</span>{' '}
                {status.metersUsed ?? 0} / {status.metersLimit === null ? 'Unlimited' : status.metersLimit}
              </p>
            )}
            {status?.readingsLimit !== undefined && (
              <p>
                <span className="font-medium">Readings this month:</span>{' '}
                {status.readingsUsed ?? 0} /{' '}
                {status.readingsLimit === null ? 'Unlimited' : status.readingsLimit}
              </p>
            )}
            {status?.currentPeriodEnd && (
              <p>
                <span className="font-medium">Current period ends:</span>{' '}
                {formatDate(status.currentPeriodEnd)}
              </p>
            )}
          </div>
        )}
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-lg font-medium">Plans</h2>
        {checkoutError && (
          <div className="mb-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {checkoutError}
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          {(Object.keys(PLAN_DETAILS) as Plan[]).map((plan) => {
            const details = PLAN_DETAILS[plan];
            const isCurrent = currentPlan === plan;
            const isPaid = plan === 'monthly' || plan === 'annual';
            return (
              <div
                key={plan}
                className={`rounded-lg border p-4 ${
                  isCurrent ? 'border-blue-500 ring-1 ring-blue-500' : 'border-gray-200'
                }`}
              >
                <h3 className="font-medium">{PLAN_LABELS[plan]}</h3>
                <p className="mt-1 text-2xl font-semibold">
                  {details.price}
                  <span className="ml-1 text-sm font-normal text-gray-500">{details.cadence}</span>
                </p>
                <ul className="mt-3 space-y-1 text-sm text-gray-600">
                  {details.features.map((feature) => (
                    <li key={feature}>• {feature}</li>
                  ))}
                </ul>
                <div className="mt-4">
                  {isCurrent ? (
                    <span className="inline-block rounded bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700">
                      Current plan
                    </span>
                  ) : isPaid ? (
                    <button
                      type="button"
                      onClick={() => void handleUpgrade(plan)}
                      disabled={checkoutPlan !== null}
                      className="w-full rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {checkoutPlan === plan ? 'Redirecting…' : `Upgrade to ${PLAN_LABELS[plan]}`}
                    </button>
                  ) : (
                    <span className="text-xs text-gray-500">Included by default</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-lg border border-gray-200 p-6">
        <h2 className="text-lg font-medium">Invoices</h2>

        {invoicesLoading && (
          <p className="mt-3 text-sm text-gray-500" role="status">
            Loading invoices…
          </p>
        )}

        {invoicesError && !invoicesLoading && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <p>{invoicesError}</p>
            <button
              type="button"
              onClick={() => void loadInvoices()}
              className="mt-2 rounded border border-red-300 px-3 py-1 text-xs font-medium hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        )}

        {!invoicesLoading && !invoicesError && invoices.length === 0 && (
          <p className="mt-3 text-sm text-gray-500">No invoices yet.</p>
        )}

        {!invoicesLoading && !invoicesError && invoices.length > 0 && (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-gray-500">
                  <th className="py-2 pr-4 font-medium">Date</th>
                  <th className="py-2 pr-4 font-medium">Invoice</th>
                  <th className="py-2 pr-4 font-medium">Amount</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium">Download</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((invoice) => (
                  <tr key={invoice.id} className="border-b border-gray-100">
                    <td className="py-2 pr-4">{formatDate(invoice.created)}</td>
                    <td className="py-2 pr-4">{invoice.number || invoice.id}</td>
                    <td className="py-2 pr-4">
                      {formatCurrency(invoice.amountPaid, invoice.currency)}
                    </td>
                    <td className="py-2 pr-4 capitalize">{invoice.status || '—'}</td>
                    <td className="py-2">
                      {invoice.invoicePdf || invoice.hostedInvoiceUrl ? (
                        <a
                          href={invoice.invoicePdf || invoice.hostedInvoiceUrl || '#'}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-blue-600 hover:underline"
                        >
                          View
                        </a>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}