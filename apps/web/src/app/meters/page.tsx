'use client'

import React, { useMemo, useState } from 'react'
import { WalletGate } from '@/components/wallet-gate'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import Link from 'next/link'
import { MapPin, PlusCircle, ShieldOff } from 'lucide-react'
import { ErrorBoundary } from '@/components/error-boundary'
import { usePersistentFilters } from '@/hooks/use-persistent-filters'
import { MetersEmptyState } from '@/components/empty-states/meters-empty-state'
import { ManualReadingForm } from '@/components/manual-reading-form'

interface Meter {
  id: string
  name: string
  serial_number: string
  pubkey_hex: string
  active: boolean
  created_at: string
  cooperative_id: string
  meter_group: string | null
  tags: string[]
  last_reading_at?: string | null
  expected_reading_interval?: number | null
}

const DEFAULT_EXPECTED_INTERVAL_SECONDS = 3600

type HealthLevel = 'green' | 'amber' | 'red'

function getMeterHealth(meter: Meter): { level: HealthLevel; label: string } {
  if (!meter.active) {
    return { level: 'red', label: 'Revoked' }
  }
  const intervalSeconds =
    meter.expected_reading_interval && meter.expected_reading_interval > 0
      ? meter.expected_reading_interval
      : DEFAULT_EXPECTED_INTERVAL_SECONDS
  if (!meter.last_reading_at) {
    return { level: 'red', label: 'No readings' }
  }
  const lastMs = new Date(meter.last_reading_at).getTime()
  if (Number.isNaN(lastMs)) {
    return { level: 'red', label: 'No readings' }
  }
  const elapsedSeconds = (Date.now() - lastMs) / 1000
  if (elapsedSeconds <= intervalSeconds) {
    return { level: 'green', label: 'Healthy' }
  }
  if (elapsedSeconds <= intervalSeconds * 2) {
    return { level: 'amber', label: 'Delayed' }
  }
  return { level: 'red', label: 'Silent' }
}

const HEALTH_STYLES: Record<HealthLevel, { dot: string; badge: string }> = {
  green: {
    dot: 'bg-green-500',
    badge: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
  },
  amber: {
    dot: 'bg-amber-500',
    badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
  },
  red: {
    dot: 'bg-red-500',
    badge: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
  },
}

async function fetchMeters(): Promise<Meter[]> {
  const res = await fetch('/api/meters')
  if (!res.ok) throw new Error('Failed to load meters')
  return res.json()
}

async function registerMeter(body: {
  name: string
  serial_number: string
  pubkey_hex: string
  meter_group?: string
  tags?: string[]
}): Promise<Meter> {
  const res = await fetch('/api/meters', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Registration failed')
  }
  return res.json()
}

async function revokeMeter(id: string): Promise<void> {
  const res = await fetch(`/api/meters/${id}/revoke`, { method: 'PATCH' })
  if (!res.ok) throw new Error('Revoke failed')
}

// ---------------------------------------------------------------------------
// Accessible field wrapper
// ---------------------------------------------------------------------------

interface FieldProps {
  id: string
  label: string
  error?: string
  hint?: string
  required?: boolean
  children: React.ReactNode
}

