import { describe, it, expect } from 'vitest';
import { addMonths, isoDay, monthGrid, parseIsoDay } from '../src/ui/calendar';

describe('calendar', () => {
  it('lays a month out Monday first, padded to whole weeks', () => {
    // 1 December 2026 is a Tuesday; the 31st a Thursday.
    const weeks = monthGrid(2026, 11);
    expect(weeks).toHaveLength(5);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    expect(weeks[0]![0]).toEqual({ date: '2026-11-30', day: 30, inMonth: false });
    expect(weeks[0]![1]).toEqual({ date: '2026-12-01', day: 1, inMonth: true });
    expect(weeks[4]![3]).toEqual({ date: '2026-12-31', day: 31, inMonth: true });
    expect(weeks[4]![6]).toEqual({ date: '2027-01-03', day: 3, inMonth: false });
    expect(weeks.flat().filter((d) => d.inMonth)).toHaveLength(31);
  });

  it('handles a month that starts on a Monday and a leap February', () => {
    // 1 February 2027 is a Monday; February 2028 has 29 days.
    expect(monthGrid(2027, 1)[0]![0]).toEqual({ date: '2027-02-01', day: 1, inMonth: true });
    expect(
      monthGrid(2028, 1)
        .flat()
        .filter((d) => d.inMonth),
    ).toHaveLength(29);
  });

  it('pages across the year', () => {
    expect(addMonths({ year: 2026, month: 11 }, 1)).toEqual({ year: 2027, month: 0 });
    expect(addMonths({ year: 2026, month: 0 }, -1)).toEqual({ year: 2025, month: 11 });
  });

  it('reads and writes YYYY-MM-DD, refusing days that do not exist', () => {
    expect(isoDay(parseIsoDay('2026-03-05')!)).toBe('2026-03-05');
    expect(parseIsoDay('2026-02-30')).toBeNull();
    expect(parseIsoDay('5 March')).toBeNull();
  });
});
