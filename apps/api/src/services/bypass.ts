import {
  BYPASS_CLOCK_SKEW_MS,
  calendarDateIn,
  canOverrideEvidence,
  type Bypass,
  type MovementKind,
  type Role,
} from '@gct/shared';

/**
 * The server's rules for a bypass — a transfer or a return recorded after the fact
 * without scanning (see `@gct/shared` schemas/bypass.ts). Shared by both routes.
 *
 * - Only someone who may override evidence may record one: it is nothing BUT an
 *   override, every bottle asserted rather than scanned.
 * - It cannot have happened in the future, nor on a DAY before the batch was booked in.
 *
 * A bypass is recorded to the day — the screen asks for a date, not a time — so the
 * app sends a nominal moment on that day (now, for today; midday, for an earlier day).
 * "Before the batch" is therefore judged by calendar date in the business's zone
 * (`SERIAL_YEAR_TZ`), and a moment earlier on the batch's own booking-in day is moved
 * up to the booking-in time, so the trail never shows a bottle moving before it existed.
 *
 * Returns the time to stamp on the movement events, or null for a live submission.
 */
export type CheckedBypass =
  | { ok: true; occurredAt: Date | null; reason: string | null }
  | { ok: false; status: number; code: string; message: string };

export function checkBypass(args: {
  bypass: Bypass | null;
  role: Role;
  kind: MovementKind;
  batchCreatedAt: Date;
  /** The business's zone, for "which day". */
  timeZone: string;
  now?: Date;
}): CheckedBypass {
  if (!args.bypass) return { ok: true, occurredAt: null, reason: null };
  if (!canOverrideEvidence(args.role, args.kind)) {
    return {
      ok: false,
      status: 403,
      code: 'BYPASS_FORBIDDEN',
      message: 'Only a project manager or stores manager can record a bypass.',
    };
  }
  let occurredAt = new Date(args.bypass.occurredAt);
  const now = args.now ?? new Date();
  if (occurredAt.getTime() > now.getTime() + BYPASS_CLOCK_SKEW_MS) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OCCURRED_AT',
      message:
        'A bypass records something that already happened — the time cannot be in the future.',
    };
  }
  const day = calendarDateIn(occurredAt, args.timeZone);
  const bookedIn = calendarDateIn(args.batchCreatedAt, args.timeZone);
  if (day < bookedIn) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OCCURRED_AT',
      message: 'That is before the batch was booked in.',
    };
  }
  if (occurredAt.getTime() < args.batchCreatedAt.getTime()) occurredAt = args.batchCreatedAt;
  return { ok: true, occurredAt, reason: args.bypass.reason };
}
