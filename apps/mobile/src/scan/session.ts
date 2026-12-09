import type { ScanIndexBatch, ScanIndexCylinder, ScanIndexSite } from '@gct/shared';
import type { ScanIndex } from '../db/store';

/**
 * The rules behind the one-page Scan bottles screen, kept free of React so they can be
 * tested on their own.
 *
 * A driver scans whatever bottles are in front of them — from any batch, any project,
 * any client — and chooses ONE action for all of them. The server still records a
 * transfer, a return or an activation per BATCH (that is who the paperwork goes to),
 * so this module's job is to say which actions make sense for what was scanned, and
 * then to split the one choice into one submission per batch.
 */

export type ScanAction = 'TO_SITE' | 'TO_STORES' | 'RETURN' | 'ACTIVATE';

export const ACTION_LABELS: Record<ScanAction, string> = {
  TO_SITE: 'Transfer to site',
  TO_STORES: 'Transfer to stores',
  RETURN: 'Return to supplier',
  ACTIVATE: 'Activate',
};

/** One bottle on the list. `qrPayload` null = a manager added it unscanned (typed serial). */
export interface PickedBottle {
  serialCode: string;
  qrPayload: string | null;
  scannedAt: string;
}

export interface Lookup {
  batches: Map<string, ScanIndexBatch>;
  cylinders: Map<string, ScanIndexCylinder>;
  sites: ScanIndexSite[];
}

export function buildLookup(index: ScanIndex | null): Lookup {
  return {
    batches: new Map((index?.batches ?? []).map((b) => [b.id, b])),
    cylinders: new Map((index?.cylinders ?? []).map((c) => [c.serialCode, c])),
    sites: index?.sites ?? [],
  };
}

export interface PickedCylinder {
  pick: PickedBottle;
  cylinder: ScanIndexCylinder;
}

export interface BatchGroup {
  batch: ScanIndexBatch;
  bottles: PickedCylinder[];
}

/** The scanned bottles, one group per batch, in the order each batch was first seen. */
export function groupByBatch(picks: readonly PickedBottle[], lookup: Lookup): BatchGroup[] {
  const groups = new Map<string, BatchGroup>();
  for (const pick of picks) {
    const cylinder = lookup.cylinders.get(pick.serialCode);
    if (!cylinder) continue;
    const batch = lookup.batches.get(cylinder.batchId);
    if (!batch) continue;
    let g = groups.get(batch.id);
    if (!g) {
      g = { batch, bottles: [] };
      groups.set(batch.id, g);
    }
    g.bottles.push({ pick, cylinder });
  }
  return [...groups.values()];
}

/** "In stores", or the site's name. */
export function whereIs(cylinder: ScanIndexCylinder, lookup: Lookup): string {
  if (!cylinder.currentSiteId) return 'In stores';
  const site = lookup.sites.find((s) => s.id === cylinder.currentSiteId);
  return site ? `At ${site.location}` : 'On site';
}

/** Bottles of a batch whose labels were never scanned in, and that are not on the list. */
export function activationRemaining(group: BatchGroup, lookup: Lookup): ScanIndexCylinder[] {
  const picked = new Set(group.bottles.map((b) => b.pick.serialCode));
  return [...lookup.cylinders.values()].filter(
    (c) => c.batchId === group.batch.id && !c.activated && !picked.has(c.serialCode),
  );
}

export interface ActionState {
  action: ScanAction;
  enabled: boolean;
  /** Why not, when it is not. */
  reason?: string;
}

/**
 * Which actions the scanned bottles allow.
 *
 * Activation and moving are never mixed: a bottle whose label has never been scanned
 * in can only be activated (the server refuses to move it), and one already activated
 * cannot be activated again. A batch with ANY bottle still to activate cannot move at
 * all — the server answers BATCH_NOT_INITIALIZED — so that is said here, up front,
 * rather than after the driver has signed.
 */
