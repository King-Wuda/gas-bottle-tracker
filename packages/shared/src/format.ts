/**
 * Display formatting for the batch timestamp — `31 Aug 2026, 14:32`.
 *
 * The one place the format lives (section 6 of the change spec): the confirmation
 * screen, the Transfer / Returns / History rows and the batch detail view all call
 * this, so moving or adding a display location is a one-line change.
 *
 * Rendered in the *viewer's* local time zone (no `timeZone` option => the runtime's
 * own zone), which is the point: the server stores `timestamptz` in UTC and the field
 * user reads it in the time they were standing in. The locale is pinned to en-GB
 * rather than the device locale so the shape is stable — a phone set to en-US would
 * otherwise render `Aug 31, 2026, 2:32 PM` and no longer match the spec.
 */
export function formatBatchDate(value: string | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/**
 * A day with no time — `09 Dec 2026` — for things recorded to the day, such as when a
 * bypass happened. Same locale and shape as `formatBatchDate`, minus the clock.
 *
 * `timeZone` is for the server, which renders emails and PDFs for people in the
 * business's zone (`SERIAL_YEAR_TZ`); the app leaves it out and gets its own zone.
 */
export function formatDay(value: string | Date | null | undefined, timeZone?: string): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

/** The calendar date (`YYYY-MM-DD`) an instant falls on in a time zone. */
export function calendarDateIn(date: Date, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).format(date);
}
