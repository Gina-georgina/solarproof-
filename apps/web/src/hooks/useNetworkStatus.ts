'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type NetworkStatusListener = (isOffline: boolean) => void;

export interface NetworkStatusContextValue {
  /** True when the browser reports that it is offline. Defaults to false (online). */
  isOffline: boolean;
  /** True when the browser reports that it is online. */
  isOnline: boolean;
  /**
   * Subscribe to network status changes. Returns an unsubscribe function.
   * Listeners are invoked with the new `isOffline` value whenever it changes.
   */
  subscribe: (listener: NetworkStatusListener) => () => void;
}

function readIsOffline(): boolean {
  if (typeof navigator === 'undefined') {
    // SSR: default to online.
    return false;
  }
  if (typeof navigator.onLine !== 'boolean') {
    // navigator.onLine is undefined (or not a boolean): default to online.
    return false;
  }
  return !navigator.onLine;
}

const NetworkStatusContext = createContext<NetworkStatusContextValue | null>(null);

export interface NetworkStatusProviderProps {
  children: ReactNode;
  /** Optional initial value, mainly useful for tests. */
  initialIsOffline?: boolean;
}

export function NetworkStatusProvider({
  children,
  initialIsOffline,
}: NetworkStatusProviderProps) {
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof initialIsOffline === 'boolean' ? initialIsOffline : readIsOffline(),
  );

  const listenersRef = useRef<Set<NetworkStatusListener>>(new Set());
  const isOfflineRef = useRef<boolean>(isOffline);
  isOfflineRef.current = isOffline;

  const subscribe = useCallback((listener: NetworkStatusListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const update = (nextIsOffline: boolean) => {
      if (isOfflineRef.current === nextIsOffline) {
        return;
      }
      isOfflineRef.current = nextIsOffline;
      setIsOffline(nextIsOffline);
      listenersRef.current.forEach((listener) => {
        try {
          listener(nextIsOffline);
        } catch {
          // A failing listener must not break other listeners.
        }
      });
    };

    const handleOnline = () => update(false);
    const handleOffline = () => update(true);

    // Sync with the current navigator state on mount (in case it changed
    // between render and effect execution).
    update(readIsOffline());

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const value = useMemo<NetworkStatusContextValue>(
    () => ({
      isOffline,
      isOnline: !isOffline,
      subscribe,
    }),
    [isOffline, subscribe],
  );

  return (
    <NetworkStatusContext.Provider value={value}>
      {children}
    </NetworkStatusContext.Provider>
  );
}

/**
 * Returns the current network status. Must be used within a
 * `NetworkStatusProvider`; if no provider is present, falls back to a
 * standalone implementation that still tracks navigator.onLine.
 */
export function useNetworkStatus(): NetworkStatusContextValue {
  const context = useContext(NetworkStatusContext);
  if (context) {
    return context;
  }
  // Fallback for components rendered outside a provider.
  return useStandaloneNetworkStatus();
}

function useStandaloneNetworkStatus(): NetworkStatusContextValue {
  const [isOffline, setIsOffline] = useState<boolean>(() => readIsOffline());
  const listenersRef = useRef<Set<NetworkStatusListener>>(new Set());
  const isOfflineRef = useRef<boolean>(isOffline);
  isOfflineRef.current = isOffline;

  const subscribe = useCallback((listener: NetworkStatusListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const update = (nextIsOffline: boolean) => {
      if (isOfflineRef.current === nextIsOffline) {
        return;
      }
      isOfflineRef.current = nextIsOffline;
      setIsOffline(nextIsOffline);
      listenersRef.current.forEach((listener) => {
        try {
          listener(nextIsOffline);
        } catch {
          // Ignore listener errors.
        }
      });
    };

    const handleOnline = () => update(false);
    const handleOffline = () => update(true);

    update(readIsOffline());

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return useMemo<NetworkStatusContextValue>(
    () => ({
      isOffline,
      isOnline: !isOffline,
      subscribe,
    }),
    [isOffline, subscribe],
  );
}

export default useNetworkStatus;