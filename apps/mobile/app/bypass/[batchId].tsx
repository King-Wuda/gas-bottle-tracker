import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import * as Crypto from 'expo-crypto';
import { bypassSchema, canOverrideEvidence } from '@gct/shared';
import { useAuth } from '../../src/auth/AuthContext';
import {
  BYPASS_ACTIONS,
  batchCylinders,
  cannotPick,
  localDateAndTime,
  parseOccurredAt,
  planBypass,
  type BypassAction,
} from '../../src/bypass/plan';
import { DriverSignOffForm } from '../../src/components/DriverSignOffForm';
import { getStore } from '../../src/db';
import { useDriverSignOff } from '../../src/driver/useDriverSignOff';
import { buildMutation } from '../../src/scan/mutation';
import { applyPlan, whereIs } from '../../src/scan/session';
import { useScanIndex } from '../../src/scan/useScanIndex';
import { CageChooser, EmptyMarker, gasesIn } from '../../src/stores/StoresDropOff';
import { useSync } from '../../src/sync/SyncContext';
import { enqueueMutation } from '../../src/sync/worker';
import {
  Card,
  Checkbox,
  ErrorState,
  ErrorText,
  Field,
  LoadingState,
  Notice,
  PrimaryButton,
  ScreenScroll,
  SecondaryButton,
  styles as base,
} from '../../src/ui/components';
import { confirmAction } from '../../src/ui/confirm';
import { SegmentedToggle, Select } from '../../src/ui/controls';
import { space, type } from '../../src/ui/theme';

/**
 * Record a bypass on one batch: bottles that went to site, came back to stores or
 * went back to the supplier WITHOUT being scanned, entered after the fact.
 *
 * Instead of scanning, the person ticks the bottles — their labels may not be
 * readable again until they are back in stores — and says when it happened and why.
 * Who the driver was is still asked; their signature and a photo are not, because
 * nobody is standing there any more.
 *
 * It is submitted as the same `POST /transfers` or `POST /returns` Scan bottles makes
 * (`buildMutation`), every bottle as an override and `bypass` set, through the same
 * outbox, so it works offline and every server rule, email and delivery note applies.
 */
