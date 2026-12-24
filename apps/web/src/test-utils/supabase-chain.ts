/**
 * Tiny chainable Supabase query-builder double for route tests.
 *
 * `db.from(table)` returns a chain whose filter methods all return the chain.
 * The chain records every call (so tests can assert on payloads/filters) and
 * resolves to a result chosen by the FIRST method invoked on it:
 *   select | insert | update | upsert | delete
 * Terminal `.single()` / `.maybeSingle()` and a plain `await chain` both resolve
 * to that result.
 */
import { vi } from 'vitest'

export type ChainResult = { data?: unknown; error?: unknown; count?: number | null }
export type TableResults = Partial<Record<'select' | 'insert' | 'update' | 'upsert' | 'delete', ChainResult>>

export interface RecordedCall {
  table: string
  op: string
  method: string
  args: unknown[]
}

export function createSupabaseDouble(tables: Record<string, TableResults>) {
  const calls: RecordedCall[] = []

  function makeChain(table: string) {
    let op: string | null = null
    const resolve = (): ChainResult => tables[table]?.[(op ?? 'select') as keyof TableResults] ?? { data: null, error: null }

    const chain: Record<string, unknown> = {}
    const methods = [
      'select', 'insert', 'update', 'upsert', 'delete',
      'eq', 'neq', 'is', 'in', 'lt', 'lte', 'gt', 'gte', 'order', 'limit', 'range', 'match',
    ]
    for (const method of methods) {
      chain[method] = vi.fn((...args: unknown[]) => {
        if (op === null && ['select', 'insert', 'update', 'upsert', 'delete'].includes(method)) op = method
        calls.push({ table, op: op ?? method, method, args })
        return chain
      })
    }
    chain.single = vi.fn(() => Promise.resolve(resolve()))
    chain.maybeSingle = vi.fn(() => Promise.resolve(resolve()))
    chain.then = (onFulfilled: (v: ChainResult) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onFulfilled, onRejected)
    return chain
  }

  const db = {
    from: vi.fn((table: string) => makeChain(table)),
    auth: {
      admin: {
        createUser: vi.fn(),
        getUserById: vi.fn(),
        updateUserById: vi.fn(),
      },
    },
  }

  /** All recorded calls for `table` whose first operation was `op`. */
  const callsFor = (table: string, op: string, method?: string) =>
    calls.filter((c) => c.table === table && c.op === op && (method ? c.method === method : true))

  return { db, calls, callsFor }
}
