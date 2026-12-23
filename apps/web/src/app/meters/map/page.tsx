'use client';

import { Suspense, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';

export interface MeterMapPoint {
  id: string;
  name: string;
  status: string;
  location_lat: number;
  location_lon: number;
}

const MeterMap = dynamic(() => import('@/components/MeterMap'), {
  ssr: false,
  loading: () => (
    <div
      className="h-[600px] w-full animate-pulse rounded-lg bg-gray-100"
      role="status"
      aria-live="polite"
      aria-label="Loading map"
    >
      <span className="sr-only">Loading map…</span>
    </div>
  ),
});

function hasCoordinates(meter: MeterMapPoint): boolean {
  return (
    typeof meter.location_lat === 'number' &&
    typeof meter.location_lon === 'number' &&
    Number.isFinite(meter.location_lat) &&
    Number.isFinite(meter.location_lon)
  );
}

export default function MeterMapPage() {
  const [meters, setMeters] = useState<MeterMapPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function loadMeters() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/meters');
        if (!res.ok) {
          throw new Error(`Failed to load meters (${res.status})`);
        }
        const data = await res.json();
        const list: MeterMapPoint[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.meters)
            ? data.meters
            : [];
        if (!cancelled) {
          setMeters(list);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load meters');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    loadMeters();
    return () => {
      cancelled = true;
    };
  }, []);

  const locatedMeters = meters.filter(hasCoordinates);

  return (
    <main className="mx-auto max-w-6xl px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-semibold text-gray-900">Meter Map</h1>
        <Link
          href="/meters"
          className="text-sm font-medium text-blue-600 hover:text-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
        >
          ← Back to meters
        </Link>
      </div>

      {loading && (
        <div
          className="h-[600px] w-full animate-pulse rounded-lg bg-gray-100"
          role="status"
          aria-live="polite"
          aria-label="Loading meters"
        >
          <span className="sr-only">Loading meters…</span>
        </div>
      )}

      {!loading && error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700"
        >
          <p className="font-medium">Unable to load meters.</p>
          <p className="mt-1">{error}</p>
        </div>
      )}

      {!loading && !error && locatedMeters.length === 0 && (
        <div
          role="status"
          className="rounded-lg border border-gray-200 bg-gray-50 p-6 text-center text-sm text-gray-600"
        >
          <p className="font-medium text-gray-900">
            No meters with geographic coordinates
          </p>
          <p className="mt-1">
            Meters need a latitude and longitude in their reading metadata to
            appear on the map.
          </p>
          <Link
            href="/meters"
            className="mt-4 inline-block text-sm font-medium text-blue-600 hover:text-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
          >
            View all meters
          </Link>
        </div>
      )}

      {!loading && !error && locatedMeters.length > 0 && (
        <section aria-label="Meter locations map">
          <p className="sr-only" aria-live="polite">
            {locatedMeters.length}{' '}
            {locatedMeters.length === 1 ? 'meter' : 'meters'} plotted on the map.
            Use the map pins to open a meter&apos;s detail page.
          </p>
          <Suspense
            fallback={
              <div
                className="h-[600px] w-full animate-pulse rounded-lg bg-gray-100"
                role="status"
                aria-live="polite"
                aria-label="Loading map"
              >
                <span className="sr-only">Loading map…</span>
              </div>
            }
          >
            <MeterMap meters={locatedMeters} />
          </Suspense>
        </section>
      )}
    </main>
  );
}