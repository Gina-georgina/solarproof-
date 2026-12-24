'use client'

import { useEffect, useRef, useState, useCallback } from 'react'
import dynamic from 'next/dynamic'
import { Wifi, WifiOff, Radio } from 'lucide-react'
import { ErrorBoundary } from '@/components/error-boundary'

type EnergyType = 'solar' | 'wind' | 'hydro' | 'biomass'

const ENERGY_TYPES: EnergyType[] = ['solar', 'wind', 'hydro', 'biomass']

// Okabe–Ito derived hues, each >=4.5:1 contrast on white (WCAG 2.1 AA) and
// distinguishable under deuteranopia, protanopia, and tritanopia simulations.
const ENERGY_TYPE_COLORS: Record<EnergyType, string> = {
  solar: 'var(--chart-energy-solar, #b45309)',
  wind: 'var(--chart-energy-wind, #005a8f)',
  hydro: 'var(--chart-energy-hydro, #0f766e)',
  biomass: 'var(--chart-energy-biomass, #7c3aed)',
}

const ENERGY_TYPE_LABELS: Record<EnergyType, string> = {
  solar: 'Solar',
  wind: 'Wind',
  hydro: 'Hydro',
  biomass: 'Biomass',
}

function normalizeEnergyType(value: unknown): EnergyType {
  return typeof value === 'string' && (ENERGY_TYPES as string[]).includes(value)
    ? (value as EnergyType)
    : 'solar'
}

interface ChartPoint {
  label: string
  energy: number
  energy_type: EnergyType
}

const POLL_INTERVAL_MS = 30_000

