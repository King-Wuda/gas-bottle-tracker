import { describe, it, expect } from 'vitest';
import type { ScanIndexResponse } from '@gct/shared';
import {
  actionStates,
  activationRemaining,
  applyPlan,
  buildLookup,
  groupByBatch,
  otherSiteChoices,
  planSubmissions,
  suggestAction,
  type PickedBottle,
} from '../src/scan/session';

/**
 * Two clients. McCains has two batches (Durban and Delmas); Sasol has one, not yet
 * activated. That is enough to exercise the one-page Scan bottles screen's rules: a
 * mixed list splits per batch, "to site" goes to each batch's own site, and new
 * bottles are activated rather than moved.
 */
const batch = (
  id: string,
  clientId: string,
  clientName: string,
  siteId: string,
  siteLocation: string,
) => ({
  id,
  projectId: `p-${id}`,
  projectNumber: `12345-678-9-${id.slice(-2)}`,
  clientId,
  clientName,
  siteId,
  siteLocation,
  contents: '',
  projectManagerId: 'pm',
  projectManagerName: 'PM',
  createdAt: '2026-12-01T08:00:00.000Z',
});

const cyl = (
  serialCode: string,
  batchId: string,
  over: Partial<ScanIndexResponse['cylinders'][number]> = {},
): ScanIndexResponse['cylinders'][number] => ({
  serialCode,
  batchId,
  gasTypeId: 'n2',
  gasTypeName: 'Nitrogen',
  deliveryPoint: 'STORES',
  status: 'IN_STORES',
  currentSiteId: null,
  activated: true,
  ...over,
});

const index: ScanIndexResponse = {
  batches: [
    batch('b01', 'mc', 'McCains', 'durban', 'Durban'),
    batch('b02', 'mc', 'McCains', 'delmas', 'Delmas'),
    batch('b03', 'sa', 'Sasol', 'secunda', 'Secunda'),
  ],
  cylinders: [
    cyl('NIT26-001', 'b01'),
    cyl('NIT26-002', 'b01', { status: 'DEPLOYED', currentSiteId: 'durban' }),
    cyl('NIT26-003', 'b02'),
    cyl('NIT26-004', 'b03', { activated: false }),
    cyl('NIT26-005', 'b03', { activated: false }),
  ],
  sites: [
    { id: 'durban', clientId: 'mc', location: 'Durban' },
    { id: 'delmas', clientId: 'mc', location: 'Delmas' },
    { id: 'secunda', clientId: 'sa', location: 'Secunda' },
  ],
  generatedAt: '2026-11-30T00:00:00.000Z',
};

const lookup = buildLookup(index);
const scanned = (...serials: string[]): PickedBottle[] =>
  serials.map((serialCode) => ({
    serialCode,
    qrPayload: `GCT2|${serialCode}|sig`,
    scannedAt: 't',
  }));
const groupsOf = (...serials: string[]) => groupByBatch(scanned(...serials), lookup);
const enabled = (serials: string[]) =>
  actionStates(groupsOf(...serials), lookup)
    .filter((s) => s.enabled)
    .map((s) => s.action);

