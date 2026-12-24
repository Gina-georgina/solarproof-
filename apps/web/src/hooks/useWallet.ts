'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

const STORAGE_KEY = 'solarproof-wallet'

/**
 * How often (ms) to poll Freighter's isAllowed() while a wallet is connected.
 * Keeps UI state in sync if the user locks their extension or switches account.
 * 30 s is intentionally infrequent — it only fires while the tab is active.
 */
const SESSION_POLL_MS = 30_000

export type WalletType = 'freighter' | 'walletconnect'

interface WalletState {
  address: string | null
  connected: boolean
  walletType: WalletType | null
}

const initial: WalletState = { address: null, connected: false, walletType: null }

function isFreighterAvailable(): boolean {
  return typeof window !== 'undefined' && 'freighter' in window
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getFreighter(): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (window as any).freighter
}

/**
 * WalletConnect support is provided through an optional bridge injected on
 * `window.walletConnect` (e.g. by the WalletConnect provider). When absent,
 * WalletConnect connections are unavailable but Freighter keeps working.
 */
function isWalletConnectAvailable(): boolean {
  return typeof window !== 'undefined' && 'walletConnect' in window
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getWalletConnect(): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (window as any).walletConnect
}

/**
 * Clears all stale wallet/session data from sessionStorage.
 * Call this whenever a session expires or the wallet is explicitly disconnected.
 */
function clearPersistedSession(): void {
  sessionStorage.removeItem(STORAGE_KEY)
}

