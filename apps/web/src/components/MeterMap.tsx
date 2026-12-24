'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import type { Map as LeafletMap, Marker as LeafletMarker } from 'leaflet';

const MapContainer = dynamic(
  () => import('react-leaflet').then((mod) => mod.MapContainer),
  { ssr: false, loading: () => <MapSkeleton /> },
);
const TileLayer = dynamic(
  () => import('react-leaflet').then((mod) => mod.TileLayer),
  { ssr: false },
);
const Marker = dynamic(
  () => import('react-leaflet').then((mod) => mod.Marker),
  { ssr: false },
);
const Tooltip = dynamic(
  () => import('react-leaflet').then((mod) => mod.Tooltip),
  { ssr: false },
);

export interface MeterMapMeter {
  id: string;
  name?: string | null;
  status?: string | null;
  location_lat?: number | string | null;
  location_lon?: number | string | null;
}

export interface MeterMapProps {
  meters: MeterMapMeter[];
  height?: number | string;
  className?: string;
}

interface PlottedMeter {
  id: string;
  name: string;
  status: string;
  lat: number;
  lon: number;
}

function MapSkeleton() {
  return (
    <div
      className="flex h-full w-full items-center justify-center rounded-lg bg-gray-100"
      aria-hidden="true"
    >
      <span className="text-sm text-gray-500">Loading map…</span>
    </div>
  );
}

function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  return num;
}

function normalizeStatus(status: string | null | undefined): string {
  const value = (status ?? '').trim().toLowerCase();
  if (!value) return 'unknown';
  return value;
}

function statusLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'revoked':
      return 'Revoked';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

function statusColor(status: string): string {
  switch (status) {
    case 'active':
      return '#16a34a';
    case 'revoked':
      return '#dc2626';
    default:
      return '#6b7280';
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildPinIcon(status: string) {
  // Lazy import of leaflet so it is never evaluated during SSR.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const L = require('leaflet') as typeof import('leaflet');
  const color = statusColor(status);
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="28" height="40" viewBox="0 0 28 40" aria-hidden="true">
      <path d="M14 0C6.268 0 0 6.268 0 14c0 10.5 14 26 14 26s14-15.5 14-26C28 6.268 21.732 0 14 0z" fill="${color}" stroke="#ffffff" stroke-width="2"/>
      <circle cx="14" cy="14" r="5" fill="#ffffff"/>
    </svg>`;
  return L.divIcon({
    html: svg,
    className: 'meter-map-pin',
    iconSize: [28, 40],
    iconAnchor: [14, 40],
    tooltipAnchor: [0, -36],
  });
}

export default function MeterMap({ meters, height = 480, className }: MeterMapProps) {
  const router = useRouter();
  const [leafletReady, setLeafletReady] = useState(false);
  const mapRef = useRef<LeafletMap | null>(null);
  const markerRefs = useRef<Record<string, LeafletMarker | null>>({});

  const plotted = useMemo<PlottedMeter[]>(() => {
    const result: PlottedMeter[] = [];
    for (const meter of meters ?? []) {
      const lat = toNumber(meter.location_lat);
      const lon = toNumber(meter.location_lon);
      if (lat === null || lon === null) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      result.push({
        id: String(meter.id),
        name: meter.name?.trim() || `Meter ${meter.id}`,
        status: normalizeStatus(meter.status),
        lat,
        lon,
      });
    }
    return result;
  }, [meters]);

  useEffect(() => {
    let cancelled = false;
    // Load Leaflet CSS and the library itself on the client only.
    import('leaflet')
      .then(() => {
        if (cancelled) return;
        setLeafletReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setLeafletReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!leafletReady) return;
    // Ensure Leaflet's stylesheet is present (idempotent).
    const href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.crossOrigin = '';
      document.head.appendChild(link);
    }
  }, [leafletReady]);

  const center = useMemo<[number, number]>(() => {
    if (plotted.length === 0) return [0, 0];
    const lat = plotted.reduce((sum, m) => sum + m.lat, 0) / plotted.length;
    const lon = plotted.reduce((sum, m) => sum + m.lon, 0) / plotted.length;
    return [lat, lon];
  }, [plotted]);

  const bounds = useMemo<[[number, number], [number, number]] | null>(() => {
    if (plotted.length === 0) return null;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (const m of plotted) {
      if (m.lat < minLat) minLat = m.lat;
      if (m.lat > maxLat) maxLat = m.lat;
      if (m.lon < minLon) minLon = m.lon;
      if (m.lon > maxLon) maxLon = m.lon;
    }
    return [
      [minLat, minLon],
      [maxLat, maxLon],
    ];
  }, [plotted]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !leafletReady || !bounds) return;
    const [[minLat, minLon], [maxLat, maxLon]] = bounds;
    if (minLat === maxLat && minLon === maxLon) {
      map.setView([minLat, minLon], 12);
    } else {
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
    }
  }, [bounds, leafletReady]);

  const navigateToMeter = (id: string) => {
    router.push(`/meters/${encodeURIComponent(id)}`);
  };

  const containerStyle: React.CSSProperties = {
    height: typeof height === 'number' ? `${height}px` : height,
  };

  if (plotted.length === 0) {
    return (
      <div
        className={className}
        style={containerStyle}
        role="region"
        aria-label="Meter map"
      >
        <div className="flex h-full w-full flex-col items-center justify-center rounded-lg border border-dashed border-gray-300 bg-gray-50 p-6 text-center">
          <p className="text-base font-medium text-gray-700">
            No meters with location data
          </p>
          <p className="mt-1 text-sm text-gray-500">
            Meters will appear on the map once they have latitude and longitude
            coordinates recorded.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={className} style={containerStyle} role="region" aria-label="Meter map">
      <div className="sr-only" aria-live="polite">
        <h2>Meter map summary</h2>
        <p>
          {plotted.length} {plotted.length === 1 ? 'meter' : 'meters'} plotted on
          the map. Use the list below to open a meter.
        </p>
        <ul>
          {plotted.map((meter) => (
            <li key={meter.id}>
              <a href={`/meters/${encodeURIComponent(meter.id)}`}>
                {meter.name} — {statusLabel(meter.status)}
              </a>
            </li>
          ))}
        </ul>
      </div>

      <div className="relative h-full w-full overflow-hidden rounded-lg border border-gray-200">
        {!leafletReady ? (
          <MapSkeleton />
        ) : (
          <MapContainer
            ref={(instance) => {
              mapRef.current = instance;
            }}
            center={center}
            zoom={plotted.length === 1 ? 12 : 6}
            style={{ height: '100%', width: '100%' }}
            scrollWheelZoom
          >
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            {plotted.map((meter) => (
              <Marker
                key={meter.id}
                position={[meter.lat, meter.lon]}
                icon={buildPinIcon(meter.status)}
                keyboard
                alt={`${meter.name}, ${statusLabel(meter.status)}`}
                eventHandlers={{
                  click: () => navigateToMeter(meter.id),
                  keydown: (event: KeyboardEvent) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      navigateToMeter(meter.id);
                    }
                  },
                }}
                ref={(instance) => {
                  markerRefs.current[meter.id] = instance;
                }}
              >
                <Tooltip direction="top" offset={[0, -8]} opacity={1}>
                  <span
                    dangerouslySetInnerHTML={{
                      __html: `<strong>${escapeHtml(meter.name)}</strong><br/>Status: ${escapeHtml(
                        statusLabel(meter.status),
                      )}`,
                    }}
                  />
                </Tooltip>
              </Marker>
            ))}
          </MapContainer>
        )}
      </div>
    </div>
  );
}