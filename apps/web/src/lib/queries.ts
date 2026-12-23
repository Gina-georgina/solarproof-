import { useMutation } from '@tanstack/react-query'
import { enqueueMutation, isOffline } from './offline-queue'

export interface ChainOfCustody {
  certificate: {
    id: string
    kwh: number
    issued_at: string
    retired: boolean
    retired_at: string | null
    retired_by: string | null
  }
  on_chain: {
    anchor_tx: string
    anchor_explorer: string
    mint_tx: string
    mint_explorer: string
  }
  meter_proof:
    | {
        meter_id: string
        reading_hash: string
        signature_hex: string
        kwh: number
        timestamp: string
        verified: boolean
      }
    | null
}

export async function verifyCertificate(id: string): Promise<ChainOfCustody> {
  if (isOffline()) {
    enqueueMutation({
      kind: 'verify-certificate',
      payload: { id },
      description: `Verify certificate ${id}`,
    })
    throw new OfflineQueuedError('Verification queued while offline')
  }

  const response = await fetch(`/api/verify?id=${encodeURIComponent(id)}`)
  const body = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error((body as { error?: string })?.error ?? 'Verification failed')
  }

  return body as ChainOfCustody
}

/**
 * Thrown when a mutation could not be sent because the app is offline and
 * has instead been queued for replay on reconnect.
 */
export class OfflineQueuedError extends Error {
  readonly queued = true

  constructor(message = 'Queued while offline') {
    super(message)
    this.name = 'OfflineQueuedError'
  }
}

export function isOfflineQueuedError(error: unknown): error is OfflineQueuedError {
  return (
    error instanceof OfflineQueuedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { queued?: unknown }).queued === true)
  )
}

export function useVerifyCertificate() {
  return useMutation<ChainOfCustody, Error, string>({
    mutationFn: verifyCertificate,
    retry: false,
  })
}

/**
 * Public, non-PII aggregate profile for a cooperative.
 *
 * Intentionally excludes sensitive fields such as `admin_address` and
 * operator contact details (e.g. email). Only aggregate/transparency data
 * is exposed here for the public /cooperatives/[id] page.
 */
export interface PublicCooperativeProfile {
  id: string
  name: string
  location: string | null
  total_kwh_produced: number
  active_meters: number
  certificates_issued: number
}

/**
 * Fetch the public aggregate profile for a cooperative.
 *
 * The API endpoint is expected to return only non-PII fields; this helper
 * additionally strips any unexpected sensitive fields defensively so that
 * PII can never leak into the public page.
 */
export async function getPublicCooperativeProfile(
  id: string,
): Promise<PublicCooperativeProfile> {
  if (isOffline()) {
    throw new OfflineQueuedError('Cooperative profile unavailable while offline')
  }

  const response = await fetch(
    `/api/cooperatives/${encodeURIComponent(id)}/public`,
  )
  const body = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(
      (body as { error?: string })?.error ?? 'Failed to load cooperative profile',
    )
  }

  const raw = (body ?? {}) as Record<string, unknown>

  return {
    id: typeof raw.id === 'string' ? raw.id : id,
    name: typeof raw.name === 'string' ? raw.name : '',
    location: typeof raw.location === 'string' ? raw.location : null,
    total_kwh_produced:
      typeof raw.total_kwh_produced === 'number' ? raw.total_kwh_produced : 0,
    active_meters:
      typeof raw.active_meters === 'number' ? raw.active_meters : 0,
    certificates_issued:
      typeof raw.certificates_issued === 'number'
        ? raw.certificates_issued
        : 0,
  }
}

export interface MeterReadingSubmission {
  meterId: string
  kwh: number
  timestamp?: string
}

/**
 * Submit a meter reading. When offline, the submission is queued and replayed
 * on reconnect instead of failing silently.
 */
export async function submitMeterReading(
  reading: MeterReadingSubmission,
): Promise<{ queued: boolean }> {
  if (isOffline()) {
    enqueueMutation({
      kind: 'submit-meter-reading',
      payload: reading,
      description: `Meter reading for ${reading.meterId}`,
    })
    return { queued: true }
  }

  const response = await fetch('/api/meter-readings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reading),
  })
  const body = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(
      (body as { error?: string })?.error ?? 'Failed to submit meter reading',
    )
  }

  return { queued: false }
}

export function useSubmitMeterReading() {
  return useMutation<{ queued: boolean }, Error, MeterReadingSubmission>({
    mutationFn: submitMeterReading,
    retry: false,
  })
}

export interface RetireCertificatePayload {
  certificateId: string
  beneficiary?: string
  reason?: string
}

/**
 * Retire a certificate. When offline, the retirement is queued and replayed
 * on reconnect instead of failing silently.
 */
export async function retireCertificate(
  payload: RetireCertificatePayload,
): Promise<{ queued: boolean }> {
  if (isOffline()) {
    enqueueMutation({
      kind: 'retire-certificate',
      payload,
      description: `Retire certificate ${payload.certificateId}`,
    })
    return { queued: true }
  }

  const response = await fetch(
    `/api/certificates/${encodeURIComponent(payload.certificateId)}/retire`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
  const body = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(
      (body as { error?: string })?.error ?? 'Failed to retire certificate',
    )
  }

  return { queued: false }
}

export function useRetireCertificate() {
  return useMutation<{ queued: boolean }, Error, RetireCertificatePayload>({
    mutationFn: retireCertificate,
    retry: false,
  })
}

export interface TransferCertificatePayload {
  certificateId: string
  recipient: string
}

/**
 * Transfer a certificate. When offline, the transfer is queued and replayed
 * on reconnect instead of failing silently.
 */
export async function transferCertificate(
  payload: TransferCertificatePayload,
): Promise<{ queued: boolean }> {
  if (isOffline()) {
    enqueueMutation({
      kind: 'transfer-certificate',
      payload,
      description: `Transfer certificate ${payload.certificateId}`,
    })
    return { queued: true }
  }

  const response = await fetch(
    `/api/certificates/${encodeURIComponent(payload.certificateId)}/transfer`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
  const body = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(
      (body as { error?: string })?.error ?? 'Failed to transfer certificate',
    )
  }

  return { queued: false }
}

export function useTransferCertificate() {
  return useMutation<{ queued: boolean }, Error, TransferCertificatePayload>({
    mutationFn: transferCertificate,
    retry: false,
  })
}