'use client'

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { WalletGate } from '@/components/wallet-gate'
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
  LineChart,
  Line,
} from 'recharts'
import { useTheme } from 'next-themes'
import { Zap, Award, Leaf, TrendingUp, Download, Bell } from 'lucide-react'
import { AccessibleLegend } from '@/components/accessible-chart-legend'
import { StatCardSkeleton, ChartSkeleton, TableRowSkeleton } from '@/components/skeleton'
import { useState, useMemo, memo, useEffect } from 'react'
import { useRealtimeReadings } from '@/hooks/use-realtime-readings'
import { useRealtimeCertificates } from '@/hooks/use-realtime-certificates'
import { useToast } from '@/components/toast-provider'
import { OnboardingWizard } from '@/components/onboarding-wizard'
import { ErrorBoundary } from '@/components/error-boundary'
import { usePersistentFilters } from '@/hooks/use-persistent-filters'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Reading {
  id: string
  meter_id: string
  kwh: number
  timestamp: string
  verified: boolean
}

interface AnalyticsSummary {
  total_kwh: number
  certificates_issued: number
  certificates_retired: number
  active_meters: number
}

interface TrendBucket {
  bucket: string
  kwh: number
  certs_issued: number
  certs_retired: number
}

interface MeterStat {
  meter_id: string
  meter_name: string
  total_kwh: number
  reading_count: number
  certs_generated: number
}

interface AnalyticsResponse {
  summary: AnalyticsSummary
  trends: TrendBucket[]
  meter_stats: MeterStat[]
  range: { start: string; end: string; granularity: string }
}

type NotificationEventType = 'issued' | 'verified' | 'failed' | 'retired'

interface NotificationItem {
  id: string
  event_type: NotificationEventType
  certificate_id: string
  message?: string
  created_at: string
  read: boolean
}

interface NotificationsResponse {
  notifications: NotificationItem[]
}

type Period = 'day' | 'month' | 'year'

const RANGE_LABELS: Record<'30d' | '90d' | 'ytd' | 'all', string> = {
  '30d': 'last 30 days',
  '90d': 'last 90 days',
  ytd: 'year to date',
  all: 'all time',
}

function describeTrendPeriod(trends: TrendBucket[] | undefined, rangeLabel: string): string {
  if (!trends?.length) return `No data available for the ${rangeLabel} period.`
  const first = new Date(trends[0].bucket).toLocaleDateString()
  const last = new Date(trends[trends.length - 1].bucket).toLocaleDateString()
  return `${trends.length} periods from ${first} to ${last}.`
}

function describeGenerationTrend(trends: TrendBucket[] | undefined, range: '30d' | '90d' | 'ytd' | 'all'): string {
  const rangeLabel = RANGE_LABELS[range]
  const period = describeTrendPeriod(trends, rangeLabel)
  const totalKwh = (trends ?? []).reduce((sum, bucket) => sum + bucket.kwh, 0)
  const totalText = trends?.length ? ` Total generation shown: ${totalKwh.toLocaleString()} kWh.` : ''
  return `Area chart of cooperative energy output in kilowatt-hours over the ${rangeLabel}. ${period}${totalText}`
}

function describeCertificateActivity(
  trends: TrendBucket[] | undefined,
  range: '30d' | '90d' | 'ytd' | 'all',
  granularity: Period,
): string {
  const rangeLabel = RANGE_LABELS[range]
  const period = describeTrendPeriod(trends, rangeLabel)
  const issued = (trends ?? []).reduce((sum, bucket) => sum + bucket.certs_issued, 0)
  const retired = (trends ?? []).reduce((sum, bucket) => sum + bucket.certs_retired, 0)
  const totalsText = trends?.length
    ? ` Totals in view: ${issued.toLocaleString()} issued and ${retired.toLocaleString()} retired.`
    : ''
  return `Line chart comparing certificates issued and retired over the ${rangeLabel}, grouped by ${granularity}.${period ? ` ${period}` : ''}${totalsText}`
}

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------
async function fetchAnalytics(params: { date_from?: string; date_to?: string; granularity?: Period }): Promise<AnalyticsResponse> {
  const query = new URLSearchParams()
  if (params.date_from) query.set('date_from', params.date_from)
  if (params.date_to) query.set('date_to', params.date_to)
  if (params.granularity) query.set('granularity', params.granularity)
  
  const res = await fetch(`/api/cooperative/stats?${query.toString()}`)
  if (!res.ok) throw new Error('Failed to load analytics')
  return res.json()
}

