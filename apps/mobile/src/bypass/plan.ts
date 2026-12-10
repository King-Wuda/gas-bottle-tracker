import type { ScanIndexBatch, ScanIndexCylinder } from '@gct/shared';
import { isoDay, longDay, parseIsoDay } from '../ui/calendar';
import {
  groupByBatch,
  planSubmissions,
  type Lookup,
  type Plan,
  type ScanAction,
} from '../scan/session';

/**
 * The rules behind the Bypass screen, kept free of React so they can be tested.
 *
 * A bypass records, after the fact, a transfer or a return that happened without
 * scanning. The person picks the batch and ticks its bottles instead of scanning
 * them — their labels may not be readable again until they are back in stores — and
 * says which day it happened and why. Everything after that is Scan bottles' own planning
 * (`planSubmissions`), so a bypass and a live scan cannot disagree about what a
 * choice means.
 */

/** A bypass is a movement; there is nothing to activate after the fact. */
export type BypassAction = Exclude<ScanAction, 'ACTIVATE'>;

export const BYPASS_ACTIONS: { value: BypassAction; label: string }[] = [
  { value: 'TO_SITE', label: 'To site' },
  { value: 'TO_STORES', label: 'To stores' },
  { value: 'RETURN', label: 'Returned to supplier' },
];

/** The batch's bottles still in rotation, in serial order. */
export function batchCylinders(lookup: Lookup, batchId: string): ScanIndexCylinder[] {
  return [...lookup.cylinders.values()]
    .filter((c) => c.batchId === batchId)
    .sort((a, b) => a.serialCode.localeCompare(b.serialCode));
}

/**
 * Why a bottle cannot be picked for this action, or null when it can.
 *
 * The server would refuse the same bottles (BATCH_NOT_INITIALIZED,
 * ALREADY_AT_DESTINATION), so they are greyed out with the reason rather than
 * accepted and then rejected from the sync queue an hour later.
 */
export function cannotPick(
  c: ScanIndexCylinder,
  action: BypassAction,
  destination: { siteId: string; location: string } | null,
): string | null {
  if (!c.activated) return 'not activated yet';
  if (action === 'TO_STORES' && c.currentSiteId === null) return 'already in stores';
  if (action === 'TO_SITE' && destination && c.currentSiteId === destination.siteId) {
    return `already at ${destination.location}`;
  }
  return null;
}

/** The ticked bottles as one Scan bottles plan — every one of them an override. */
export function planBypass(
  lookup: Lookup,
  serials: readonly string[],
  action: BypassAction,
  occurredAt: string,
  siteId: string | null,
): Plan {
  const picks = serials.map((serialCode) => ({
    serialCode,
    qrPayload: null,
    scannedAt: occurredAt,
  }));
  return planSubmissions(groupByBatch(picks, lookup), action, lookup, { otherSiteId: siteId });
}

/** Does the batch have anything that can be bypassed at all? */
export const hasActivatedBottles = (lookup: Lookup, batch: ScanIndexBatch): boolean =>
  batchCylinders(lookup, batch.id).some((c) => c.activated);

// ------------------------------------------------------------------ when it happened

/**
 * The moment sent for the day the person picked.
 *
 * A bypass is recorded to the DAY — nobody remembers the minute a truck left last
 * Tuesday, and the screen does not ask. The server still stores an instant, so the
 * app sends a nominal one: now, for today (midday may not have happened yet), and
 * midday, for an earlier day, which keeps it on the same calendar day in any zone the
 * business works in. The server never moves it before the batch was booked in.
 */
export function occurredAtFor(
  day: string,
  now: Date = new Date(),
  /** The day the batch was booked in (`YYYY-MM-DD`): nothing can have moved before it. */
  minDay?: string,
): { ok: true; at: Date } | { ok: false; reason: string } {
  const d = parseIsoDay(day);
  if (!d) return { ok: false, reason: 'Choose the day it happened' };
  if (minDay && day < minDay) {
    return { ok: false, reason: `That is before the batch was booked in (${longDay(minDay)})` };
  }
  const today = isoDay(now);
  if (day > today) {
    return { ok: false, reason: 'That is in the future — a bypass records what already happened' };
  }
  if (day === today) return { ok: true, at: now };
  d.setHours(12, 0, 0, 0);
  return { ok: true, at: d };
}
