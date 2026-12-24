'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Users } from 'lucide-react'

type Role = 'admin' | 'viewer'
type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired'

interface Invitation {
  id: string
  email: string
  role: Role
  status: InvitationStatus
  expires_at: string
  created_at: string
}

class ForbiddenError extends Error {}

async function fetchInvitations(): Promise<Invitation[]> {
  const res = await fetch('/api/cooperative/invitations')
  if (res.status === 403) throw new ForbiddenError('forbidden')
  if (!res.ok) throw new Error('Failed to load invitations')
  const body = await res.json()
  return body.invitations as Invitation[]
}

async function sendInvitation(input: { email: string; role: Role }): Promise<{ invite_url: string; expires_at: string }> {
  const res = await fetch('/api/cooperative/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const detail = body?.details?.fieldErrors?.email?.[0]
    throw new Error(detail ?? body?.error ?? 'Failed to send invitation')
  }
  return body
}

async function revokeInvitation(id: string): Promise<void> {
  const res = await fetch(`/api/cooperative/invitations/${id}`, { method: 'DELETE' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body?.error ?? 'Failed to revoke invitation')
  }
}

const STATUS_STYLES: Record<InvitationStatus, string> = {
  pending: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  accepted: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  revoked: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  expired: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
}

/**
 * Settings section for inviting operators to the cooperative (#801).
 * Admins can invite (admin/viewer), see invitation status and revoke pending
 * invitations. Viewers see a read-only notice.
 */
export function TeamAccess() {
  const queryClient = useQueryClient()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('viewer')
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string; link?: string } | null>(null)

  const { data, isLoading, error } = useQuery({
    queryKey: ['cooperative-invitations'],
    queryFn: fetchInvitations,
    retry: (count, err) => !(err instanceof ForbiddenError) && count < 2,
  })

  const invite = useMutation({
    mutationFn: sendInvitation,
    onSuccess: (result) => {
      setEmail('')
      setMessage({
        kind: 'success',
        text: `Invitation sent. It expires ${new Date(result.expires_at).toLocaleString()}.`,
        link: result.invite_url,
      })
      void queryClient.invalidateQueries({ queryKey: ['cooperative-invitations'] })
    },
    onError: (err: Error) => setMessage({ kind: 'error', text: err.message }),
  })

  const revoke = useMutation({
    mutationFn: revokeInvitation,
    onSuccess: () => {
      setMessage({ kind: 'success', text: 'Invitation revoked.' })
      void queryClient.invalidateQueries({ queryKey: ['cooperative-invitations'] })
    },
    onError: (err: Error) => setMessage({ kind: 'error', text: err.message }),
  })

  const forbidden = error instanceof ForbiddenError

  return (
    <section
      aria-labelledby="team-access-heading"
      className="rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-800 dark:bg-gray-950"
    >
      <div className="mb-4 flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-yellow-100 dark:bg-yellow-900/30">
          <Users className="h-5 w-5 text-yellow-600 dark:text-yellow-400" aria-hidden="true" />
        </div>
        <div>
          <h2 id="team-access-heading" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            Team access
          </h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Invite operators to this cooperative. Admins can register meters and retire certificates; viewers are read-only.
            Invitation links expire after 48 hours.
          </p>
        </div>
      </div>

      {forbidden ? (
        <p className="text-sm text-gray-600 dark:text-gray-400">Only cooperative admins can manage team access.</p>
      ) : (
        <div className="space-y-5">
          <form
            className="flex flex-col gap-3 sm:flex-row sm:items-end"
            onSubmit={(e) => {
              e.preventDefault()
              setMessage(null)
              invite.mutate({ email: email.trim(), role })
            }}
          >
            <div className="flex-1">
              <label htmlFor="invite-email" className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                Email address
              </label>
              <input
                id="invite-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="teammate@example.com"
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
              />
            </div>
            <div>
              <label htmlFor="invite-role" className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
                Role
              </label>
              <select
                id="invite-role"
                value={role}
                onChange={(e) => setRole(e.target.value as Role)}
                className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
              >
                <option value="viewer">Viewer (read-only)</option>
                <option value="admin">Admin</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={invite.isPending || email.trim() === ''}
              className="rounded-md bg-yellow-400 px-4 py-2 text-sm font-medium text-gray-900 hover:bg-yellow-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {invite.isPending ? 'Sending...' : 'Send invitation'}
            </button>
          </form>

          {message && (
            <div
              role={message.kind === 'error' ? 'alert' : 'status'}
              className={`rounded-md p-3 text-sm ${
                message.kind === 'error'
                  ? 'bg-red-50 text-red-800 dark:bg-red-900/20 dark:text-red-300'
                  : 'bg-green-50 text-green-800 dark:bg-green-900/20 dark:text-green-300'
              }`}
            >
              <p>{message.text}</p>
              {message.link && (
                <p className="mt-1 break-all font-mono text-xs">
                  Share manually: <span data-testid="invite-link">{message.link}</span>
                </p>
              )}
            </div>
          )}

          <div>
            <h3 className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">Invitations</h3>
            {isLoading ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">Loading invitations...</p>
            ) : error ? (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">Failed to load invitations.</p>
            ) : (data ?? []).length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">No invitations yet.</p>
            ) : (
              <ul className="divide-y divide-gray-200 dark:divide-gray-800">
                {(data ?? []).map((inv) => (
                  <li key={inv.id} className="flex items-center justify-between gap-4 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{inv.email}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {inv.role === 'admin' ? 'Admin' : 'Viewer'} · {inv.status === 'pending' ? 'expires' : 'expired/closed'}{' '}
                        {new Date(inv.expires_at).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${STATUS_STYLES[inv.status]}`}>
                        {inv.status}
                      </span>
                      {inv.status === 'pending' && (
                        <button
                          type="button"
                          onClick={() => revoke.mutate(inv.id)}
                          disabled={revoke.isPending}
                          aria-label={`Revoke invitation for ${inv.email}`}
                          className="text-xs font-medium text-red-600 hover:underline disabled:opacity-60 dark:text-red-400"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
