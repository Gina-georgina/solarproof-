import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export type CertificateEventType = 'issued' | 'verified' | 'failed' | 'retired';

export interface CertificateStatusEvent {
  id: string;
  event_type: CertificateEventType;
  certificate_id: string;
  message: string;
  created_at: string;
}

const MAX_REPLAY_EVENTS = 10;
const VALID_EVENT_TYPES: ReadonlySet<string> = new Set<CertificateEventType>([
  'issued',
  'verified',
  'failed',
  'retired',
]);

interface CertificateEventBus {
  clients: Set<WebSocket>;
  replayBuffer: CertificateStatusEvent[];
  broadcast: (event: CertificateStatusEvent) => void;
  subscribe: (client: WebSocket) => void;
  unsubscribe: (client: WebSocket) => void;
}

declare global {
  // eslint-disable-next-line no-var
  var __certificateEventBus: CertificateEventBus | undefined;
}

function createEventBus(): CertificateEventBus {
  const clients = new Set<WebSocket>();
  const replayBuffer: CertificateStatusEvent[] = [];

  const broadcast = (event: CertificateStatusEvent) => {
    replayBuffer.push(event);
    if (replayBuffer.length > MAX_REPLAY_EVENTS) {
      replayBuffer.splice(0, replayBuffer.length - MAX_REPLAY_EVENTS);
    }

    const payload = JSON.stringify({ type: 'certificate_status', data: event });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch {
          clients.delete(client);
        }
      } else {
        clients.delete(client);
      }
    }
  };

  const subscribe = (client: WebSocket) => {
    clients.add(client);

    // Replay the last N events to clients that may have missed them while disconnected.
    for (const event of replayBuffer) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(JSON.stringify({ type: 'certificate_status', data: event }));
        } catch {
          clients.delete(client);
          return;
        }
      }
    }
  };

  const unsubscribe = (client: WebSocket) => {
    clients.delete(client);
  };

  return { clients, replayBuffer, broadcast, subscribe, unsubscribe };
}

function getEventBus(): CertificateEventBus {
  if (!globalThis.__certificateEventBus) {
    globalThis.__certificateEventBus = createEventBus();
  }
  return globalThis.__certificateEventBus;
}

/**
 * Publish a certificate status change event to all subscribed WebSocket clients.
 * Exposed for server-side callers (e.g. certificate issuance/verification/retirement handlers).
 */
export function publishCertificateStatusEvent(
  event: Omit<CertificateStatusEvent, 'id' | 'created_at'> & {
    id?: string;
    created_at?: string;
  },
): CertificateStatusEvent {
  if (!VALID_EVENT_TYPES.has(event.event_type)) {
    throw new Error(`Invalid certificate event type: ${event.event_type}`);
  }

  const fullEvent: CertificateStatusEvent = {
    id: event.id ?? crypto.randomUUID(),
    event_type: event.event_type,
    certificate_id: event.certificate_id,
    message: event.message,
    created_at: event.created_at ?? new Date().toISOString(),
  };

  getEventBus().broadcast(fullEvent);
  return fullEvent;
}

export function getReplayBuffer(): CertificateStatusEvent[] {
  return [...getEventBus().replayBuffer];
}

export async function GET(request: NextRequest) {
  const upgradeHeader = request.headers.get('upgrade');

  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return NextResponse.json(
      {
        error: 'Upgrade Required',
        message:
          'This endpoint only accepts WebSocket upgrade requests. Connect with a WebSocket client to /api/ws/certificates.',
      },
      { status: 426 },
    );
  }

  // Next.js route handlers cannot complete a WebSocket handshake directly.
  // A WebSocket server must be configured at the edge/proxy layer to handle the upgrade.
  const wsServer = (globalThis as { __wsServerConfigured?: boolean }).__wsServerConfigured;
  if (!wsServer) {
    return NextResponse.json(
      {
        error: 'Not Implemented',
        message:
          'WebSocket server is not configured for this deployment. Configure a WebSocket-capable server or proxy to handle upgrades on /api/ws/certificates.',
      },
      { status: 501 },
    );
  }

  return NextResponse.json(
    {
      error: 'Not Implemented',
      message:
        'WebSocket upgrade handling for /api/ws/certificates must be performed by the configured WebSocket server.',
    },
    { status: 501 },
  );
}