export function actionStates(
  groups: readonly BatchGroup[],
  lookup: Lookup,
  opts: {
    /** Whether this person may activate a bottle they typed in instead of scanning.
     *  A stores manager may type serials for a transfer or a return, but an activation
     *  on their word alone is the project manager's (`canOverrideEvidence`). */
    mayActivateUnscanned?: boolean;
  } = {},
): ActionState[] {
  const bottles = groups.flatMap((g) => g.bottles);
  if (bottles.length === 0) {
    return (['TO_SITE', 'TO_STORES', 'RETURN', 'ACTIVATE'] as const).map((action) => ({
      action,
      enabled: false,
      reason: 'Scan a bottle first',
    }));
  }
  const unactivated = bottles.filter((b) => !b.cylinder.activated).length;
  const allNew = unactivated === bottles.length;
  const someNew = unactivated > 0;

  const blocked = groups.find((g) =>
    [...lookup.cylinders.values()].some((c) => c.batchId === g.batch.id && !c.activated),
  );
  const moveReason = someNew
    ? `${unactivated} of these bottles ${unactivated === 1 ? 'is' : 'are'} not activated yet`
    : blocked
      ? `Batch ${blocked.batch.projectNumber} still has bottles to activate`
      : undefined;

  const activateBlocked = groups.find((g) => activationRemaining(g, lookup).length > 0);
  const typed = bottles.filter((b) => !b.pick.qrPayload).length;
  const activateReason = !allNew
    ? 'Only bottles that are not activated yet can be activated'
    : typed > 0 && opts.mayActivateUnscanned === false
      ? `Only a project manager can activate a bottle that was not scanned (${typed} on the list)`
      : activateBlocked
        ? `${activationRemaining(activateBlocked, lookup).length} more to scan on ${activateBlocked.batch.projectNumber}`
        : undefined;

  return [
    { action: 'TO_SITE', enabled: !moveReason, reason: moveReason },
    { action: 'TO_STORES', enabled: !moveReason, reason: moveReason },
    { action: 'RETURN', enabled: !moveReason, reason: moveReason },
    { action: 'ACTIVATE', enabled: !activateReason, reason: activateReason },
  ];
}

/**
 * A sensible first choice, so the common case is one tap fewer: new bottles are
 * activated, bottles all in stores are going out to site, bottles all on site are
 * coming back. Anything mixed is left for the person to choose.
 */
export function suggestAction(groups: readonly BatchGroup[]): ScanAction | null {
  const bottles = groups.flatMap((g) => g.bottles);
  if (bottles.length === 0) return null;
  if (bottles.every((b) => !b.cylinder.activated)) return 'ACTIVATE';
  if (bottles.some((b) => !b.cylinder.activated)) return null;
  if (bottles.every((b) => b.cylinder.currentSiteId === null)) return 'TO_SITE';
  if (bottles.every((b) => b.cylinder.currentSiteId !== null)) return 'TO_STORES';
  return null;
}

/**
 * The sites "Send to a different site" may offer: only when every bottle belongs to
 * ONE client, because the server refuses a destination that is not the batch's
 * client's (a McCains bottle cannot be sent to a Sasol site). Null otherwise.
 */
export function otherSiteChoices(
  groups: readonly BatchGroup[],
  lookup: Lookup,
): ScanIndexSite[] | null {
  const clients = new Set(groups.map((g) => g.batch.clientId));
  if (clients.size !== 1) return null;
  const [clientId] = [...clients];
  const sites = lookup.sites.filter((s) => s.clientId === clientId);
  return sites.length > 1 ? sites : null;
}

export interface Skipped {
  serialCode: string;
  reason: string;
}

export type PlannedDestination =
  { type: 'SITE'; siteId: string; siteLocation: string } | { type: 'STORES' };

/** One submission: one batch, one action, the bottles that will actually move. */
export interface PlannedSubmission {
  batch: ScanIndexBatch;
  action: ScanAction;
  destination: PlannedDestination | null;
  /** Camera-verified scans. */
  scans: { serialCode: string; qrPayload: string; scannedAt: string }[];
  /** Added unscanned by a project manager. */
  overrides: string[];
  /** Every serial in this submission, scanned or not — with its gas, for cages. */
  cylinders: ScanIndexCylinder[];
}

