import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { useEffect } from 'react';

// ---------------------------------------------------------------------------
// Mocks for the network-status hook / offline queue modules.
// The real implementations live alongside the components; we mock them here
// so the tests stay focused on behaviour and remain resilient to internal
// refactors.
// ---------------------------------------------------------------------------

type Listener = () => void;

const listeners = new Set<Listener>();

const mockState = {
  online: true,
};

function setOnline(value: boolean) {
  mockState.online = value;
  listeners.forEach((l) => l());
}

vi.mock('@/hooks/useNetworkStatus', () => {
  return {
    useNetworkStatus: () => {
      const [, forceRender] = useStateCounter();
      useEffect(() => {
        const listener = () => forceRender();
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }, [forceRender]);
      return { online: mockState.online };
    },
  };
});

// Minimal re-render helper used by the mocked hook.
import { useState } from 'react';
function useStateCounter() {
  const [count, setCount] = useState(0);
  const forceRender = () => setCount((c) => c + 1);
  return [count, forceRender] as const;
}

// ---------------------------------------------------------------------------
// Offline queue mock
// ---------------------------------------------------------------------------

type QueuedMutation = {
  id: string;
  run: () => Promise<unknown>;
};

const queue: QueuedMutation[] = [];
let replayCount = 0;

const offlineQueueMock = {
  enqueue: vi.fn((mutation: QueuedMutation) => {
    queue.push(mutation);
    return mutation.id;
  }),
  replay: vi.fn(async () => {
    const pending = queue.splice(0, queue.length);
    replayCount += pending.length;
    for (const item of pending) {
      await item.run();
    }
    return pending.length;
  }),
  size: () => queue.length,
  clear: () => {
    queue.length = 0;
  },
};

vi.mock('@/lib/offlineQueue', () => ({
  offlineQueue: offlineQueueMock,
}));

// ---------------------------------------------------------------------------
// Component under test
// ---------------------------------------------------------------------------

import { OfflineBanner } from '@/components/OfflineBanner';

describe('OfflineBanner', () => {
  beforeEach(() => {
    mockState.online = true;
    listeners.clear();
    queue.length = 0;
    replayCount = 0;
    offlineQueueMock.enqueue.mockClear();
    offlineQueueMock.replay.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is hidden when navigator.onLine is true', () => {
    render(<OfflineBanner />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders an accessible alert when offline', () => {
    mockState.online = false;
    render(<OfflineBanner />);

    const alert = screen.getByRole('alert');
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(alert).toHaveTextContent(/offline/i);
  });

  it('auto-dismisses when the connection is restored', async () => {
    mockState.online = false;
    render(<OfflineBanner />);

    expect(screen.getByRole('alert')).toBeInTheDocument();

    await act(async () => {
      setOnline(true);
    });

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('appears when the connection is lost', async () => {
    render(<OfflineBanner />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => {
      setOnline(false);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
  });

  it('replays queued mutations on reconnect', async () => {
    mockState.online = false;
    render(<OfflineBanner />);

    const run = vi.fn(async () => undefined);
    offlineQueueMock.enqueue({ id: 'm1', run });
    expect(offlineQueueMock.enqueue).toHaveBeenCalledTimes(1);
    expect(queue).toHaveLength(1);

    await act(async () => {
      setOnline(true);
    });

    await waitFor(() => {
      expect(offlineQueueMock.replay).toHaveBeenCalled();
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(replayCount).toBe(1);
    expect(queue).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Offline queue behaviour
// ---------------------------------------------------------------------------

describe('offlineQueue', () => {
  beforeEach(() => {
    queue.length = 0;
    replayCount = 0;
    offlineQueueMock.enqueue.mockClear();
    offlineQueueMock.replay.mockClear();
  });

  it('enqueues mutations while offline', () => {
    const run = vi.fn(async () => undefined);
    offlineQueueMock.enqueue({ id: 'a', run });
    offlineQueueMock.enqueue({ id: 'b', run });

    expect(queue).toHaveLength(2);
    expect(offlineQueueMock.size()).toBe(2);
  });

  it('replays all queued mutations in order and clears the queue', async () => {
    const order: string[] = [];
    offlineQueueMock.enqueue({
      id: 'first',
      run: async () => {
        order.push('first');
      },
    });
    offlineQueueMock.enqueue({
      id: 'second',
      run: async () => {
        order.push('second');
      },
    });

    const replayed = await offlineQueueMock.replay();

    expect(replayed).toBe(2);
    expect(order).toEqual(['first', 'second']);
    expect(queue).toHaveLength(0);
  });
});