describe('scan session', () => {
  it('groups a mixed list by batch, in the order each batch was first scanned', () => {
    const groups = groupsOf('NIT26-003', 'NIT26-001', 'NIT26-002');
    expect(groups.map((g) => g.batch.id)).toEqual(['b02', 'b01']);
    expect(groups[1]!.bottles.map((b) => b.pick.serialCode)).toEqual(['NIT26-001', 'NIT26-002']);
  });

  it('never mixes activating with moving', () => {
    expect(enabled(['NIT26-001', 'NIT26-003'])).toEqual(['TO_SITE', 'TO_STORES', 'RETURN']);
    // Both of Sasol's new bottles scanned: activation only.
    expect(enabled(['NIT26-004', 'NIT26-005'])).toEqual(['ACTIVATE']);
    // A new bottle alongside an activated one: neither, until one is taken off.
    expect(enabled(['NIT26-001', 'NIT26-004'])).toEqual([]);
  });

  it('activates a batch only once every one of its new bottles is on the list', () => {
    const one = groupsOf('NIT26-004');
    expect(activationRemaining(one[0]!, lookup).map((c) => c.serialCode)).toEqual(['NIT26-005']);
    const states = actionStates(one, lookup);
    expect(states.find((s) => s.action === 'ACTIVATE')).toMatchObject({
      enabled: false,
      reason: '1 more to scan on 12345-678-9-03',
    });
  });

  it('lets a stores manager move typed bottles but not activate them', () => {
    const typedIn = (...serials: string[]) =>
      groupByBatch(
        serials.map((serialCode) => ({ serialCode, qrPayload: null, scannedAt: 't' })),
        lookup,
      );
    const storesManager = { mayActivateUnscanned: false };

    // Moving or returning typed bottles: allowed, exactly as for a project manager.
    expect(
      actionStates(typedIn('NIT26-001'), lookup, storesManager)
        .filter((st) => st.enabled)
        .map((st) => st.action),
    ).toEqual(['TO_SITE', 'TO_STORES', 'RETURN']);

    // Activating them: refused, and said up front.
    const activate = actionStates(typedIn('NIT26-004', 'NIT26-005'), lookup, storesManager).find(
      (st) => st.action === 'ACTIVATE',
    );
    expect(activate).toMatchObject({ enabled: false });
    expect(activate!.reason).toMatch(/Only a project manager/);

    // A project manager (the default) may.
    expect(
      actionStates(typedIn('NIT26-004', 'NIT26-005'), lookup).find((st) => st.action === 'ACTIVATE')
        ?.enabled,
    ).toBe(true);
  });

  it('suggests the obvious action', () => {
    expect(suggestAction(groupsOf('NIT26-004', 'NIT26-005'))).toBe('ACTIVATE');
    expect(suggestAction(groupsOf('NIT26-001', 'NIT26-003'))).toBe('TO_SITE');
    expect(suggestAction(groupsOf('NIT26-002'))).toBe('TO_STORES');
    expect(suggestAction(groupsOf('NIT26-001', 'NIT26-002'))).toBeNull();
  });

  it('sends each bottle to its own batch site, one submission per batch', () => {
    const plan = planSubmissions(groupsOf('NIT26-001', 'NIT26-003'), 'TO_SITE', lookup);
    expect(plan.submissions.map((s) => [s.batch.id, s.destination])).toEqual([
      ['b01', { type: 'SITE', siteId: 'durban', siteLocation: 'Durban' }],
      ['b02', { type: 'SITE', siteId: 'delmas', siteLocation: 'Delmas' }],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it('leaves out a bottle already where it would be sent, before anyone signs', () => {
    const plan = planSubmissions(groupsOf('NIT26-001', 'NIT26-002'), 'TO_SITE', lookup);
    expect(plan.submissions[0]!.cylinders.map((c) => c.serialCode)).toEqual(['NIT26-001']);
    expect(plan.skipped).toEqual([{ serialCode: 'NIT26-002', reason: 'already at Durban' }]);

    const back = planSubmissions(groupsOf('NIT26-001'), 'TO_STORES', lookup);
    expect(back.submissions).toEqual([]);
    expect(back.skipped).toEqual([{ serialCode: 'NIT26-001', reason: 'already in stores' }]);
  });

  it('offers a different site only when every bottle is one client’s', () => {
    expect(otherSiteChoices(groupsOf('NIT26-001', 'NIT26-003'), lookup)?.map((s) => s.id)).toEqual([
      'durban',
      'delmas',
    ]);
    expect(otherSiteChoices(groupsOf('NIT26-001', 'NIT26-004'), lookup)).toBeNull();

    const plan = planSubmissions(groupsOf('NIT26-001', 'NIT26-003'), 'TO_SITE', lookup, {
      otherSiteId: 'delmas',
    });
    // Both go to Delmas — Durban's batch included — and neither is there yet.
    expect(plan.submissions.map((s) => [s.batch.id, s.destination])).toEqual([
      ['b01', { type: 'SITE', siteId: 'delmas', siteLocation: 'Delmas' }],
      ['b02', { type: 'SITE', siteId: 'delmas', siteLocation: 'Delmas' }],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it('carries a manager’s unscanned bottle as an override, never as a scan', () => {
    const picks: PickedBottle[] = [
      ...scanned('NIT26-004'),
      { serialCode: 'NIT26-005', qrPayload: null, scannedAt: 't' },
    ];
    const plan = planSubmissions(groupByBatch(picks, lookup), 'ACTIVATE', lookup);
    expect(plan.submissions[0]!.scans.map((s) => s.serialCode)).toEqual(['NIT26-004']);
    expect(plan.submissions[0]!.overrides).toEqual(['NIT26-005']);
  });

  it('updates the mirror as the submissions will leave it', () => {
    const toSite = applyPlan(index, planSubmissions(groupsOf('NIT26-001'), 'TO_SITE', lookup));
    expect(toSite.cylinders.find((c) => c.serialCode === 'NIT26-001')).toMatchObject({
      status: 'DEPLOYED',
      currentSiteId: 'durban',
    });
    const returned = applyPlan(index, planSubmissions(groupsOf('NIT26-002'), 'RETURN', lookup));
    expect(returned.cylinders.some((c) => c.serialCode === 'NIT26-002')).toBe(false);
    const activated = applyPlan(
      index,
      planSubmissions(groupsOf('NIT26-004', 'NIT26-005'), 'ACTIVATE', lookup),
    );
    expect(activated.cylinders.filter((c) => c.batchId === 'b03').every((c) => c.activated)).toBe(
      true,
    );
  });
});
