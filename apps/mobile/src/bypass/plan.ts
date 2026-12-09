import { BYPASS_CLOCK_SKEW_MS, type ScanIndexBatch, type ScanIndexCylinder } from '@gct/shared';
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
 * says when it happened and why. Everything after that is Scan bottles' own planning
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

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-09" and "14:05" for a moment, in the phone's own time zone. */
export function localDateAndTime(d: Date): { date: string; time: string } {
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

/**
 * The typed date and time as an instant, read in the phone's local time zone — what
 * the person was looking at on their watch — or the reason it cannot be used.
 */
export function parseOccurredAt(
  date: string,
  time: string,
  now: Date = new Date(),
): { ok: true; at: Date } | { ok: false; reason: string } {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!dm) return { ok: false, reason: 'Enter the date as YYYY-MM-DD' };
  const tm = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!tm) return { ok: false, reason: 'Enter the time as HH:MM' };
  const [y, mo, d] = [Number(dm[1]), Number(dm[2]), Number(dm[3])];
  const [h, mi] = [Number(tm[1]), Number(tm[2])];
  if (h > 23 || mi > 59) return { ok: false, reason: 'Enter the time as HH:MM' };
  const at = new Date(y, mo - 1, d, h, mi, 0, 0);
  // `new Date` rolls 31 February over into March rather than refusing it.
  if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d) {
    return { ok: false, reason: 'That date does not exist' };
  }
  if (at.getTime() > now.getTime() + BYPASS_CLOCK_SKEW_MS) {
    return { ok: false, reason: 'That is in the future — a bypass records what already happened' };
  }
  return { ok: true, at };
}