interface ReadingsPage {
  readings: Reading[]
  total: number
  page: number
  page_size: number
}

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const
type PageSize = (typeof PAGE_SIZE_OPTIONS)[number]
const DEFAULT_PAGE_SIZE: PageSize = 25

function isPageSize(value: number): value is PageSize {
  return (PAGE_SIZE_OPTIONS as readonly number[]).includes(value)
}

async function fetchReadings(params: { page: number; page_size: number }): Promise<ReadingsPage> {
  const query = new URLSearchParams()
  query.set('page', String(params.page))
  query.set('page_size', String(params.page_size))
  const res = await fetch(`/api/readings?${query.toString()}`)
  if (!res.ok) throw new Error('Failed to load readings')
  const data = await res.json()
  // Support both a paginated envelope and a bare array response.
  if (Array.isArray(data)) {
    const total = data.length
    const start = (params.page - 1) * params.page_size
    return {
      readings: data.slice(start, start + params.page_size),
      total,
      page: params.page,
      page_size: params.page_size,
    }
  }
  return {
    readings: data.readings ?? data.items ?? [],
    total: data.total ?? 0,
    page: data.page ?? params.page,
    page_size: data.page_size ?? params.page_size,
  }
}

async function fetchNotifications(): Promise<NotificationsResponse> {
  const res = await fetch('/api/notifications')
  if (!res.ok) throw new Error('Failed to load notifications')
  return res.json()
}

async function markNotificationRead(id: string): Promise<void> {
  const res = await fetch(`/api/notifications/${encodeURIComponent(id)}/read`, {
    method: 'POST',
  })
  if (!res.ok) throw new Error('Failed to mark notification as read')
}

const EVENT_TYPE_STYLES: Record<NotificationEventType, string> = {
  issued: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
  verified: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-400',
  failed: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
  retired: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
}

// ---------------------------------------------------------------------------
// Stat card
// ---------------------------------------------------------------------------
interface StatCardProps {
  label: string
  value: string | number
  icon: React.ElementType
  description?: string
}