export function useWallet() {
  const [state, setState] = useState<WalletState>(initial)
  // `loading` is true during the initial session restore and while a connect
  // request is in flight, so the navbar can render a pending indicator.
  const [loading, setLoading] = useState(true)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  /** Stop the background session-validity poll. */
  function stopPoll() {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  /**
   * Immediately wipe all in-memory and persisted state and stop polling.
   * Used internally when a session expires so no stale data lingers.
   */
  const expireSession = useCallback(() => {
    stopPoll()
    setState(initial)
    clearPersistedSession()
  }, [])

  /**
   * Start polling Freighter's isAllowed() every SESSION_POLL_MS while the tab
   * is visible. Immediately expires the session if the wallet is no longer
   * authorised (e.g. the user locked Freighter or removed the permission).
   */
  const startPoll = useCallback((walletType: WalletType = 'freighter') => {
    stopPoll()

    if (walletType === 'walletconnect') {
      if (!isWalletConnectAvailable()) return

      pollRef.current = setInterval(async () => {
        if (document.visibilityState === 'hidden') return

        try {
          const wc = getWalletConnect()
          const isConnected: boolean = await wc.isConnected()
          if (!isConnected) {
            expireSession()
          } else {
            const currentAddress: string = await wc.getAccount()
            setState((prev) => {
              if (prev.address !== currentAddress) {
                const next: WalletState = {
                  address: currentAddress,
                  connected: true,
                  walletType: 'walletconnect',
                }
                sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next))
                return next
              }
              return prev
            })
          }
        } catch {
          expireSession()
        }
      }, SESSION_POLL_MS)
      return
    }

    if (!isFreighterAvailable()) return

    pollRef.current = setInterval(async () => {
      // Only poll while the tab is visible to save battery / requests.
      if (document.visibilityState === 'hidden') return

      try {
        const freighter = getFreighter()
        const isAllowed: boolean = await freighter.isAllowed()
        if (!isAllowed) {
          expireSession()
        } else {
          // If the user switched accounts, pick up the new public key.
          const currentAddress: string = await freighter.getPublicKey()
          setState((prev) => {
            if (prev.address !== currentAddress) {
              const next: WalletState = {
                address: currentAddress,
                connected: true,
                walletType: 'freighter',
              }
              sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next))
              return next
            }
            return prev
          })
        }
      } catch {
        // Network / extension error — treat as expired to be safe.
        expireSession()
      }
    }, SESSION_POLL_MS)
  }, [expireSession])

  // ── Restore persisted state on mount ───────────────────────────────────────
  useEffect(() => {
    async function restore() {
      try {
        const stored = sessionStorage.getItem(STORAGE_KEY)
        if (!stored) return

        const { address, walletType } = JSON.parse(stored) as WalletState
        const restoredType: WalletType = walletType === 'walletconnect' ? 'walletconnect' : 'freighter'

        if (!address) {
          clearPersistedSession()
          return
        }

        if (restoredType === 'walletconnect') {
          if (!isWalletConnectAvailable()) {
            clearPersistedSession()
            return
          }
          const wc = getWalletConnect()
          const isConnected: boolean = await wc.isConnected()
          if (isConnected) {
            const currentAddress: string = await wc.getAccount()
            setState({ address: currentAddress, connected: true, walletType: 'walletconnect' })
            startPoll('walletconnect')
          } else {
            clearPersistedSession()
          }
          return
        }

        if (!isFreighterAvailable()) {
          clearPersistedSession()
          return
        }

        // Re-check authorisation without prompting the user.
        const freighter = getFreighter()
        const isAllowed: boolean = await freighter.isAllowed()
        if (isAllowed) {
          // Verify the persisted address still matches the active account.
          const currentAddress: string = await freighter.getPublicKey()
          setState({ address: currentAddress, connected: true, walletType: 'freighter' })
          startPoll('freighter')
        } else {
          // Session was invalid — clear everything so stale data never shows.
          clearPersistedSession()
        }
      } catch {
        clearPersistedSession()
      } finally {
        setLoading(false)
      }
    }
    restore()

    return () => stopPoll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Visibility-change listener ─────────────────────────────────────────────
  // Re-check session immediately when the user returns to the tab so stale
  // state is never shown even if the poll timer hasn't fired yet.
  useEffect(() => {
    async function handleVisibilityChange() {
      if (document.visibilityState !== 'visible') return
      if (!state.connected) return

      if (state.walletType === 'walletconnect') {
        if (!isWalletConnectAvailable()) return
        try {
          const wc = getWalletConnect()
          const isConnected: boolean = await wc.isConnected()
          if (!isConnected) expireSession()
        } catch {
          expireSession()
        }
        return
      }

      if (!isFreighterAvailable()) return

      try {
        const freighter = getFreighter()
        const isAllowed: boolean = await freighter.isAllowed()
        if (!isAllowed) {
          expireSession()
        }
      } catch {
        expireSession()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [state.connected, state.walletType, expireSession])

  // ── connect ────────────────────────────────────────────────────────────────
  const connect = useCallback(
    async (preferredType?: WalletType) => {
      const walletType: WalletType =
        preferredType ?? (isFreighterAvailable() ? 'freighter' : 'walletconnect')

      if (walletType === 'walletconnect') {
        if (!isWalletConnectAvailable()) {
          throw new Error('WalletConnect is not available. Please install a compatible wallet.')
        }
      } else if (!isFreighterAvailable()) {
        throw new Error('Freighter wallet extension not found. Please install it.')
      }

      setLoading(true)
      try {
        let address: string
        if (walletType === 'walletconnect') {
          const wc = getWalletConnect()
          await wc.connect()
          address = await wc.getAccount()
        } else {
          const freighter = getFreighter()
          await freighter.requestAccess()
          address = await freighter.getPublicKey()
        }

        const next: WalletState = { address, connected: true, walletType }
        // Update in-memory state first so the navbar reacts immediately;
        // persistence is best-effort and must not delay the UI update.
        setState(next)
        try {
          sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next))
        } catch {
          // Storage unavailable (e.g. private mode) — keep the live session.
        }
        startPoll(walletType)
        return address
      } finally {
        setLoading(false)
      }
    },
    [startPoll]
  )

  // ── disconnect ─────────────────────────────────────────────────────────────
  const disconnect = useCallback(() => {
    const activeType = state.walletType
    // Best-effort provider-side disconnect so the wallet itself clears the session.
    try {
      if (activeType === 'walletconnect' && isWalletConnectAvailable()) {
        void getWalletConnect().disconnect?.()
      } else if (activeType === 'freighter' && isFreighterAvailable()) {
        void getFreighter().disconnect?.()
      }
    } catch {
      // Ignore provider errors — local state is cleared regardless.
    }
    expireSession()
  }, [state.walletType, expireSession])

  return { ...state, loading, connect, disconnect }
}