async function fetchRecentReadings(): Promise<ChartPoint[]> {
  try {
    const res = await fetch('/api/readings?limit=20')
    if (!res.ok) return []
    const json = await res.json()
    const rows: { timestamp: string; kwh: number; energy_type?: string }[] = json.data ?? []
    return rows
      .slice()
      .reverse()
      .map((r) => ({
        label: new Date(r.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        energy: r.kwh,
        energy_type: normalizeEnergyType(r.energy_type),
      }))
  } catch {
    return []
  }
}

type ConnectionStatus = 'connecting' | 'live' | 'polling' | 'error'

// Recharts is heavy; load it on demand so it stays out of the initial bundle.
// The fixed-height fallback matches the chart region (h-72 / 18rem) to avoid layout shift.
const LazyAreaChart = dynamic(
  () => import('@/components/DashboardChartArea').then((m) => m.DashboardChartArea),
  {
    ssr: false,
    loading: () => (
      <div
        className="h-72 min-h-[18rem] w-full animate-pulse rounded bg-gray-100 dark:bg-gray-800"
        aria-hidden="true"
      />
    ),
  },
)

function DashboardChartContent() {
  const [data, setData] = useState<ChartPoint[]>([])
  const [status, setStatus] = useState<ConnectionStatus>('connecting')
  const wsRef = useRef<WebSocket | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const mountedRef = useRef(true)

  const startPolling = useCallback(() => {
    if (pollRef.current) return
    setStatus('polling')
    fetchRecentReadings().then((d) => { if (mountedRef.current && d.length) setData(d) })
    pollRef.current = setInterval(() => {
      fetchRecentReadings().then((d) => { if (mountedRef.current && d.length) setData(d) })
    }, POLL_INTERVAL_MS)
  }, [])

  const stopPolling = useCallback(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
  }, [])

  const appendReading = useCallback((kwh: number, timestamp: string, energyType?: string) => {
    setData((prev) => {
      const point: ChartPoint = {
        label: new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        energy: kwh,
        energy_type: normalizeEnergyType(energyType),
      }
      const next = [...prev, point]
      return next.length > 20 ? next.slice(next.length - 20) : next
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true

    // Load initial data via REST
    fetchRecentReadings().then((d) => { if (mountedRef.current && d.length) setData(d) })

    // Attempt WebSocket connection
    try {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${protocol}//${window.location.host}/api/ws/readings`)
      wsRef.current = ws

      ws.onopen = () => {
        if (!mountedRef.current) return
        setStatus('live')
        stopPolling()
      }

      ws.onmessage = (event) => {
        if (!mountedRef.current) return
        try {
          const reading = JSON.parse(event.data as string)
          appendReading(reading.kwh, reading.timestamp, reading.energy_type)
        } catch { /* ignore malformed messages */ }
      }

      ws.onerror = () => {
        if (!mountedRef.current) return
        setStatus('error')
        startPolling()
      }

      ws.onclose = () => {
        if (!mountedRef.current) return
        if (status !== 'live') return
        setStatus('polling')
        startPolling()
      }
    } catch {
      startPolling()
    }

    return () => {
      mountedRef.current = false
      wsRef.current?.close()
      wsRef.current = null
      stopPolling()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const statusConfig: Record<ConnectionStatus, { icon: React.ReactNode; label: string; color: string }> = {
    connecting: { icon: <Radio className="h-3 w-3 animate-pulse" />, label: 'Connecting…', color: 'text-gray-400' },
    live:       { icon: <Wifi className="h-3 w-3" />,               label: 'Live',        color: 'text-green-500' },
    polling:    { icon: <WifiOff className="h-3 w-3" />,            label: 'Polling',     color: 'text-amber-500' },
    error:      { icon: <WifiOff className="h-3 w-3" />,            label: 'Offline',     color: 'text-red-500' },
  }

  const { icon, label, color } = statusConfig[status]
  const totalEnergy = data.reduce((sum, point) => sum + point.energy, 0)
  const dataSummary = data.length
    ? `${data.length} recent readings from ${data[0].label} to ${data[data.length - 1].label}. Total: ${totalEnergy.toFixed(3)} kWh. Latest value: ${data[data.length - 1].energy.toFixed(3)} kWh.`
    : 'No readings loaded yet.'
  const chartAriaLabel = data.length
    ? `Energy generation last 30 days: ${totalEnergy.toFixed(3)} kWh across ${data.length} readings.`
    : 'Energy generation last 30 days: no readings loaded yet.'
  const updateMode = status === 'live'
    ? 'Updates in real time from the meter feed.'
    : status === 'polling'
      ? 'Updates every 30 seconds while live feed is unavailable.'
      : 'Waiting for meter readings.'

  // Keyboard navigation through data points
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)
  const [showDataTable, setShowDataTable] = useState(false)
  const chartRegionRef = useRef<HTMLDivElement>(null)

  function handleChartKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!data.length) return
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      setFocusedIndex((prev) => {
        const next = prev === null ? 0 : Math.min(prev + 1, data.length - 1)
        return next
      })
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setFocusedIndex((prev) => {
        const next = prev === null ? data.length - 1 : Math.max(prev - 1, 0)
        return next
      })
    } else if (e.key === 'Home') {
      e.preventDefault()
      setFocusedIndex(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setFocusedIndex(data.length - 1)
    } else if (e.key === 'Escape') {
      setFocusedIndex(null)
    }
  }

  const focusedPoint = focusedIndex !== null ? data[focusedIndex] : null

  // Color-blind-safe palette tokens (see globals.css / tailwind.config and
  // docs/COLOR_CONTRAST_AUDIT.md). Okabe–Ito derived hues remain distinguishable
  // under deuteranopia, protanopia, and tritanopia simulations.
  const CHART_COLORS = {
    // Axis/tick text color with >=4.5:1 contrast on white.
    axis: 'var(--chart-axis, #4b5563)',
  }

  // Energy types present in the current data set, in stable display order.
  const presentEnergyTypes = ENERGY_TYPES.filter((t) => data.some((p) => p.energy_type === t))

  // One series per energy type; points without a matching type are omitted from
  // that series so each type renders with its own colour, gradient, and pattern.
  const seriesData = data.map((point) => {
    const row: Record<string, string | number | null> = { label: point.label }
    for (const type of ENERGY_TYPES) {
      row[type] = point.energy_type === type ? point.energy : null
    }
    return row
  })

  const legendItems = presentEnergyTypes.map((type) => ({
    value: `${ENERGY_TYPE_LABELS[type]} (kWh)`,
    color: ENERGY_TYPE_COLORS[type],
    pattern: 'diagonal',
    description: `${ENERGY_TYPE_LABELS[type]} energy output in kilowatt-hours, shown as a filled area with a diagonal hatch pattern in its energy-type colour`,
  }))

  return (
    <section className="rounded-3xl border border-gray-200 bg-white p-6 shadow-sm">
      <figure aria-labelledby="live-generation-title" aria-describedby="live-generation-desc">
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.24em] text-gray-500">Energy trend</p>
            <h2 id="live-generation-title" className="mt-2 text-2xl font-semibold text-gray-900">Live generation</h2>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => setShowDataTable((v) => !v)}
              aria-expanded={showDataTable}
              aria-controls="chart-data-table"
              className="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-yellow-400 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
            >
              {showDataTable ? 'Show chart' : 'Show data table'}
            </button>
            <span className={`flex items-center gap-1.5 text-xs font-medium ${color}`} aria-live="polite">
              {icon}
              {label}
            </span>
          </div>
        </div>

        <p id="live-generation-desc" className="sr-only">
          Area chart of the most recent meter readings showing kilowatt-hours generated over time, colour-coded by energy type. {updateMode} {dataSummary}
        </p>
        <p id="live-generation-legend" className="sr-only">
          Legend: Energy output in kWh is colour-coded by energy type — solar in amber, wind in blue, hydro in teal, and biomass in violet — each with a diagonal hatch pattern.
        </p>

        {/* Keyboard-navigable chart region */}
        {!showDataTable && (
          <>
            <style>{`
              @media (forced-colors: active) {
                .dashboard-chart-region {
                  border: 1px solid CanvasText;
                  background: Canvas;
                  forced-color-adjust: none;
                }
                .dashboard-chart-region svg {
                  forced-color-adjust: none;
                }
                .dashboard-chart-region .recharts-cartesian-grid line {
                  stroke: CanvasText;
                }
                .dashboard-chart-region .recharts-cartesian-axis-tick-value {
                  fill: CanvasText;
                }
                .dashboard-chart-region .recharts-area-area,
                .dashboard-chart-region .recharts-area-curve {
                  stroke: Highlight;
                  fill: Highlight;
                }
                .dashboard-chart-legend-swatch {
                  border: 1px solid CanvasText;
                  forced-color-adjust: none;
                }
              }
            `}</style>
            <div
              ref={chartRegionRef}
              className="dashboard-chart-region h-72 min-h-[18rem] w-full focus:outline-none focus:ring-2 focus:ring-yellow-400 focus:ring-offset-2 rounded"
              role="img"
              aria-label={chartAriaLabel}
              aria-describedby="live-generation-desc live-generation-legend"
              tabIndex={data.length ? 0 : -1}
              onKeyDown={handleChartKeyDown}
              onBlur={() => setFocusedIndex(null)}
            >
              <LazyAreaChart data={data} colors={CHART_COLORS} />
            </div>

            {/* Visually hidden data table fallback for screen readers */}
            <div className="sr-only">
              <table aria-describedby="live-generation-desc">
                <caption>Energy readings — kilowatt-hours by time</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Energy type</th>
                    <th scope="col">Energy (kWh)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.length === 0 ? (
                    <tr>
                      <td colSpan={3}>No readings loaded yet.</td>
                    </tr>
                  ) : (
                    data.map((point, i) => (
                      <tr key={i}>
                        <th scope="row">{point.label}</th>
                        <td>{ENERGY_TYPE_LABELS[point.energy_type]}</td>
                        <td>{point.energy.toFixed(3)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Keyboard nav live announcement */}
            {focusedPoint && (
              <div
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="mt-2 rounded-md border border-yellow-200 bg-yellow-50 px-3 py-1.5 text-xs text-yellow-800 dark:border-yellow-800 dark:bg-yellow-950/30 dark:text-yellow-300"
              >
                Point {(focusedIndex ?? 0) + 1} of {data.length}: {focusedPoint.label} — {focusedPoint.energy.toFixed(3)} kWh ({ENERGY_TYPE_LABELS[focusedPoint.energy_type]})
              </div>
            )}
            {data.length > 0 && (
              <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500" aria-hidden="true">
                Focus chart and use ← → arrow keys to navigate data points
              </p>
            )}

            {/* Programmatic legend linked by aria-describedby */}
            <div
              id="live-generation-legend-visual"
              aria-label="Chart legend"
              className="mt-3 flex items-center gap-4 text-xs text-gray-600 dark:text-gray-400"
            >
              {legendItems.map((item, idx) => (
                <div key={item.value} className="flex items-center gap-1.5">
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="dashboard-chart-legend-swatch inline-block">
                    <defs>
                      <pattern id={`legendEnergyPattern-${idx}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                        <rect width="6" height="6" fill={item.color} fillOpacity={0.12} />
                        <line x1="0" y1="0" x2="0" y2="6" stroke={item.color} strokeWidth={1.5} strokeOpacity={0.55} />
                      </pattern>
                    </defs>
                    <rect width="12" height="12" rx="2" fill={`url(#legendEnergyPattern-${idx})`} stroke={item.color} strokeWidth={1.5} />
                  </svg>
                  <span aria-label={item.description}>{item.value}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Data table alternative */}
        {showDataTable && (
          <div id="chart-data-table" role="region" aria-label="Energy readings data table">
            {data.length === 0 ? (
              <p className="py-8 text-center text-sm text-gray-500 dark:text-gray-400">No readings loaded yet.</p>
            ) : (
              <table className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700">
                <caption className="sr-only">Energy readings — kilowatt-hours by time</caption>
                <thead>
                  <tr>
                    <th scope="col" className="py-2 pr-4 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Time</th>
                    <th scope="col" className="py-2 pr-4 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Energy type</th>
                    <th scope="col" className="py-2 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Energy (kWh)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {data.map((point, i) => (
                    <tr key={i} className="hover:bg-gray-50 dark:hover:bg-gray-800/40">
                      <td className="py-2 pr-4 text-gray-700 dark:text-gray-300">{point.label}</td>
                      <td className="py-2 pr-4 text-gray-700 dark:text-gray-300">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="inline-block h-2.5 w-2.5 rounded-sm"
                            style={{ backgroundColor: ENERGY_TYPE_COLORS[point.energy_type] }}
                          />
                          {ENERGY_TYPE_LABELS[point.energy_type]}
                        </span>
                      </td>
                      <td className="py-2 text-right font-mono text-gray-900 dark:text-gray-100">{point.energy.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </figure>
    </section>
  )
}

export function DashboardChart() {
  return (
    <ErrorBoundary inline label="Dashboard chart">
      <DashboardChartContent />
    </ErrorBoundary>
  )
}

export default DashboardChart
