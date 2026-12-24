import { toast } from 'sonner';

export interface QueuedMutation {
  id: string;
  type: string;
  payload: unknown;
  createdAt: number;
}

export type MutationExecutor = (mutation: QueuedMutation) => Promise<void>;

type QueueListener = (length: number) => void;

const STORAGE_KEY = 'offline-mutation-queue';
const MAX_QUEUE_LENGTH = 100;

const listeners = new Set<QueueListener>();
let executor: MutationExecutor | null = null;
let isFlushing = false;
let initialized = false;

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
}

function readQueue(): QueuedMutation[] {
  if (!isBrowser()) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is QueuedMutation =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as QueuedMutation).id === 'string' &&
        typeof (item as QueuedMutation).type === 'string' &&
        typeof (item as QueuedMutation).createdAt === 'number',
    );
  } catch {
    return [];
  }
}

function writeQueue(queue: QueuedMutation[]): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
  } catch {
    // Storage may be unavailable (private mode, quota exceeded); ignore.
  }
  notifyListeners(queue.length);
}

function notifyListeners(length: number): void {
  listeners.forEach((listener) => {
    try {
      listener(length);
    } catch {
      // Listener errors must not break queue operations.
    }
  });
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function setMutationExecutor(fn: MutationExecutor | null): void {
  executor = fn;
}

export function enqueueMutation(type: string, payload: unknown): QueuedMutation | null {
  const queue = readQueue();
  if (queue.length >= MAX_QUEUE_LENGTH) {
    toast.error('Offline queue is full. Please reconnect and try again.');
    return null;
  }
  const mutation: QueuedMutation = {
    id: generateId(),
    type,
    payload,
    createdAt: Date.now(),
  };
  queue.push(mutation);
  writeQueue(queue);
  return mutation;
}

export function getQueueLength(): number {
  return readQueue().length;
}

export function getQueue(): QueuedMutation[] {
  return readQueue();
}

export function clearQueue(): void {
  writeQueue([]);
}

export function subscribe(listener: QueueListener): () => void {
  listeners.add(listener);
  // Immediately notify with current state.
  try {
    listener(getQueueLength());
  } catch {
    // Ignore listener errors.
  }
  return () => {
    listeners.delete(listener);
  };
}

export async function flushQueue(customExecutor?: MutationExecutor): Promise<number> {
  if (isFlushing) return 0;
  const run = customExecutor ?? executor;
  if (!run) return 0;

  const queue = readQueue();
  if (queue.length === 0) return 0;

  isFlushing = true;
  let succeeded = 0;

  try {
    // Replay sequentially; remove items only after successful execution.
    for (const mutation of queue) {
      try {
        await run(mutation);
        succeeded += 1;
        const remaining = readQueue().filter((item) => item.id !== mutation.id);
        writeQueue(remaining);
      } catch {
        // Stop on first failure to preserve ordering; keep remaining items queued.
        break;
      }
    }
  } finally {
    isFlushing = false;
  }

  if (succeeded > 0) {
    toast.success(
      succeeded === 1
        ? '1 queued action synced.'
        : `${succeeded} queued actions synced.`,
    );
  }

  const remaining = getQueueLength();
  if (remaining > 0) {
    toast.error(
      remaining === 1
        ? '1 queued action failed to sync and will be retried.'
        : `${remaining} queued actions failed to sync and will be retried.`,
    );
  }

  return succeeded;
}

export function initOfflineQueue(): () => void {
  if (!isBrowser() || initialized) {
    return () => {};
  }
  initialized = true;

  const handleOnline = () => {
    void flushQueue();
  };

  window.addEventListener('online', handleOnline);

  // If we're already online at init and have pending items, attempt a flush.
  if (window.navigator.onLine && getQueueLength() > 0) {
    void flushQueue();
  }

  return () => {
    window.removeEventListener('online', handleOnline);
    initialized = false;
  };
}