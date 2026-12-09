import { describe, it, expect, beforeEach } from 'vitest';
import { createMemoryStore } from '../src/db/memoryStore';
import type { Store } from '../src/db/store';

let store: Store;

const enqueue = (id: string, label = 'x') =>
  store.enqueue({ id, kind: 'transfer', path: '/transfers', payload: '{}', label });

beforeEach(() => {
  store = createMemoryStore();
});

describe('outbox', () => {
  it('re-enqueuing the same id does not create a second row or reset its attempts', async () => {
    // This is the offline contract: the id IS the clientRequestId, so a screen that
    // submits twice must not produce two queued transfers.
    await enqueue('req-1', 'first');
    await store.deferOutbox('req-1', 0, 'network down');

    const second = await enqueue('req-1', 'second');

    expect(second.label).toBe('first');
    expect(second.attempts).toBe(1);
    expect(await store.openOutbox()).toHaveLength(1);
  });

  it('hides a row until its backoff has elapsed, then offers it again', async () => {
    await enqueue('req-1');
    const now = Date.now();
    await store.deferOutbox('req-1', now + 10_000, 'timeout');

    expect(await store.dueOutbox(now)).toHaveLength(0);
    expect(await store.dueOutbox(now + 10_001)).toHaveLength(1);
  });

  it('returns due rows oldest-first so work replays in the order it happened', async () => {
    await enqueue('older');
    await new Promise((r) => setTimeout(r, 2));
    await enqueue('newer');

    const due = await store.dueOutbox(Date.now());
    expect(due.map((r) => r.id)).toEqual(['older', 'newer']);
  });

  it('a settled row leaves the queue; a rejected one stays visible for a human', async () => {
    await enqueue('sent');
    await enqueue('refused');
    await store.settleOutbox('sent', 'done', '{"ok":true}');
    await store.settleOutbox('refused', 'rejected', '{"code":"NO_VALID_SCANS"}');

    expect(await store.dueOutbox(Date.now())).toHaveLength(0);
    expect((await store.openOutbox()).map((r) => r.id)).toEqual(['refused']);

    await store.clearSettled();
    expect((await store.openOutbox()).map((r) => r.id)).toEqual(['refused']);
  });
});

describe('scan index mirror', () => {
  const index = (serials: string[]) => ({
    batches: [
      {
        id: 'b1',
        projectId: 'p1',
        projectNumber: '12345-678-9-01',
        clientId: 'c1',
        clientName: 'McCains',
        siteId: 's1',
        siteLocation: 'Durban',
        contents: '2 × Nitrogen',
        projectManagerId: 'pm1',
        projectManagerName: 'T. Mashaba',
        createdAt: '2026-11-30T08:00:00.000Z',
      },
    ],
    cylinders: serials.map((serialCode) => ({
      serialCode,
      batchId: 'b1',
      gasTypeId: 'n2',
      gasTypeName: 'Nitrogen',
      deliveryPoint: 'STORES' as const,
      status: 'IN_STORES' as const,
      currentSiteId: null,
      activated: true,
    })),
    sites: [{ id: 's1', clientId: 'c1', location: 'Durban' }],
    generatedAt: '2026-11-30T00:00:00.000Z',
  });

  it('is empty until the first fetch', async () => {
    expect(await store.getScanIndex()).toBeNull();
  });

  it('replaces the whole list rather than merging it', async () => {
    await store.cacheScanIndex(index(['NIT26-001', 'NIT26-002']));
    await store.cacheScanIndex(index(['NIT26-003']));
    const cached = await store.getScanIndex();
    // A bottle dropped from the server's list is gone; a stale row would let the
    // scanner accept a serial that has been returned to the supplier.
    expect(cached?.cylinders.map((c) => c.serialCode)).toEqual(['NIT26-003']);
  });

  it('hands out a copy, so a caller cannot change the mirror in place', async () => {
    await store.cacheScanIndex(index(['NIT26-001']));
    const first = await store.getScanIndex();
    first!.cylinders.length = 0;
    expect((await store.getScanIndex())?.cylinders).toHaveLength(1);
  });
});
