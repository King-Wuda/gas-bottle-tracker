import { describe, it, expect } from 'vitest';
import type { ScanIndexResponse } from '@gct/shared';
import {
  batchCylinders,
  cannotPick,
  localDateAndTime,
  parseOccurredAt,
  planBypass,
} from '../src/bypass/plan';
import { buildLookup } from '../src/scan/session';
import { buildMutation } from '../src/scan/mutation';

/** One McCains batch at Durban: one bottle in stores, one on site, one never activated. */
const index: ScanIndexResponse = {
  batches: [
    {
      id: 'b01',
      projectId: 'p01',
      projectNumber: '12345-678-9-01',
      clientId: 'mc',
      clientName: 'McCains',
      siteId: 'durban',
      siteLocation: 'Durban',
      contents: '3 × Nitrogen',
      projectManagerId: 'pm',
      projectManagerName: 'PM',
    },
  ],
  cylinders: [
    ['NIT26-002', 'durban', true],
    ['NIT26-001', null, true],
    ['NIT26-003', null, false],
  ].map(([serialCode, currentSiteId, activated]) => ({
    serialCode: serialCode as string,
    batchId: 'b01',
    gasTypeId: 'n2',
    gasTypeName: 'Nitrogen',
    deliveryPoint: 'STORES' as const,
    status: currentSiteId ? ('DEPLOYED' as const) : ('IN_STORES' as const),
    currentSiteId: currentSiteId as string | null,
    activated: activated as boolean,
  })),
  sites: [
    { id: 'durban', clientId: 'mc', location: 'Durban' },
    { id: 'delmas', clientId: 'mc', location: 'Delmas' },
  ],
  generatedAt: '2026-12-09T00:00:00.000Z',
};
const lookup = buildLookup(index);
const durban = { siteId: 'durban', location: 'Durban' };

describe('bypass', () => {
  it('lists the batch’s bottles in serial order', () => {
    expect(batchCylinders(lookup, 'b01').map((c) => c.serialCode)).toEqual([
      'NIT26-001',
      'NIT26-002',
      'NIT26-003',
    ]);
  });

  it('greys out what the server would refuse, with the reason', () => {
    const [inStores, onSite, fresh] = batchCylinders(lookup, 'b01');
    expect(cannotPick(fresh!, 'TO_SITE', durban)).toBe('not activated yet');
    expect(cannotPick(onSite!, 'TO_SITE', durban)).toBe('already at Durban');
    expect(cannotPick(inStores!, 'TO_SITE', durban)).toBeNull();
    expect(cannotPick(inStores!, 'TO_STORES', null)).toBe('already in stores');
    expect(cannotPick(onSite!, 'TO_STORES', null)).toBeNull();
    // Back to the supplier from anywhere.
    expect(cannotPick(inStores!, 'RETURN', null)).toBeNull();
    expect(cannotPick(onSite!, 'RETURN', null)).toBeNull();
  });

  it('plans every picked bottle as an override, stamped when it happened', () => {
    const at = '2026-12-08T07:30:00.000Z';
    const plan = planBypass(lookup, ['NIT26-001'], 'TO_SITE', at, 'delmas');
    expect(plan.submissions).toHaveLength(1);
    const sub = plan.submissions[0]!;
    expect(sub.scans).toEqual([]);
    expect(sub.overrides).toEqual(['NIT26-001']);
    expect(sub.destination).toEqual({ type: 'SITE', siteId: 'delmas', siteLocation: 'Delmas' });

    // …and queues as an ordinary transfer, with `bypass` set and no signature or photo.
    const row = buildMutation('id-1', sub, {
      cages: {},
      empties: [],
      photo: null,
      photoOverride: false,
      signOff: {
        driverId: null,
        driverName: 'Sipho',
        driverEmail: 'sipho@example.com',
        driverPhone: '082 555 0199',
        signaturePng: null,
      },
      bypass: { occurredAt: at, reason: 'Truck left early' },
    });
    expect(row.kind).toBe('transfer');
    expect(row.path).toBe('/transfers');
    expect(row.body).toMatchObject({
      overrideSerials: ['NIT26-001'],
      scans: [],
      signaturePng: null,
      photo: null,
      bypass: { occurredAt: at, reason: 'Truck left early' },
    });
    expect(row.label).toContain('(bypass)');
  });

  it('reads the typed date and time in local time, and refuses the future', () => {
    const now = new Date(2026, 11, 9, 12, 0);
    const ok = parseOccurredAt('2026-12-09', '07:45', now);
    expect(ok.ok && ok.at.getTime()).toBe(new Date(2026, 11, 9, 7, 45).getTime());

    expect(parseOccurredAt('2026-12-09', '18:00', now)).toMatchObject({ ok: false });
    expect(parseOccurredAt('2026-02-31', '07:45', now)).toEqual({
      ok: false,
      reason: 'That date does not exist',
    });
    expect(parseOccurredAt('9 Dec', '07:45', now)).toMatchObject({ ok: false });
    expect(parseOccurredAt('2026-12-09', '25:00', now)).toMatchObject({ ok: false });

    // What the form starts on round-trips.
    const { date, time } = localDateAndTime(new Date(2026, 0, 5, 9, 3));
    expect([date, time]).toEqual(['2026-01-05', '09:03']);
  });
});