export interface Plan {
  submissions: PlannedSubmission[];
  /** Bottles left out because they are already where they would be sent. */
  skipped: Skipped[];
}

/**
 * Split one choice into one submission per batch.
 *
 * "To site" sends each bottle to its OWN batch's site unless a different site was
 * chosen. A bottle already at the destination is left out here rather than sent: the
 * server would reject it per serial (ALREADY_AT_DESTINATION), and a batch whose
 * bottles were ALL already there would be refused outright — after the driver had
 * signed. Saying so before the signature is the whole point.
 */
export function planSubmissions(
  groups: readonly BatchGroup[],
  action: ScanAction,
  lookup: Lookup,
  opts: { otherSiteId?: string | null } = {},
): Plan {
  const submissions: PlannedSubmission[] = [];
  const skipped: Skipped[] = [];

  for (const g of groups) {
    let destination: PlannedDestination | null = null;
    if (action === 'TO_SITE') {
      const siteId = opts.otherSiteId ?? g.batch.siteId;
      const site = lookup.sites.find((s) => s.id === siteId);
      destination = {
        type: 'SITE',
        siteId,
        siteLocation: site?.location ?? (siteId === g.batch.siteId ? g.batch.siteLocation : 'site'),
      };
    } else if (action === 'TO_STORES') {
      destination = { type: 'STORES' };
    }

    const moving: PickedCylinder[] = [];
    for (const b of g.bottles) {
      if (destination?.type === 'SITE' && b.cylinder.currentSiteId === destination.siteId) {
        skipped.push({
          serialCode: b.pick.serialCode,
          reason: `already at ${destination.siteLocation}`,
        });
      } else if (destination?.type === 'STORES' && b.cylinder.currentSiteId === null) {
        skipped.push({ serialCode: b.pick.serialCode, reason: 'already in stores' });
      } else {
        moving.push(b);
      }
    }
    if (moving.length === 0) continue;

    submissions.push({
      batch: g.batch,
      action,
      destination,
      scans: moving.flatMap((b) =>
        b.pick.qrPayload
          ? [
              {
                serialCode: b.pick.serialCode,
                qrPayload: b.pick.qrPayload,
                scannedAt: b.pick.scannedAt,
              },
            ]
          : [],
      ),
      overrides: moving.filter((b) => !b.pick.qrPayload).map((b) => b.pick.serialCode),
      cylinders: moving.map((b) => b.cylinder),
    });
  }

  return { submissions, skipped };
}

/**
 * The mirror as it will be once these submissions land.
 *
 * Applied the moment they are queued, not when the server answers: with no signal the
 * answer may be hours away, and a mirror that still put the bottles in stores would
 * have the next scan of them skipped as "already in stores" when they are on site.
 * The server's own index replaces this guess the next time the screen has signal.
 */
export function applyPlan(index: ScanIndex, plan: Plan): ScanIndex {
  const bySerial = new Map<string, PlannedSubmission>();
  for (const s of plan.submissions) for (const c of s.cylinders) bySerial.set(c.serialCode, s);

  const cylinders: ScanIndexCylinder[] = [];
  for (const c of index.cylinders) {
    const s = bySerial.get(c.serialCode);
    if (!s) {
      cylinders.push(c);
      continue;
    }
    switch (s.action) {
      case 'RETURN':
        // Terminal: it leaves the system, and so the mirror.
        break;
      case 'ACTIVATE':
        cylinders.push({ ...c, activated: true });
        break;
      case 'TO_STORES':
        cylinders.push({ ...c, status: 'IN_STORES', currentSiteId: null });
        break;
      case 'TO_SITE':
        cylinders.push({
          ...c,
          status: 'DEPLOYED',
          currentSiteId: s.destination?.type === 'SITE' ? s.destination.siteId : c.currentSiteId,
        });
        break;
    }
  }
  return { ...index, cylinders };
}
