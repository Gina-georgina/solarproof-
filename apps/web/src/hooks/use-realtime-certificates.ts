'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { RealtimeChannel, RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';

export interface CertificateRealtimeRow {
  id: string;
  cooperative_id: string;
  status?: string;
  certificate_number?: string | null;
  issued_at?: string | null;
  retired_at?: string | null;
  [key: string]: unknown;
}

export type CertificateChangeEvent = RealtimePostgresChangesPayload<CertificateRealtimeRow>;

export type CertificateEventType = 'issued' | 'verified' | 'failed' | 'retired';

export interface CertificateEvent {
  id: string;
  type: CertificateEventType;
  certificateId: string;
  certificateName?: string;
  status?: string;
  message?: string;
  timestamp: string;
  replayed?: boolean;
}

export interface UseRealtimeCertificatesOptions {
  /** WebSocket URL. Defaults to `/api/ws/certificates` resolved against the current origin. */
  url?: string;
  /** Whether the socket should be active. Defaults to true. */
  enabled?: boolean;
  /** Maximum number of events retained in memory. Defaults to 50. */
  maxEvents?: number;
  /** Reconnect delay in milliseconds. Defaults to 5000. */
  reconnectDelayMs?: number;
  /** Called for every event received (including replayed events). */
  onEvent?: (event: CertificateEvent) => void;
}

export interface UseRealtimeCertificatesResult {
  latestEvent: CertificateEvent | CertificateChangeEvent | null;
  isConnected: boolean;
  error: Error | null;
  events: CertificateEvent[];
  clearEvents: () => void;
  reconnect: () => void;
}

const DEFAULT_MAX_EVENTS = 50;
const DEFAULT_RECONNECT_DELAY_MS = 5000;