export default function BypassBatch() {
  const router = useRouter();
  const { batchId } = useLocalSearchParams<{ batchId: string }>();
  const { user } = useAuth();
  const { online, sync } = useSync();
  const { index, lookup, loading, error: indexError, refresh } = useScanIndex();
  const driver = useDriverSignOff({ online, signature: false });

  const batch = batchId ? lookup.batches.get(batchId) : undefined;
  const cylinders = useMemo(
    () => (batchId ? batchCylinders(lookup, batchId) : []),
    [lookup, batchId],
  );
  const clientSites = useMemo(
    () => (batch ? lookup.sites.filter((s) => s.clientId === batch.clientId) : []),
    [lookup, batch],
  );

  // ---- what happened ----
  const [action, setAction] = useState<BypassAction>('TO_SITE');
  const [siteId, setSiteId] = useState<string | null>(null);
  const effectiveSiteId = siteId ?? batch?.siteId ?? null;
  const destination =
    action === 'TO_SITE' && effectiveSiteId
      ? {
          siteId: effectiveSiteId,
          location:
            clientSites.find((s) => s.id === effectiveSiteId)?.location ??
            batch?.siteLocation ??
            'site',
        }
      : null;

  // ---- which bottles ----
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const pickable = cylinders.filter((c) => cannotPick(c, action, destination) === null);
  // A bottle ticked for one action may not be pickable for the next (already in stores):
  // only what is pickable NOW counts, so switching back does not lose the ticks.
  const selected = pickable.filter((c) => ticked.has(c.serialCode)).map((c) => c.serialCode);
  const toggle = (serial: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(serial)) next.delete(serial);
      else next.add(serial);
      return next;
    });

  // ---- when and why ----
  const [initial] = useState(() => localDateAndTime(new Date()));
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [reason, setReason] = useState('');
  const when = parseOccurredAt(date, time);
  const bypass = when.ok
    ? bypassSchema.safeParse({ occurredAt: when.at.toISOString(), reason })
    : null;

  // ---- back to stores: cages and empties ----
  const [cages, setCages] = useState<Record<string, number>>({});
  const [empties, setEmpties] = useState<string[]>([]);
  const movingCylinders = cylinders.filter((c) => selected.includes(c.serialCode));
  const cageGases = action === 'TO_STORES' ? gasesIn(movingCylinders, selected) : [];

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocker =
    selected.length === 0
      ? 'Tick the bottles that moved'
      : !when.ok
        ? when.reason
        : !bypass?.success
          ? (bypass?.error.issues[0]?.message ?? 'Say why the bottles were not scanned')
          : !driver.ready
            ? (driver.blocker ?? 'Who was the driver?')
            : null;

  const verb =
    action === 'RETURN'
      ? 'returned to the supplier'
      : action === 'TO_STORES'
        ? 'brought back to stores'
        : `sent to ${destination?.location ?? 'site'}`;

  const submit = async () => {
    if (blocker || !index || !bypass?.success || !when.ok) return;
    const ok = await confirmAction(
      `Record ${selected.length} bottle(s) as ${verb} on ${date} at ${time}, without a scan? ` +
        'It is recorded as your override and emailed to the project manager and stores.',
      'Record a bypass',
    );
    if (!ok) return;
    setSubmitting(true);
    setError(null);
    try {
      const signOff = driver.build();
      if (!signOff) throw new Error('Choose the driver.');
      const plan = planBypass(
        lookup,
        selected,
        action,
        bypass.data.occurredAt,
        action === 'TO_SITE' ? effectiveSiteId : null,
      );
      const ids: string[] = [];
      for (const sub of plan.submissions) {
        const id = Crypto.randomUUID();
        await enqueueMutation(
          buildMutation(id, sub, {
            cages,
            empties,
            photo: null,
            photoOverride: false,
            signOff,
            bypass: bypass.data,
          }),
        );
        ids.push(id);
      }
      // Mirror it at once, as Scan bottles does, so the next screen sees the bottles
      // where they now are even before the server answers.
      await (await getStore()).cacheScanIndex(applyPlan(index, plan));
      await sync();
      router.replace({ pathname: '/scan/result', params: { ids: ids.join(','), from: 'bypass' } });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not queue this.');
      setSubmitting(false);
    }
  };

  if (!user) return <Redirect href="/login" />;
  if (!canOverrideEvidence(user.role, 'transfer')) return <Redirect href="/" />;
  if (loading && !index) return <LoadingState label="Loading the batch…" />;
  if (!batch) {
    return (
      <ScreenScroll>
        <ErrorState
          message={
            indexError ??
            'This batch is not on the bottle list on this phone — it may have been returned in full.'
          }
          onRetry={() => void refresh()}
        />
      </ScreenScroll>
    );
  }

  return (
    <ScreenScroll>
      <Card>
        <Text style={type.overline}>Batch</Text>
        <Text style={type.title}>{batch.projectNumber}</Text>
        <Text style={type.body}>
          {batch.clientName} · {batch.siteLocation}
        </Text>
        <Text style={type.caption}>{batch.contents}</Text>
      </Card>

      <Card>
        <SegmentedToggle
          label="What happened?"
          options={BYPASS_ACTIONS}
          value={action}
          onChange={setAction}
          disabled={submitting}
        />
        {action === 'TO_SITE' && clientSites.length > 1 ? (
          <Select
            label="Which site?"
            value={effectiveSiteId}
            onChange={setSiteId}
            options={clientSites.map((site) => ({ value: site.id, label: site.location }))}
            disabled={submitting}
          />
        ) : null}
      </Card>

      <Card>
        <View style={s.headRow}>
          <Text style={type.heading}>Which bottles?</Text>
          <Text style={type.caption}>
            {selected.length} of {pickable.length} ticked
          </Text>
        </View>
        <View style={s.buttons}>
          <SecondaryButton
            title="Tick all"
            onPress={() => setTicked(new Set([...ticked, ...pickable.map((c) => c.serialCode)]))}
            disabled={submitting || pickable.length === 0}
          />
          <SecondaryButton
            title="Clear"
            onPress={() => setTicked(new Set())}
            disabled={submitting || ticked.size === 0}
          />
        </View>
        {cylinders.map((c) => {
          const why = cannotPick(c, action, destination);
          return (
            <Checkbox
              key={c.serialCode}
              label={`${c.serialCode} · ${c.gasTypeName}`}
              hint={why ? `${whereIs(c, lookup)} — ${why}` : whereIs(c, lookup)}
              value={!why && ticked.has(c.serialCode)}
              onChange={() => toggle(c.serialCode)}
              disabled={!!why || submitting}
            />
          );
        })}
      </Card>

      <Card>
        <Text style={type.heading}>When did it happen?</Text>
        <View style={s.when}>
          <View style={s.whenField}>
            <Field
              label="Date"
              value={date}
              onChangeText={setDate}
              placeholder="YYYY-MM-DD"
              autoCorrect={false}
              editable={!submitting}
            />
          </View>
          <View style={s.whenField}>
            <Field
              label="Time"
              value={time}
              onChangeText={setTime}
              placeholder="HH:MM"
              autoCorrect={false}
              editable={!submitting}
            />
          </View>
        </View>
        {!when.ok ? <ErrorText>{when.reason}</ErrorText> : null}
        <Field
          label="Why were they not scanned?"
          value={reason}
          onChangeText={setReason}
          placeholder="e.g. Truck had to leave before the scanner was charged"
          multiline
          editable={!submitting}
        />
      </Card>

      {cageGases.length > 0 ? (
        <CageChooser
          gases={cageGases}
          cages={cages}
          onChange={(gasTypeId, cage) =>
            setCages((prev) => {
              const next = { ...prev };
              if (cage === null) delete next[gasTypeId];
              else next[gasTypeId] = cage;
              return next;
            })
          }
          disabled={submitting}
        />
      ) : null}
      {action === 'TO_STORES' && movingCylinders.length > 0 ? (
        <EmptyMarker
          cylinders={movingCylinders}
          serials={selected}
          empties={empties}
          onToggle={(serial) =>
            setEmpties((prev) =>
              prev.includes(serial) ? prev.filter((e) => e !== serial) : [...prev, serial],
            )
          }
          disabled={submitting}
        />
      ) : null}

      <DriverSignOffForm driver={driver} submitting={submitting} withSignature={false} />

      <Notice tone="warning" title="Recorded as an override">
        No scan, photo or signature. History, the email and the delivery note will say it was a
        bypass, when it happened, who recorded it and why.
      </Notice>
      {!online ? (
        <Notice tone="neutral" title="Offline">
          This is queued on the phone and sent when signal returns.
        </Notice>
      ) : null}

      <ErrorText>{error}</ErrorText>
      <PrimaryButton
        title={submitting ? 'Recording…' : (blocker ?? `Record ${selected.length} bottle(s)`)}
        onPress={() => void submit()}
        disabled={!!blocker || submitting}
        busy={submitting}
      />
      <Text style={base.hint}>
        Record a bypass before scanning these bottles again: until then the system still has them
        where they were.
      </Text>
    </ScreenScroll>
  );
}

const s = StyleSheet.create({
  headRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  buttons: { flexDirection: 'row', gap: space.sm },
  when: { flexDirection: 'row', gap: space.md },
  whenField: { flex: 1 },
});
