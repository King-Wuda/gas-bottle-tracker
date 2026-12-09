/**
 * The date arithmetic behind `DatePicker`, free of React so it can be tested.
 *
 * Dates are `YYYY-MM-DD` strings in the phone's own calendar — a day as the person
 * means it, with no time and no zone to shift it across midnight. Plain JS on both
 * targets: a native date picker does not exist on react-native-web, and a picker that
 * only worked on the device would be one the web build never tested.
 */

export interface CalendarDay {
  /** `YYYY-MM-DD`. */
  date: string;
  /** Day of the month, for the cell's label. */
  day: number;
  /** False for the leading/trailing days that fill out the first and last week. */
  inMonth: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');

export const isoDay = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** `YYYY-MM-DD` as a local Date at midnight, or null when it is not a real day. */
export function parseIsoDay(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  // `new Date` rolls 31 February over into March rather than refusing it.
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date;
}

/** The first of the month `delta` months from the month `date` is in. */
export function addMonths(month: { year: number; month: number }, delta: number) {
  const d = new Date(month.year, month.month + delta, 1);
  return { year: d.getFullYear(), month: d.getMonth() };
}

/**
 * The weeks of a month as rows of seven days, Monday first — the way a South African
 * wall calendar reads — padded with the neighbouring months' days.
 */
export function monthGrid(year: number, month: number): CalendarDay[][] {
  const first = new Date(year, month, 1);
  // getDay(): Sunday 0 … Saturday 6. Shift so Monday is column 0.
  const lead = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = Math.ceil((lead + daysInMonth) / 7) * 7;
  const weeks: CalendarDay[][] = [];
  for (let i = 0; i < cells; i++) {
    const d = new Date(year, month, 1 - lead + i);
    if (i % 7 === 0) weeks.push([]);
    weeks[weeks.length - 1]!.push({
      date: isoDay(d),
      day: d.getDate(),
      inMonth: d.getMonth() === month,
    });
  }
  return weeks;
}

export const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] as const;

/** "December 2026". */
export const monthTitle = (year: number, month: number): string =>
  new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' }).format(
    new Date(year, month, 1),
  );

/** "Wed 9 Dec 2026", for the closed picker. */
export const longDay = (value: string): string => {
  const d = parseIsoDay(value);
  return d
    ? new Intl.DateTimeFormat('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(d)
    : '—';
};