function resolveDefaultUrl(): string {
  if (typeof window === 'undefined') {
    return '/api/ws/certificates';
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/ws/certificates`;
}

function isCertificateEvent(value: unknown): value is CertificateEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.type === 'string' &&
    ['issued', 'verified', 'failed', 'retired'].includes(candidate.type) &&
    typeof candidate.certificateId === 'string'
  );
}

function normalizeEvent(raw: Record<string, unknown>, replayed: boolean): CertificateEvent {
  return {
    id:
      typeof raw.id === 'string'
        ? raw.id
        : `${String(raw.certificateId)}-${String(raw.type)}-${String(raw.timestamp ?? Date.now())}`,
    type: raw.type as CertificateEventType,
    certificateId: String(raw.certificateId),
    certificateName:
      typeof raw.certificateName === 'string' ? raw.certificateName : undefined,
    status: typeof raw.status === 'string' ? raw.status : undefined,
    message: typeof raw.message === 'string' ? raw.message : undefined,
    timestamp:
      typeof raw.timestamp === 'string' ? raw.timestamp : new Date().toISOString(),
    replayed: replayed || raw.replayed === true,
  };
}

/**
 * Subscribes to certificate status changes.
 *
 * - When a `cooperativeId` is provided, subscribes to Supabase Realtime
 *   postgres_changes on the `certificates` table (INSERT and UPDATE) scoped to
 *   that cooperative, invalidating the `['certificates']` React Query cache.
 * - When no `cooperativeId` is provided, connects to the `/api/ws/certificates`
 *   WebSocket route, which pushes issued/verified/failed/retired events and
 *   replays the last 10 events on reconnect.
 */
export function useRealtimeCertificates(
  cooperativeIdOrOptions?: string | null | UseRealtimeCertificatesOptions,
): UseRealtimeCertificatesResult {
  const options: UseRealtimeCertificatesOptions =
    typeof cooperativeIdOrOptions === 'object' && cooperativeIdOrOptions !== null
      ? cooperativeIdOrOptions
      : {};
  const cooperativeId =
    typeof cooperativeIdOrOptions === 'string' ? cooperativeIdOrOptions : null;

  const {
    url,
    enabled = true,
    maxEvents = DEFAULT_MAX_EVENTS,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    onEvent,
  } = options;

  const queryClient = useQueryClient();

  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [events, setEvents] = useState<CertificateEvent[]>([]);
  const [latestEvent, setLatestEvent] = useState<
    CertificateEvent | CertificateChangeEvent | null
  >(null);

  const channelRef = useRef<RealtimeChannel | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const onEventRef = useRef(onEvent);
  const maxEventsRef = useRef(maxEvents);

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    maxEventsRef.current = maxEvents;
  }, [maxEvents]);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const invalidateCaches = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['certificates'] });
    void queryClient.invalidateQueries({ queryKey: ['notifications'] });
  }, [queryClient]);

  const handleEvent = useCallback(
    (event: CertificateEvent) => {
      setEvents((prev) => {
        if (prev.some((existing) => existing.id === event.id)) {
          return prev;
        }
        const next = [...prev, event];
        return next.length > maxEventsRef.current
          ? next.slice(next.length - maxEventsRef.current)
          : next;
      });
      setLatestEvent(event);
      invalidateCaches();
      onEventRef.current?.(event);
    },
    [invalidateCaches],
  );

  const connectRef = useRef<() => void>(() => {});

  const connect = useCallback(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    clearReconnectTimer();

    const existing = socketRef.current;
    if (
      existing &&
      (existing.readyState === WebSocket.OPEN ||
        existing.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const targetUrl = url ?? resolveDefaultUrl();

    let socket: WebSocket;
    try {
      socket = new WebSocket(targetUrl);
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to open WebSocket'));
      reconnectTimerRef.current = setTimeout(() => {
        connectRef.current();
      }, reconnectDelayMs);
      return;
    }

    socketRef.current = socket;

    socket.onopen = () => {
      if (!mountedRef.current) {
        return;
      }
      setIsConnected(true);
      setError(null);
    };

    socket.onmessage = (messageEvent) => {
      if (!mountedRef.current) {
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(String(messageEvent.data));
      } catch {
        return;
      }

      if (typeof payload !== 'object' || payload === null) {
        return;
      }

      const record = payload as Record<string, unknown>;

      // Replay batch sent on reconnect: { type: 'replay', events: [...] }
      if (record.type === 'replay' && Array.isArray(record.events)) {
        for (const item of record.events) {
          if (typeof item === 'object' && item !== null && isCertificateEvent(item)) {
            handleEvent(normalizeEvent(item as Record<string, unknown>, true));
          }
        }
        return;
      }

      // Single event message: { type: 'issued' | 'verified' | 'failed' | 'retired', ... }
      if (isCertificateEvent(record)) {
        handleEvent(normalizeEvent(record, record.replayed === true));
        return;
      }

      // Wrapped event message: { event: {...} }
      if (
        typeof record.event === 'object' &&
        record.event !== null &&
        isCertificateEvent(record.event)
      ) {
        handleEvent(
          normalizeEvent(record.event as Record<string, unknown>, record.replayed === true),
        );
      }
    };

    socket.onerror = () => {
      if (!mountedRef.current) {
        return;
      }
      setError(new Error('Certificate WebSocket connection error'));
    };

    socket.onclose = () => {
      if (!mountedRef.current) {
        return;
      }
      setIsConnected(false);
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
      if (enabled) {
        clearReconnectTimer();
        reconnectTimerRef.current = setTimeout(() => {
          connectRef.current();
        }, reconnectDelayMs);
      }
    };
  }, [enabled, url, reconnectDelayMs, clearReconnectTimer, handleEvent]);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // Supabase Realtime subscription (scoped to a cooperative)
  useEffect(() => {
    if (!cooperativeId) {
      return;
    }

    const supabase = createClient();
    const channelName = `certificates:${cooperativeId}`;

    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'certificates',
          filter: `cooperative_id=eq.${cooperativeId}`,
        },
        (payload) => {
          setLatestEvent(payload as CertificateChangeEvent);
          void queryClient.invalidateQueries({ queryKey: ['certificates'] });
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'certificates',
          filter: `cooperative_id=eq.${cooperativeId}`,
        },
        (payload) => {
          setLatestEvent(payload as CertificateChangeEvent);
          void queryClient.invalidateQueries({ queryKey: ['certificates'] });
        },
      )
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') {
          setIsConnected(true);
          setError(null);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setIsConnected(false);
          setError(err instanceof Error ? err : new Error(`Realtime channel ${status}`));
        } else if (status === 'CLOSED') {
          setIsConnected(false);
        }
      });

    channelRef.current = channel;

    return () => {
      channelRef.current = null;
      setIsConnected(false);
      void supabase.removeChannel(channel);
    };
  }, [cooperativeId, queryClient]);

  // WebSocket subscription (when no cooperative scope is given)
  useEffect(() => {
    if (cooperativeId) {
      return;
    }

    mountedRef.current = true;

    if (enabled) {
      connect();
    }

    return () => {
      mountedRef.current = false;
      clearReconnectTimer();
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        if (
          socket.readyState === WebSocket.OPEN ||
          socket.readyState === WebSocket.CONNECTING
        ) {
          socket.close();
        }
      }
      setIsConnected(false);
    };
  }, [cooperativeId, enabled, connect, clearReconnectTimer]);

  const clearEvents = useCallback(() => {
    setEvents([]);
  }, []);

  const reconnect = useCallback(() => {
    clearReconnectTimer();
    const socket = socketRef.current;
    if (socket) {
      socket.onclose = null;
      socketRef.current = null;
      if (
        socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING
      ) {
        socket.close();
      }
    }
    setIsConnected(false);
    connectRef.current();
  }, [clearReconnectTimer]);

  return {
    latestEvent,
    isConnected,
    error,
    events,
    clearEvents,
    reconnect,
  };
}

export default useRealtimeCertificates;