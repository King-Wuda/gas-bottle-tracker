import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { styles as base } from './components';
import { addMonths, longDay, monthGrid, monthTitle, parseIsoDay, WEEKDAYS } from './calendar';
import { colors, radius, space, type } from './theme';

/**
 * Pick a day from a month calendar.
 *
 * Drawn in plain React Native rather than with a native date picker, on purpose:
 * `@react-native-community/datetimepicker` has no web implementation, so the build the
 * app is tested on would have shown nothing — or a fallback that was never the picker
 * that ships. This one is the same component, the same taps, on both targets.
 *
 * Closed, it reads like the other fields ("Wed 9 Dec 2026"). Open, it is a month grid,
 * Monday first; days before `min` or after `max` cannot be chosen.
 */
export function DatePicker({
  label,
  value,
  onChange,
  min,
  max,
  disabled = false,
}: {
  label: string;
  /** `YYYY-MM-DD`. */
  value: string;
  onChange: (value: string) => void;
  /** The last day that may be chosen, `YYYY-MM-DD` — e.g. today. */
  /** The first day that may be chosen, `YYYY-MM-DD` — e.g. when the batch was booked in. */
  min?: string;
  max?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const start = parseIsoDay(value) ?? new Date();
  const [shown, setShown] = useState({ year: start.getFullYear(), month: start.getMonth() });

  const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth();
  const shownIndex = shown.year * 12 + shown.month;
  const minDate = min ? parseIsoDay(min) : null;
  const maxDate = max ? parseIsoDay(max) : null;
  // Nor before the month `min` is in.
  const atFirstMonth = !!minDate && shownIndex <= monthIndex(minDate);
  // No paging past the month `max` is in: every day there would be greyed out.
  const atLastMonth = !!maxDate && shownIndex >= monthIndex(maxDate);

  const toggle = () => {
    if (!open) {
      const d = parseIsoDay(value) ?? new Date();
      setShown({ year: d.getFullYear(), month: d.getMonth() });
    }
    setOpen(!open);
  };

  return (
    <View style={base.fieldWrap}>
      <Text style={base.label}>{label}</Text>
      <Pressable
        role="button"
        aria-expanded={open}
        accessibilityLabel={`${label}: ${longDay(value)}`}
        onPress={toggle}
        disabled={disabled}
        style={[base.input, s.closed, disabled && s.disabled]}
      >
        <Text style={s.value}>{longDay(value)}</Text>
        <Text style={s.caret}>{open ? '▴' : '▾'}</Text>
      </Pressable>

      {open ? (
        <View style={s.panel}>
          <View style={s.header}>
            <Pressable
              role="button"
              accessibilityLabel="Previous month"
              onPress={() => setShown(addMonths(shown, -1))}
              disabled={atFirstMonth}
              hitSlop={8}
              style={[s.nav, atFirstMonth && s.disabled]}
            >
              <Text style={s.navText}>‹</Text>
            </Pressable>
            <Text style={type.heading}>{monthTitle(shown.year, shown.month)}</Text>
            <Pressable
              role="button"
              accessibilityLabel="Next month"
              onPress={() => setShown(addMonths(shown, 1))}
              disabled={atLastMonth}
              hitSlop={8}
              style={[s.nav, atLastMonth && s.disabled]}
            >
              <Text style={s.navText}>›</Text>
            </Pressable>
          </View>

          <View style={s.week}>
            {WEEKDAYS.map((w) => (
              <Text key={w} style={[s.cell, s.weekday]}>
                {w}
              </Text>
            ))}
          </View>
          {monthGrid(shown.year, shown.month).map((week) => (
            <View key={week[0]!.date} style={s.week}>
              {week.map((d) => {
                const unavailable = (!!max && d.date > max) || (!!min && d.date < min);
                const selected = d.date === value;
                return (
                  <Pressable
                    key={d.date}
                    role="button"
                    accessibilityLabel={longDay(d.date)}
                    accessibilityState={{ selected, disabled: unavailable }}
                    disabled={unavailable}
                    onPress={() => {
                      onChange(d.date);
                      setOpen(false);
                    }}
                    style={[s.cell, s.day, selected && s.daySelected]}
                  >
                    <Text
                      style={[
                        s.dayText,
                        !d.inMonth && s.dayOutside,
                        unavailable && s.dayDisabled,
                        selected && s.dayTextSelected,
                      ]}
                    >
                      {d.day}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const CELL = 40;

const s = StyleSheet.create({
  closed: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  value: { fontSize: 16, color: colors.ink },
  caret: { fontSize: 11, color: colors.inkFaint },
  disabled: { opacity: 0.45 },
  panel: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    padding: space.sm,
    gap: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.xs,
    paddingBottom: space.sm,
  },
  nav: {
    width: CELL,
    height: CELL,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
  },
  navText: { fontSize: 24, color: colors.brand, fontWeight: '700' },
  week: { flexDirection: 'row', justifyContent: 'space-between' },
  cell: { flex: 1, maxWidth: CELL + 8, height: CELL, textAlign: 'center' },
  weekday: { ...type.overline, lineHeight: CELL },
  day: { alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  daySelected: { backgroundColor: colors.brand },
  dayText: { fontSize: 15, color: colors.ink },
  dayOutside: { color: colors.inkFaint },
  dayDisabled: { color: colors.borderStrong },
  dayTextSelected: { color: colors.onBrand, fontWeight: '700' },
});