const StatCard = memo(function StatCard({ label, value, icon: Icon, description }: StatCardProps) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-900">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-medium text-gray-500 dark:text-gray-400">{label}</span>
        <Icon className="h-5 w-5 text-yellow-500" aria-hidden="true" />
      </div>
      <p className="text-3xl font-bold text-gray-900 dark:text-gray-100">{value}</p>
      {description && (
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-500">{description}</p>
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// Accessible chart colours
// ---------------------------------------------------------------------------
function useChartColors() {
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === 'dark'
  return {
    grid: dark ? '#374151' : '#e5e7eb',
    // Axis text: #4b5563 on white ≈ 7.5:1, #d1d5db on #111827 ≈ 9.6:1
    text: dark ? '#d1d5db' : '#4b5563',
    // Amber area stroke: #b45309 on white ≈ 4.8:1, #fbbf24 on #111827 ≈ 8.6:1
    area: dark ? '#fbbf24' : '#b45309',
    areaFill: dark ? '#f59e0b33' : '#fef3c7',
    bar1: dark ? '#fbbf24' : '#b45309',
    bar2: dark ? '#38bdf8' : '#0369a1',
    // Green line: #047857 on white ≈ 5.5:1, #34d399 on #111827 ≈ 8.1:1
    line1: dark ? '#34d399' : '#047857',
    // Red line: #b91c1c on white ≈ 5.9:1, #f87171 on #111827 ≈ 5.6:1
    line2: dark ? '#f87171' : '#b91c1c',
    tooltip: {
      bg: dark ? '#1f2937' : '#ffffff',
      border: dark ? '#374151' : '#e5e7eb',
      text: dark ? '#f9fafb' : '#111827',
    },
  }
}

// ---------------------------------------------------------------------------
// Visually hidden data table (screen-reader fallback for charts)
// ---------------------------------------------------------------------------
interface ChartDataTableProps {
  id: string
  caption: string
  columns: { key: string; label: string }[]
  rows: Record<string, string | number>[]
}

function ChartDataTable({ id, caption, columns, rows }: ChartDataTableProps) {
  return (
    <table id={id} className="sr-only">
      <caption>{caption}</caption>
      <thead>
        <tr>
          {columns.map((col) => (
            <th key={col.key} scope="col">{col.label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? (
          <tr>
            <td colSpan={columns.length}>No data available.</td>
          </tr>
        ) : rows.map((row, i) => (
          <tr key={i}>
            {columns.map((col) => (
              <td key={col.key}>{row[col.key]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------
function exportCsv(data: object[], filename: string) {
  if (!data || data.length === 0) return
  const rows = data as Record<string, unknown>[]
  const headers = Object.keys(rows[0]).join(',')
  const body = rows.map((row) => Object.values(row).map(v => `"${v}"`).join(',')).join('\n')
  const blob = new Blob([`${headers}\n${body}`], { type: 'text/csv' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// ---------------------------------------------------------------------------
// Dashboard page
// ---------------------------------------------------------------------------
export default function DashboardPage() {
  const [granularity, setGranularity] = useState<Period>('day')
  const [range, setRange] = useState<'30d' | '90d' | 'ytd' | 'all'>('30d')
  const [meterIds, setMeterIds] = useState<string[]>([])
  const [pageSize, setPageSize] = useState<number>(10)
  const [reportMonth, setReportMonth] = useState<string>(currentMonth())
  const [reportDownloading, setReportDownloading] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  // TODO: replace with the cooperative membership/role from the session context.
  const isCooperative = true

  const {
    filters: persistedFilters,
    setFilter: setPersistedFilter,
    resetFilters,
    hydrated: filtersHydrated,
  } = usePersistentFilters('dashboard', {
    range: '30d',
    meterIds: [] as string[],
    pageSize: 10,
  })

  // Restore persisted filter values once the hook has hydrated from storage.
  useEffect(() => {
    if (!filtersHydrated) return
    const persistedRange = persistedFilters.range
    if (persistedRange === '30d' || persistedRange === '90d' || persistedRange === 'ytd' || persistedRange === 'all') {
      setRange(persistedRange)
    }
    if (Array.isArray(persistedFilters.meterIds)) {
      setMeterIds(persistedFilters.meterIds)
    }
    if (typeof persistedFilters.pageSize === 'number' && persistedFilters.pageSize > 0) {
      setPageSize(persistedFilters.pageSize)
    }
  }, [filtersHydrated, persistedFilters.range, persistedFilters.meterIds, persistedFilters.pageSize])

  const handleRangeChange = (next: '30d' | '90d' | 'ytd' | 'all') => {
    setRange(next)
    setPersistedFilter('range', next)
  }

  const handleMeterIdsChange = (next: string[]) => {
    setMeterIds(next)
    setPersistedFilter('meterIds', next)
  }

  const handlePageSizeChange = (next: number) => {
    setPageSize(next)
    setPersistedFilter('pageSize', next)
  }

  const handleClearFilters = () => {
    resetFilters()
    setRange('30d')
    setMeterIds([])
    setPageSize(10)
  }

  const dateParams = useMemo(() => {
    const now = new Date()
    let from: Date | undefined
    if (range === '30d') from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    if (range === '90d') from = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000)
    if (range === 'ytd') from = new Date(now.getFullYear(), 0, 1)
    if (range === 'all') from = new Date(0) // 1970-01-01
    
    return {
      date_from: from?.toISOString(),
      date_to: now.toISOString(),
      granularity,
    }
  }, [range, granularity])

  const { isConnected, error: wsError } = useRealtimeReadings()
  const { pushToast } = useToast()
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const queryClient = useQueryClient()

  useRealtimeCertificates({
    onEvent: (event) => {
      const variant =
        event.event_type === 'failed'
          ? 'error'
          : event.event_type === 'verified'
            ? 'success'
            : 'info'
      const label = event.event_type.charAt(0).toUpperCase() + event.event_type.slice(1)
      pushToast({
        variant,
        title: `Certificate ${label.toLowerCase()}`,
        message: event.message ?? `Certificate ${event.certificate_id} was ${event.event_type}.`,
      })
      queryClient.invalidateQueries({ queryKey: ['notifications'] })
    },
  })
  const router = useRouter()
  const searchParams = useSearchParams()

  // Pagination state, initialised from the URL for shareable links.
  const [page, setPage] = useState<number>(() => {
    const raw = Number(searchParams.get('page'))
    return Number.isInteger(raw) && raw > 0 ? raw : 1
  })
  const [pageSize, setPageSize] = useState<PageSize>(() => {
    const raw = Number(searchParams.get('page_size'))
    return isPageSize(raw) ? raw : DEFAULT_PAGE_SIZE
  })

  // Keep the URL in sync with the current page and page size.
  useEffect(() => {
    const params = new URLSearchParams(searchParams.toString())
    if (page === 1) {
      params.delete('page')
    } else {
      params.set('page', String(page))
    }
    if (pageSize === DEFAULT_PAGE_SIZE) {
      params.delete('page_size')
    } else {
      params.set('page_size', String(pageSize))
    }
    const nextQuery = params.toString()
    const currentQuery = searchParams.toString()
    if (nextQuery !== currentQuery) {
      router.replace(nextQuery ? `?${nextQuery}` : '?', { scroll: false })
    }
  }, [page, pageSize, router, searchParams])

  const {
    data: analytics,
    isLoading: analyticsLoading,
    error: analyticsError,
  } = useQuery({ 
    queryKey: ['analytics', dateParams.date_from, dateParams.date_to, dateParams.granularity],
    queryFn: () => fetchAnalytics(dateParams),
    enabled: filtersHydrated,
  })

  const {
    data: readingsPage,
    isLoading: readingsLoading,
    error: readingsError,
  } = useQuery({
    queryKey: ['readings', page, pageSize],
    queryFn: () => fetchReadings({ page, page_size: pageSize }),
    refetchInterval: isConnected ? false : 30000,
    placeholderData: (previous) => previous,
  })

  const totalReadings = readingsPage?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(totalReadings / pageSize))
  const rangeStart = totalReadings === 0 ? 0 : (page - 1) * pageSize + 1
  const rangeEnd = Math.min(page * pageSize, totalReadings)
  const canGoPrevious = page > 1
  const canGoNext = page < totalPages

  const goToPage = useCallback(
    (next: number) => {
      setPage(Math.min(Math.max(1, next), totalPages))
    },
    [totalPages],
  )

  const handlePageSizeChange = useCallback((next: PageSize) => {
    setPageSize(next)
    setPage(1)
  }, [])

  // Clamp the current page if the dataset shrinks below it.
  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])

  const {
    data: notificationsData,
    isLoading: notificationsLoading,
    error: notificationsError,
  } = useQuery({
    queryKey: ['notifications'],
    queryFn: fetchNotifications,
    refetchInterval: 30000,
  })

  const markReadMutation = useMutation({
    mutationFn: markNotificationRead,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] })
    },
  })

  const notifications = notificationsData?.notifications ?? []

  const colors = useChartColors()
  
  const chartData = useMemo(() => {
    return (analytics?.trends || []).map(t => ({
      ...t,
      date: new Date(t.bucket).toLocaleDateString('en-US', { 
        month: 'short', 
        day: granularity === 'day' ? 'numeric' : undefined,
        year: granularity === 'year' ? 'numeric' : '2-digit'
      })
    }))
  }, [analytics?.trends, granularity])

  const generationTableRows = useMemo(
    () => chartData.map((d) => ({ date: d.date, kwh: d.kwh.toLocaleString() })),
    [chartData],
  )

  const certsTableRows = useMemo(
    () => chartData.map((d) => ({
      date: d.date,
      issued: d.certs_issued.toLocaleString(),
      retired: d.certs_retired.toLocaleString(),
    })),
    [chartData],
  )

  const stats = analytics?.summary || { total_kwh: 0, certificates_issued: 0, certificates_retired: 0, active_meters: 0 }

  return (
    <WalletGate>
    <div className="mx-auto max-w-7xl px-4 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Analytics</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">Energy generation and certificate trends.</p>
        </div>
        
        <div className="flex flex-wrap items-center gap-3">
          {/* Range Selector */}
          <div className="flex items-center gap-2 rounded-lg border border-gray-200 bg-white p-1 dark:border-gray-800 dark:bg-gray-950">
            {(['30d', '90d', 'ytd', 'all'] as const).map((r) => (
              <button
                key={r}
                onClick={() => handleRangeChange(r)}
                aria-pressed={range === r}
                className={`rounded-md px-2.5 py-1 text-xs font-medium uppercase transition-colors ${
                  range === r 
                    ? 'bg-yellow-400 text-gray-900' 
                    : 'text-gray-500 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-900'
                }`}
              >
                {r}
              </button>
            ))}
          </div>

          {/* Meter Selector */}
          <label htmlFor="dashboard-meter-filter" className="sr-only">Filter by meter</label>
          <select
            id="dashboard-meter-filter"
            multiple
            value={meterIds}
            onChange={(e) =>
              handleMeterIdsChange(Array.from(e.target.selectedOptions, (o) => o.value))
            }
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-900 dark:border-gray-800 dark:bg-gray-950 dark:text-gray-100"
          >
            {(analytics?.meter_stats ?? []).map((m) => (
              <option key={m.meter_id} value={m.meter_id}>{m.meter_name}</option>
            ))}
          </select>

          {/* Page size */}
          <label htmlFor="dashboard-page-size" className="sr-only">Rows per page</label>
          <select
            id="dashboard-page-size"
            value={pageSize}
            onChange={(e) => handlePageSizeChange(Number(e.target.value))}
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-900 dark:border-gray-800 dark:bg-gray-950 dark:text-gray-100"
          >
            {[10, 25, 50].map((size) => (
              <option key={size} value={size}>{size} / page</option>
            ))}
          </select>

          <button
            onClick={handleClearFilters}
            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 dark:border-gray-800 dark:text-gray-400 dark:hover:bg-gray-900"
          >
            Clear filters
          </button>

          <button
            type="button"
            onClick={() => setOnboardingOpen(true)}
            className="rounded-lg bg-yellow-400 px-3 py-1.5 text-xs font-semibold text-gray-900 hover:bg-yellow-300"
          >
            Get started
          </button>

          <div className="h-6 w-px bg-gray-200 dark:bg-gray-800" />

          {/* Connection status */}
          <div className="flex items-center gap-2">
            {isConnected ? (
              <span className="flex h-2 w-2 rounded-full bg-green-500" />
            ) : (
              <span className="flex h-2 w-2 rounded-full bg-gray-300" />
            )}
            <span className="text-xs font-medium text-gray-600 dark:text-gray-400">
              {isConnected ? 'Live' : 'History'}
            </span>
          </div>
        </div>
      </header>

      {/* Stat cards */}
      <section aria-labelledby="stats-heading" className="mb-8">
        <h2 id="stats-heading" className="sr-only">Key statistics</h2>
        {analyticsError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">Failed to load analytics.</p>
        )}
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {analyticsLoading ? (
            <><StatCardSkeleton /><StatCardSkeleton /><StatCardSkeleton /><StatCardSkeleton /></>
          ) : (
            <>
              <StatCard label="Energy Generated" value={`${stats.total_kwh.toLocaleString()} kWh`} icon={Zap} description={range === 'all' ? 'All time' : `Last ${range}`} />
              <StatCard label="Certs Issued" value={stats.certificates_issued.toLocaleString()} icon={Award} description="Minted in period" />
              <StatCard label="Certs Retired" value={stats.certificates_retired.toLocaleString()} icon={Leaf} description="Burned in period" />
              <StatCard label="Active Meters" value={stats.active_meters.toLocaleString()} icon={TrendingUp} description="Reporting now" />
            </>
          )}
        </div>
      </section>

      {/* Main Charts */}
      <section className="mb-8 grid gap-6 lg:grid-cols-2">
        {/* Generation Trend */}
        <ErrorBoundary inline label="Generation trend">
        <div className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-900">
          <figure aria-labelledby="generation-trend-title" aria-describedby="generation-trend-desc">
            <div className="mb-6 flex items-center justify-between">
              <div>
                <h3 id="generation-trend-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100">Generation trend</h3>
                <p className="text-xs text-gray-500">kWh output over time</p>
              </div>
              <button
                onClick={() => exportCsv(analytics?.trends || [], 'generation-trends.csv')}
                className="rounded-md border border-gray-200 p-1.5 text-gray-500 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-400"
                aria-label="Export generation trend data as CSV"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <p id="generation-trend-desc" className="sr-only">
              {describeGenerationTrend(analytics?.trends, range)}
            </p>
            <p id="generation-trend-legend" className="sr-only">
              Legend: kWh generation, shown as an amber filled area.
            </p>
            <div
              className="h-64 w-full"
              role="img"
              tabIndex={0}
              aria-label="Generation trend: kWh output over time"
              aria-labelledby="generation-trend-title"
              aria-describedby="generation-trend-desc generation-trend-legend generation-trend-table"
            >
              {analyticsLoading ? <ChartSkeleton title="Generation trend" /> : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke={colors.grid} vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: colors.text }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: colors.text }} axisLine={false} tickLine={false} />
                    <Tooltip
                      contentStyle={{ backgroundColor: colors.tooltip.bg, border: `1px solid ${colors.tooltip.border}`, borderRadius: '8px', fontSize: '12px' }}
                    />
                    <Area type="monotone" dataKey="kwh" stroke={colors.area} fill={colors.areaFill} strokeWidth={2} name="kWh" />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
            <ChartDataTable
              id="generation-trend-table"
              caption="Generation trend data: kWh output per period"
              columns={[
                { key: 'date', label: 'Period' },
                { key: 'kwh', label: 'kWh' },
              ]}
              rows={generationTableRows}
            />
          </figure>
        </div>
        </ErrorBoundary>

        {/* Issuance vs Retirement */}
        <ErrorBoundary inline label="Certificates activity">
        <div className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-900">
          <figure aria-labelledby="certs-activity-title" aria-describedby="certs-activity-desc">
            <div className="mb-6 flex items-center justify-between">
              <div>
                <h3 id="certs-activity-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100">Certificates activity</h3>
                <p className="text-xs text-gray-500">Issued vs retired trends</p>
              </div>
              <fieldset className="flex rounded-lg border border-gray-200 bg-gray-50 p-0.5 dark:border-gray-700 dark:bg-gray-800">
                <legend className="sr-only">Certificate activity time grouping</legend>
                {(['day', 'month'] as const).map((g) => (
                  <button
                    key={g}
                    onClick={() => setGranularity(g)}
                    className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase transition-colors ${
                      granularity === g ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-gray-100' : 'text-gray-500'
                    }`}
                  >
                    {g}
                  </button>
                ))}
              </fieldset>
            </div>
            <p id="certs-activity-desc" className="sr-only">
              {describeCertificateActivity(analytics?.trends, range, granularity)}
            </p>
            <div
              className="h-64 w-full"
              role="img"
              tabIndex={0}
              aria-label="Certificates activity: issued versus retired certificates over time"
              aria-labelledby="certs-activity-title"
              aria-describedby="certs-activity-desc certs-activity-table"
            >
              {analyticsLoading ? <ChartSkeleton title="Certificates activity" /> : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke={colors.grid} vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: colors.text }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: colors.text }} axisLine={false} tickLine={false} />
                    <Tooltip
                      contentStyle={{ backgroundColor: colors.tooltip.bg, border: `1px solid ${colors.tooltip.border}`, borderRadius: '8px', fontSize: '12px' }}
                    />
                    <Legend
                      content={() => (
                        <AccessibleLegend
                          items={[
                            { value: 'Issued', description: 'Issued: certificates minted in each period, shown as a green line' },
                            { value: 'Retired', description: 'Retired: certificates burned in each period, shown as a red line' },
                          ]}
                        />
                      )}
                    />
                    <Line type="monotone" dataKey="certs_issued" stroke={colors.line1} strokeWidth={2} dot={false} name="Issued" />
                    <Line type="monotone" dataKey="certs_retired" stroke={colors.line2} strokeWidth={2} dot={false} name="Retired" />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
            <ChartDataTable
              id="certs-activity-table"
              caption="Certificates activity data: issued and retired certificates per period"
              columns={[
                { key: 'date', label: 'Period' },
                { key: 'issued', label: 'Issued' },
                { key: 'retired', label: 'Retired' },
              ]}
              rows={certsTableRows}
            />
          </figure>
        </div>
        </ErrorBoundary>
      </section>

      {/* Retirement Report */}
      {isCooperative && (
        <section aria-labelledby="retirement-report-heading" className="mb-8">
          <div className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-900">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 id="retirement-report-heading" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  Retirement report
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Monthly retired certificates, buyers, and total kWh.
                </p>
              </div>
              <div className="flex items-center gap-3">
                <label htmlFor="retirement-report-month" className="text-xs font-medium text-gray-600 dark:text-gray-400">
                  Month
                </label>
                <input
                  id="retirement-report-month"
                  type="month"
                  value={reportMonth}
                  onChange={(e) => setReportMonth(e.target.value)}
                  className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-950 dark:text-gray-100"
                />
                <button
                  onClick={handleDownloadReport}
                  disabled={reportDownloading || !/^\d{4}-\d{2}$/.test(reportMonth)}
                  className="flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-800 dark:text-gray-400 dark:hover:bg-gray-900"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  {reportDownloading ? 'Downloading…' : 'Download retirement report (CSV)'}
                </button>
              </div>
            </div>
            {reportError && (
              <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{reportError}</p>
            )}
            {retirementReport && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="rounded-lg border border-gray-100 p-4 dark:border-gray-800">
                  <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Total kWh retired</p>
                  <p className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {retirementReport.total_kwh.toLocaleString()} kWh
                  </p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-500">
                    {retirementReport.total_certificates.toLocaleString()} certificates
                  </p>
                </div>
                <div className="rounded-lg border border-gray-100 p-4 dark:border-gray-800">
                  <p className="mb-2 text-xs font-medium text-gray-500 dark:text-gray-400">Per-buyer breakdown</p>
                  {retirementReport.buyers.length === 0 ? (
                    <p className="text-xs text-gray-500 dark:text-gray-500">No retirements for this month.</p>
                  ) : (
                    <ul className="space-y-1 text-xs text-gray-700 dark:text-gray-300">
                      {retirementReport.buyers.map((b) => (
                        <li key={b.buyer} className="flex items-center justify-between gap-2">
                          <span className="truncate">{b.buyer}</span>
                          <span className="font-semibold">{b.kwh.toLocaleString()} kWh</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Per-Meter Breakdown */}
      <section className="mb-8">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Per-meter performance</h2>
          <button
            onClick={() => exportCsv(analytics?.meter_stats || [], 'meter-performance.csv')}
            className="flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 dark:border-gray-800 dark:text-gray-400 dark:hover:bg-gray-900"
          >
            <Download className="h-3.5 w-3.5" />
            Export CSV
          </button>
        </div>
        <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-800">
          <table className="min-w-full divide-y divide-gray-200 bg-white text-sm dark:divide-gray-800 dark:bg-gray-900">
            <thead>
              <tr className="bg-gray-50 dark:bg-gray-800/50">
                <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Meter</th>
                <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Generation</th>
                <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Readings</th>
                <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Certs</th>
                <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {analyticsLoading ? (
                <><TableRowSkeleton cols={5} /><TableRowSkeleton cols={5} /><TableRowSkeleton cols={5} /></>
              ) : (analytics?.meter_stats ?? [])
                .filter((m) => meterIds.length === 0 || meterIds.includes(m.meter_id))
                .slice(0, pageSize)
                .map((m) => (
                <tr key={m.meter_id} className="transition-colors hover:bg-gray-50 dark:hover:bg-gray-800/40">
                  <td className="px-6 py-4">
                    <div className="font-medium text-gray-900 dark:text-gray-100">{m.meter_name}</div>
                    <div className="text-[10px] font-mono text-gray-400">{m.meter_id}</div>
                  </td>
                  <td className="px-6 py-4 text-right font-semibold text-gray-900 dark:text-gray-100">{m.total_kwh.toLocaleString()} kWh</td>
                  <td className="px-6 py-4 text-right text-gray-600 dark:text-gray-400">{m.reading_count.toLocaleString()}</td>
                  <td className="px-6 py-4 text-right text-gray-600 dark:text-gray-400">{m.certs_generated.toLocaleString()}</td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <div
                        className="h-1.5 w-16 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800"
                        role="img"
                        aria-label={`${m.meter_name} share of total generation: ${((m.total_kwh / (stats.total_kwh || 1)) * 100).toFixed(1)} percent`}
                      >
                        <div
                          className="h-full bg-yellow-400"
                          style={{ width: `${(m.total_kwh / (stats.total_kwh || 1)) * 100}%` }}
                          aria-hidden="true"
                        />
                      </div>
                      <span className="text-[10px] font-bold text-gray-500">
                        {((m.total_kwh / (stats.total_kwh || 1)) * 100).toFixed(1)}%
                      </span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Notification history */}
      <section className="mb-8" aria-labelledby="notifications-heading">
        <div className="mb-4 flex items-center justify-between">
          <h2 id="notifications-heading" className="flex items-center gap-2 text-lg font-semibold text-gray-900 dark:text-gray-100">
            <Bell className="h-4 w-4 text-yellow-500" aria-hidden="true" />
            Certificate alerts
          </h2>
          {notifications.some((n) => !n.read) && (
            <span className="rounded-full bg-yellow-100 px-2 py-0.5 text-[10px] font-bold uppercase text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400">
              {notifications.filter((n) => !n.read).length} unread
            </span>
          )}
        </div>
        {notificationsError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">Failed to load notifications.</p>
        )}
        <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-800">
          <table className="min-w-full divide-y divide-gray-200 bg-white text-sm dark:divide-gray-800 dark:bg-gray-900">
            <thead>
              <tr className="bg-gray-50 dark:bg-gray-800/50">
                <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Event</th>
                <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Certificate</th>
                <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">When</th>
                <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {notificationsLoading ? (
                <><TableRowSkeleton cols={4} /><TableRowSkeleton cols={4} /><TableRowSkeleton cols={4} /></>
              ) : notifications.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-6 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
                    No certificate alerts yet.
                  </td>
                </tr>
              ) : notifications.slice(0, pageSize).map((n) => (
                <tr
                  key={n.id}
                  onClick={() => {
                    if (!n.read && !markReadMutation.isPending) markReadMutation.mutate(n.id)
                  }}
                  className={`transition-colors ${n.read ? '' : 'cursor-pointer bg-yellow-50/50 hover:bg-yellow-50 dark:bg-yellow-900/10 dark:hover:bg-yellow-900/20'}`}
                >
                  <td className="px-6 py-3">
                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${EVENT_TYPE_STYLES[n.event_type]}`}>
                      {n.event_type}
                    </span>
                  </td>
                  <td className="px-6 py-3 font-mono text-[10px] text-gray-500">{n.certificate_id}</td>
                  <td className="px-6 py-3 text-gray-500">{new Date(n.created_at).toLocaleString()}</td>
                  <td className="px-6 py-3 text-right">
                    <span className={`text-[10px] font-bold uppercase ${n.read ? 'text-gray-400' : 'text-yellow-600 dark:text-yellow-400'}`}>
                      {n.read ? 'Read' : 'Unread'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recent Activity */}
      <section aria-labelledby="readings-heading">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
          <h2 id="readings-heading" className="text-lg font-semibold text-gray-900 dark:text-gray-100">Recent readings</h2>
          <div className="flex items-center gap-2">
            <label htmlFor="readings-page-size" className="text-xs font-medium text-gray-600 dark:text-gray-400">
              Rows per page
            </label>
            <select
              id="readings-page-size"
              value={pageSize}
              onChange={(e) => handlePageSizeChange(Number(e.target.value) as PageSize)}
              className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-900 dark:border-gray-700 dark:bg-gray-950 dark:text-gray-100"
            >
              {PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>{size}</option>
              ))}
            </select>
          </div>
        </div>
        {readingsError && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">Failed to load readings.</p>
        )}
        <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-800">
          <table className="min-w-full divide-y divide-gray-200 bg-white text-sm dark:divide-gray-800 dark:bg-gray-900">
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {readingsLoading ? (
                <><TableRowSkeleton cols={4} /><TableRowSkeleton cols={4} /></>
              ) : readings?.slice(0, pageSize).map((r) => (
                <tr key={r.id}>
                  <td className="px-6 py-3 font-mono text-[10px] text-gray-500">{r.id}</td>
                  <td className="px-6 py-3 text-gray-900 dark:text-gray-100 font-medium">{r.kwh.toFixed(3)} kWh</td>
                  <td className="px-6 py-3 text-gray-500">{new Date(r.timestamp).toLocaleString()}</td>
                  <td className="px-6 py-3 text-right">
                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${r.verified ? 'bg-green-100 text-green-700 dark:bg-green-900/30' : 'bg-yellow-100 text-yellow-700'}`}>
                      {r.verified ? 'Verified' : 'Pending'}
                    </span>
                  </td>
                </tr>
              ) : readingsPage?.readings.map((r) => (
                <MeterReadingRow key={r.id} reading={r} />
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
          <p className="text-xs text-gray-600 dark:text-gray-400">
            {totalReadings === 0
              ? 'No readings'
              : `${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()} of ${totalReadings.toLocaleString()}`}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => goToPage(page - 1)}
              disabled={!canGoPrevious}
              aria-label="Previous page of readings"
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-800 dark:text-gray-400 dark:hover:bg-gray-900"
            >
              Previous
            </button>
            <span className="text-xs text-gray-600 dark:text-gray-400">
              Page {page} of {totalPages}
            </span>
            <button
              type="button"
              onClick={() => goToPage(page + 1)}
              disabled={!canGoNext}
              aria-label="Next page of readings"
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-800 dark:text-gray-400 dark:hover:bg-gray-900"
            >
              Next
            </button>
          </div>
        </div>
        <p aria-live="polite" role="status" className="sr-only">
          {totalReadings === 0
            ? 'No readings to display.'
            : `Showing readings ${rangeStart} to ${rangeEnd} of ${totalReadings}. Page ${page} of ${totalPages}.`}
        </p>
      </section>

      <OnboardingWizard open={onboardingOpen} onClose={() => setOnboardingOpen(false)} />
    </div>
    </WalletGate>
  )
}
