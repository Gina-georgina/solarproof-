'use client'

import { Suspense, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'

type Result = { cooperative_id: string; role: 'admin' | 'viewer'; created_account: boolean }

function AcceptInvitation() {
  const token = useSearchParams().get('token') ?? ''
  const [password, setPassword] = useState('')
  const [state, setState] = useState<'idle' | 'submitting' | 'done'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setState('submitting')
    try {
      const res = await fetch('/api/cooperative/invite/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, ...(password ? { password } : {}) }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(body?.error ?? 'Could not accept the invitation')
        setState('idle')
        return
      }
      setResult(body as Result)
      setState('done')
    } catch {
      setError('Network error. Please try again.')
      setState('idle')
    }
  }

  if (!token) {
    return <p role="alert" className="text-sm text-red-600 dark:text-red-400">This invitation link is missing its token.</p>
  }

  if (state === 'done' && result) {
    return (
      <div role="status" className="space-y-3">
        <p className="text-sm text-gray-800 dark:text-gray-200">
          You have joined the cooperative as {result.role === 'admin' ? 'an admin' : 'a viewer'}.
        </p>
        <Link href="/" className="inline-block rounded-md bg-yellow-400 px-4 py-2 text-sm font-medium text-gray-900 hover:bg-yellow-500">
          Sign in to continue
        </Link>
      </div>
    )
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-gray-600 dark:text-gray-400">
        Choose a password to create your account. If you already have a SolarProof account with the invited email,
        sign in first and leave the password empty.
      </p>
      <div>
        <label htmlFor="invite-password" className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">
          Password (min. 8 characters)
        </label>
        <input
          id="invite-password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
        />
      </div>
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button
        type="submit"
        disabled={state === 'submitting'}
        className="rounded-md bg-yellow-400 px-4 py-2 text-sm font-medium text-gray-900 hover:bg-yellow-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {state === 'submitting' ? 'Accepting...' : 'Accept invitation'}
      </button>
    </form>
  )
}

export default function InvitePage() {
  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <h1 className="mb-4 text-2xl font-bold text-gray-900 dark:text-gray-100">Join a cooperative</h1>
      <Suspense fallback={<p className="text-sm text-gray-500">Loading...</p>}>
        <AcceptInvitation />
      </Suspense>
    </div>
  )
}
