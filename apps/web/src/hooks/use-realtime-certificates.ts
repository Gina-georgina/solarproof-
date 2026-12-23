import { useEffect, useRef, useState } from 'react';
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

export interface UseRealtimeCertificatesResult {
  latestEvent: CertificateChangeEvent | null;
  isConnected: boolean;
  error: Error | null;
}

/**
 * Subscribes to Supabase Realtime postgres_changes on the `certificates` table
 * for INSERT and UPDATE events scoped to a single cooperative.
 *
 * Channel name: `certificates:${cooperativeId}`
 * Filter: `cooperative_id=eq.${cooperativeId}`
 *
 * On each event, invalidates the `['certificates']` React Query cache so
 * subscribers refetch fresh data without polling.
 */
export function useRealtimeCertificates(
  cooperativeId: string | null | undefined,
): UseRealtimeCertificatesResult {
  const queryClient = useQueryClient();
  const [latestEvent, setLatestEvent] = useState<CertificateChangeEvent | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);

  useEffect(() => {
    if (!cooperativeId) {
      setIsConnected(false);
      setError(null);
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

  return { latestEvent, isConnected, error };
}

export default useRealtimeCertificates;