function Field({ id, label, error, hint, required, children }: FieldProps) {
  const errorId = `${id}-err`
  const hintId = `${id}-hint`
  const describedBy = [error ? errorId : null, hint ? hintId : null]
    .filter(Boolean)
    .join(' ') || undefined

  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
      >
        {label}
        {required && (
          <span className="ms-1 text-red-500" aria-hidden="true">
            *
          </span>
        )}
      </label>
      {hint && (
        <p id={hintId} className="mb-1 text-xs text-gray-400 dark:text-gray-500">
          {hint}
        </p>
      )}
      {/* Clone child and inject aria props */}
      {cloneWithA11y(children, { id, errorId: error ? errorId : undefined, describedBy, hasError: !!error })}
      {error && (
        <p
          id={errorId}
          role="alert"
          aria-live="polite"
          className="mt-1 flex items-center gap-1 text-xs text-red-600 dark:text-red-400"
        >
          <svg className="h-3 w-3 shrink-0" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
            <path
              fillRule="evenodd"
              d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z"
              clipRule="evenodd"
            />
          </svg>
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * Inject aria-invalid, aria-describedby and error-state border class into the
 * immediate child element (an <input> or <textarea>).
 */
function cloneWithA11y(
  children: React.ReactNode,
  opts: { id: string; errorId?: string; describedBy?: string; hasError: boolean }
): React.ReactNode {
  const child = React.Children.only(children) as React.ReactElement<React.HTMLAttributes<HTMLElement> & { 'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling' }>
  const baseClass: string = child.props.className ?? ''
  const errorClass = opts.hasError
    ? baseClass
        .replace('border-gray-300', 'border-red-400')
        .replace('dark:border-gray-700', 'dark:border-red-500')
    : baseClass
  return React.cloneElement(child as React.ReactElement<Record<string, unknown>>, {
    'aria-invalid': opts.hasError ? ('true' as const) : undefined,
    'aria-describedby': opts.describedBy,
    className: errorClass,
  })
}

const INPUT_BASE =
  'w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:placeholder-gray-500'

// ---------------------------------------------------------------------------
// Register form
// ---------------------------------------------------------------------------

interface RegisterFormState {
  name: string
  serial_number: string
  pubkey_hex: string
  meter_group: string
  tags: string
}

interface RegisterFormErrors {
  name?: string
  serial_number?: string
  pubkey_hex?: string
}

function validateRegisterForm(form: RegisterFormState): RegisterFormErrors {
  const errors: RegisterFormErrors = {}
  if (!form.name.trim()) {
    errors.name = 'Meter name is required.'
  } else if (form.name.trim().length < 2) {
    errors.name = 'Meter name must be at least 2 characters.'
  }
  if (!form.serial_number.trim()) {
    errors.serial_number = 'Serial number is required.'
  }
  if (!form.pubkey_hex.trim()) {
    errors.pubkey_hex = 'Ed25519 public key is required.'
  } else if (!/^[0-9a-fA-F]{64}$/.test(form.pubkey_hex.trim())) {
    errors.pubkey_hex = 'Must be exactly 64 hexadecimal characters.'
  }
  return errors
}

function RegisterForm({ onSuccess }: { onSuccess: () => void }) {
  const [form, setForm] = useState<RegisterFormState>({
    name: '',
    serial_number: '',
    pubkey_hex: '',
    meter_group: '',
    tags: '',
  })
  const [fieldErrors, setFieldErrors] = useState<RegisterFormErrors>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  // Track which fields have been touched to avoid showing errors before first submit
  const [touched, setTouched] = useState<Partial<Record<keyof RegisterFormErrors, boolean>>>({})

  const mutation = useMutation({
    mutationFn: (data: RegisterFormState) =>
      registerMeter({
        ...data,
        tags: data.tags
          ? data.tags
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
        meter_group: data.meter_group || undefined,
      }),
    onSuccess: () => {
      setForm({ name: '', serial_number: '', pubkey_hex: '', meter_group: '', tags: '' })
      setFieldErrors({})
      setSubmitError(null)
      setTouched({})
      onSuccess()
    },
    onError: (err: Error) => setSubmitError(err.message),
  })

  function handleBlur(field: keyof RegisterFormErrors) {
    setTouched((t) => ({ ...t, [field]: true }))
    const errors = validateRegisterForm(form)
    setFieldErrors((prev) => ({ ...prev, [field]: errors[field] }))
  }

  function handleChange<K extends keyof RegisterFormState>(field: K, value: string) {
    setForm((f) => ({ ...f, [field]: value }))
    // Clear error on change once field has been touched
    if (touched[field as keyof RegisterFormErrors]) {
      const updated = { ...form, [field]: value }
      const errors = validateRegisterForm(updated)
      setFieldErrors((prev) => ({ ...prev, [field]: errors[field as keyof RegisterFormErrors] }))
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setSubmitError(null)
    const errors = validateRegisterForm(form)
    setFieldErrors(errors)
    // Mark all required fields as touched so errors are visible
    setTouched({ name: true, serial_number: true, pubkey_hex: true })
    if (Object.keys(errors).length > 0) return
    mutation.mutate(form)
  }

  const hasFieldErrors = Object.values(fieldErrors).some(Boolean)

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-900"
      aria-label="Register new meter"
    >
      <h2 className="mb-4 text-base font-semibold text-gray-900 dark:text-gray-100">
        Register new meter
      </h2>

      {submitError && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-400"
        >
          {submitError}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field
          id="meter-name"
          label="Meter name"
          required
          error={touched.name ? fieldErrors.name : undefined}
        >
          <input
            id="meter-name"
            type="text"
            value={form.name}
            onChange={(e) => handleChange('name', e.target.value)}
            onBlur={() => handleBlur('name')}
            placeholder="Solar Array A - Meter 1"
            autoComplete="off"
            className={INPUT_BASE}
          />
        </Field>

        <Field
          id="meter-serial"
          label="Serial number"
          required
          error={touched.serial_number ? fieldErrors.serial_number : undefined}
        >
          <input
            id="meter-serial"
            type="text"
            value={form.serial_number}
            onChange={(e) => handleChange('serial_number', e.target.value)}
            onBlur={() => handleBlur('serial_number')}
            placeholder="MTR-001"
            autoComplete="off"
            className={INPUT_BASE}
          />
        </Field>

        <Field
          id="meter-pubkey"
          label="Ed25519 public key"
          required
          hint="64 hexadecimal characters"
          error={touched.pubkey_hex ? fieldErrors.pubkey_hex : undefined}
        >
          <input
            id="meter-pubkey"
            type="text"
            value={form.pubkey_hex}
            onChange={(e) => handleChange('pubkey_hex', e.target.value)}
            onBlur={() => handleBlur('pubkey_hex')}
            placeholder="0a1b2c…"
            autoComplete="off"
            inputMode="text"
            className={`${INPUT_BASE} font-mono`}
          />
        </Field>

        <Field id="meter-group" label="Group (optional)">
          <input
            id="meter-group"
            type="text"
            value={form.meter_group}
            onChange={(e) => handleChange('meter_group', e.target.value)}
            placeholder="North Farm"
            className={INPUT_BASE}
          />
        </Field>

        <Field id="meter-tags" label="Labels (optional)" hint="Comma-separated values">
          <input
            id="meter-tags"
            type="text"
            value={form.tags}
            onChange={(e) => handleChange('tags', e.target.value)}
            placeholder="residential, phase-1"
            className={INPUT_BASE}
          />
        </Field>
      </div>

      <button
        type="submit"
        disabled={mutation.isPending || hasFieldErrors}
        aria-busy={mutation.isPending}
        aria-disabled={mutation.isPending || hasFieldErrors}
        className="mt-4 inline-flex items-center gap-2 rounded-md bg-yellow-400 px-4 py-2 text-sm font-medium text-gray-900 transition-colors hover:bg-yellow-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {mutation.isPending ? (
          <svg
            className="h-4 w-4 animate-spin"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
        ) : (
          <PlusCircle className="h-4 w-4" aria-hidden="true" />
        )}
        {mutation.isPending ? 'Registering…' : 'Register meter'}
      </button>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Revoke confirmation dialog
// ---------------------------------------------------------------------------
function RevokeDialog({
  meter,
  onConfirm,
  onCancel,
  pending,
}: {
  meter: Meter
  onConfirm: () => void
  onCancel: () => void
  pending: boolean
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="revoke-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-sm rounded-xl bg-white p-6 shadow-xl dark:bg-gray-900">
        <h3
          id="revoke-title"
          className="mb-2 text-base font-semibold text-gray-900 dark:text-gray-100"
        >
          Revoke meter?
        </h3>
        <p className="mb-4 text-sm text-gray-600 dark:text-gray-400">
          Meter <span className="font-mono font-medium">{meter.serial_number}</span> will be
          deactivated and can no longer submit readings.
        </p>
        <div className="flex justify-end gap-3">
          <button
            onClick={onCancel}
            disabled={pending}
            className="rounded-md px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={pending}
            aria-busy={pending}
            className="inline-flex items-center gap-2 rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pending && (
              <svg
                className="h-4 w-4 animate-spin"
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path
                  className="opacity-75"
                  fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                />
              </svg>
            )}
            {pending ? 'Revoking…' : 'Revoke'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Meters page
// ---------------------------------------------------------------------------

interface MeterFilters {
  status: 'all' | 'active' | 'revoked'
  group: string
  tag: string
}

const DEFAULT_METER_FILTERS: MeterFilters = {
  status: 'all',
  group: '',
  tag: '',
}

export default function MetersPage() {
  const qc = useQueryClient()
  const [revokeTarget, setRevokeTarget] = useState<Meter | null>(null)
  const [showManualReading, setShowManualReading] = useState(false)

  const { filters, setFilter, resetFilters, isRestored } = usePersistentFilters<MeterFilters>(
    'meters',
    DEFAULT_METER_FILTERS
  )

  const { data: meters, isLoading, error } = useQuery({
    queryKey: ['meters'],
    queryFn: fetchMeters,
  })

  const groups = useMemo(() => {
    const set = new Set<string>()
    meters?.forEach((m) => {
      if (m.meter_group) set.add(m.meter_group)
    })
    return Array.from(set).sort()
  }, [meters])

  const tags = useMemo(() => {
    const set = new Set<string>()
    meters?.forEach((m) => m.tags.forEach((t) => set.add(t)))
    return Array.from(set).sort()
  }, [meters])

  const filteredMeters = useMemo(() => {
    if (!meters) return meters
    return meters.filter((m) => {
      if (filters.status === 'active' && !m.active) return false
      if (filters.status === 'revoked' && m.active) return false
      if (filters.group && m.meter_group !== filters.group) return false
      if (filters.tag && !m.tags.includes(filters.tag)) return false
      return true
    })
  }, [meters, filters])

  const filtersActive =
    filters.status !== DEFAULT_METER_FILTERS.status ||
    filters.group !== DEFAULT_METER_FILTERS.group ||
    filters.tag !== DEFAULT_METER_FILTERS.tag

  const revokeMutation = useMutation({
    mutationFn: revokeMeter,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['meters'] })
      setRevokeTarget(null)
    },
  })

  return (
    <WalletGate>
      <div className="mx-auto max-w-7xl px-4 py-8">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Meters</h1>
          <Link
            href="/meters/map"
            className="inline-flex items-center gap-2 rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400 focus-visible:ring-offset-2 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            <MapPin className="h-4 w-4" aria-hidden="true" />
            View map
          </Link>
        </div>

        <div className="mb-8">
          <RegisterForm onSuccess={() => qc.invalidateQueries({ queryKey: ['meters'] })} />
        </div>

        <div className="mb-8">
          <button
            type="button"
            onClick={() => setShowManualReading((v) => !v)}
            aria-expanded={showManualReading}
            aria-controls="manual-reading-section"
            className="inline-flex items-center gap-2 rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {showManualReading ? 'Hide manual reading form' : 'Submit manual reading'}
          </button>
          {showManualReading && (
            <div id="manual-reading-section" className="mt-4">
              <ManualReadingForm
                meters={meters ?? []}
                onSuccess={() => qc.invalidateQueries({ queryKey: ['meters'] })}
              />
            </div>
          )}
        </div>

        {error && (
          <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
            Failed to load meters.
          </p>
        )}

        <div
          className="mb-4 flex flex-wrap items-end gap-3"
          role="group"
          aria-label="Meter filters"
        >
          <div>
            <label
              htmlFor="filter-status"
              className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
            >
              Status
            </label>
            <select
              id="filter-status"
              value={filters.status}
              onChange={(e) => setFilter('status', e.target.value as MeterFilters['status'])}
              className={INPUT_BASE}
            >
              <option value="all">All</option>
              <option value="active">Active</option>
              <option value="revoked">Revoked</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="filter-group"
              className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
            >
              Group
            </label>
            <select
              id="filter-group"
              value={filters.group}
              onChange={(e) => setFilter('group', e.target.value)}
              className={INPUT_BASE}
            >
              <option value="">All groups</option>
              {groups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="filter-tag"
              className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
            >
              Label
            </label>
            <select
              id="filter-tag"
              value={filters.tag}
              onChange={(e) => setFilter('tag', e.target.value)}
              className={INPUT_BASE}
            >
              <option value="">All labels</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={resetFilters}
            disabled={!filtersActive}
            className="rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            Reset filters
          </button>
        </div>

        {!isLoading && isRestored && !error && meters && meters.length === 0 ? (
          <MetersEmptyState
            title="No meters registered yet"
            description="Register your first meter to start collecting readings, or follow the hardware integration guide to connect a device."
            ctaLabel="Read the hardware integration guide"
            ctaHref="/docs/hardware-integration"
          />
        ) : (
        <ErrorBoundary inline label="Meter list">
        <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-800">
          <div className="overflow-x-auto">
            <table
              className="min-w-full divide-y divide-gray-200 bg-white text-sm dark:divide-gray-800 dark:bg-gray-900"
              aria-label="Registered meters"
              aria-busy={isLoading}
            >
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-800/50">
                  {['Name', 'Serial number', 'Group', 'Labels', 'Health', 'Status', 'Actions'].map((h) => (
                    <th
                      key={h}
                      scope="col"
                      className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400"
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody
                className="divide-y divide-gray-100 dark:divide-gray-800"
                aria-busy={isLoading}
                aria-live="polite"
              >
                {isLoading || !isRestored ? (
                  Array.from({ length: 4 }).map((_, i) => (
                    <TableRowSkeleton key={i} cols={7} />
                  ))
                ) : filteredMeters && filteredMeters.length > 0 ? (
                  filteredMeters.map((m) => {
                    const health = getMeterHealth(m)
                    const healthStyle = HEALTH_STYLES[health.level]
                    return (
                    <tr
                      key={m.id}
                      className="transition-colors hover:bg-gray-50 dark:hover:bg-gray-800/40"
                    >
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-gray-100">
                        {m.name}
                      </td>
                      <td className="px-4 py-3 text-gray-600 dark:text-gray-400">
                        {m.serial_number}
                      </td>
                      <td className="px-4 py-3 text-gray-600 dark:text-gray-400">
                        {m.meter_group || <span className="italic text-gray-400">None</span>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {m.tags.length > 0 ? (
                            m.tags.map((tag) => (
                              <span
                                key={tag}
                                className="inline-flex items-center rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-400"
                              >
                                {tag}
                              </span>
                            ))
                          ) : (
                            <span className="text-xs text-gray-400">—</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${healthStyle.badge}`}
                          aria-label={`Health: ${health.label}`}
                          title={
                            m.last_reading_at
                              ? `Last reading: ${new Date(m.last_reading_at).toLocaleString()}`
                              : 'No readings received'
                          }
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${healthStyle.dot}`}
                            aria-hidden="true"
                          />
                          {health.label}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                            m.active
                              ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                              : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
                          }`}
                        >
                          {m.active ? 'Active' : 'Revoked'}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {m.active && (
                          <button
                            onClick={() => setRevokeTarget(m)}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20"
                            aria-label={`Revoke meter ${m.serial_number}`}
                          >
                            <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                    )
                  })
                ) : (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-sm text-gray-500 dark:text-gray-400"
                    >
                      {meters && meters.length > 0
                        ? 'No meters match the current filters.'
                        : 'No meters registered yet.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        </ErrorBoundary>
        )}

        {revokeTarget && (
          <RevokeDialog
            meter={revokeTarget}
            onConfirm={() => revokeMutation.mutate(revokeTarget.id)}
            onCancel={() => setRevokeTarget(null)}
            pending={revokeMutation.isPending}
          />
        )}
      </div>
    </WalletGate>
  )
}
