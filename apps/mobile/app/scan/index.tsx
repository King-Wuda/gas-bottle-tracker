import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Crypto from 'expo-crypto';
import {
  canOverrideEvidence,
  SERIAL_CODE_RE,
  type MovementKind,
  type CapturedPhoto,
  type CreateInitializationRequest,
  type CreateReturnRequest,
  type CreateTransferRequest,
} from '@gct/shared';
import { ApiError, apiScanIndex } from '../../src/api/client';
import { useAuth } from '../../src/auth/AuthContext';
import { DriverSignOffForm } from '../../src/components/DriverSignOffForm';
import { PhotoCapture } from '../../src/components/PhotoCapture';
import { Scanner, type ScanOutcome } from '../../src/components/Scanner';
import { getStore, type ScanIndex } from '../../src/db';
import { useDriverSignOff } from '../../src/driver/useDriverSignOff';
import { qrVerificationConfigured, verifyScannedCode } from '../../src/qr/verify';
import {
  ACTION_LABELS,
  actionStates,
  activationRemaining,
  applyPlan,
  buildLookup,
  groupByBatch,
  otherSiteChoices,
  planSubmissions,
  suggestAction,
  whereIs,
  type BatchGroup,
  type PickedBottle,
  type PlannedSubmission,
  type ScanAction,
} from '../../src/scan/session';
import { playCue } from '../../src/sound';
import { CageChooser, cagesPayload, EmptyMarker, gasesIn } from '../../src/stores/StoresDropOff';
import { useSync } from '../../src/sync/SyncContext';
import { enqueueMutation } from '../../src/sync/worker';
import {
  Card,
  ErrorState,
  ErrorText,
  Field,
  LoadingState,
  Notice,
  OverrideButton,
  PrimaryButton,
  ScreenScroll,
  SecondaryButton,
  styles as base,
} from '../../src/ui/components';
import { Select } from '../../src/ui/controls';
import { CheckIcon } from '../../src/ui/icons';
import { RocketFlyby } from '../../src/ui/RocketFlyby';
import { colors, radius, space, type } from '../../src/ui/theme';

/** "Each bottle to its own site" in the different-site picker. */
const OWN_SITE = '__own__';

/**
 * Scan bottles — every transfer, return to supplier and activation, on one page.
 *
 * There is no batch to pick first. The driver scans the bottles that are in front of
 * them, from any batch, and each one is looked up in the scan index (mirrored on the
 * device, so this works with no signal) to show whose it is and where it is. Then one
 * action for all of them, one photo, the driver, a signature, and it is done.
 *
 * The server still records each movement per BATCH — that is who the paperwork and
 * the email go to — so the one choice made here is split into one submission per
 * batch (`planSubmissions`), each its own outbox row with its own idempotency key.
 *
 * The page has two halves rather than two screens: scanning (the camera is the
 * barcode scanner) and finishing (the camera is the photo). They are never both
 * mounted, because a phone — and a browser — will not run two camera streams at once.
 */
export default function ScanBottles() {
  const router = useRouter();
  const { user } = useAuth();
  /** A project manager: may also activate on their own word (add a batch's remaining
   *  bottles, type a serial, skip the photo). */
  const isManager = user?.role === 'PROJECT_MANAGER';
  /** May type a serial instead of scanning it — project AND stores managers, who may
   *  move or return bottles on their own word. Typed bottles cannot then be activated
   *  by a stores manager: `actionStates` says so on the Activate choice. */
  const mayTypeSerials = !!user && canOverrideEvidence(user.role, 'transfer');
  const { sync, online } = useSync();
  const driver = useDriverSignOff({ online });

  // ---- the lookup table ----
  const [index, setIndex] = useState<ScanIndex | null>(null);
  const [indexLoading, setIndexLoading] = useState(true);
  const [indexError, setIndexError] = useState<string | null>(null);
  const refreshing = useRef(false);

  const refreshIndex = useCallback(async (): Promise<void> => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const fresh = await apiScanIndex();
      setIndex(fresh);
      setIndexError(null);
      await (await getStore()).cacheScanIndex(fresh);
    } catch (e) {
      setIndexError(e instanceof ApiError ? e.message : 'Could not load the bottle list.');
    } finally {
      refreshing.current = false;
      setIndexLoading(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      // The device's copy first, so the scanner is usable at once and with no signal;
      // then the server's, which replaces it.
      const cached = await (await getStore()).getScanIndex().catch(() => null);
      if (live && cached) {
        setIndex(cached);
        setIndexLoading(false);
      }
      await refreshIndex();
    })();
    return () => {
      live = false;
    };
  }, [refreshIndex]);

  const lookup = useMemo(() => buildLookup(index), [index]);

  // ---- what has been scanned ----
  const [picks, setPicks] = useState<PickedBottle[]>([]);
  // Mirrored in a ref: the scanner calls back synchronously, faster than React
  // re-renders, and a second read of the same label must be seen as a duplicate.
  const picked = useRef(new Set<string>());
  const [phase, setPhase] = useState<'scan' | 'finish'>('scan');
  /** Plays over the scanner as it hands over to the finishing half of the page. */
  const [flyby, setFlyby] = useState(false);

  const addPick = useCallback((p: PickedBottle) => {
    if (picked.current.has(p.serialCode)) return;
    picked.current.add(p.serialCode);
    setPicks((prev) => [...prev, p]);
  }, []);

  const removePick = useCallback((serialCode: string) => {
    picked.current.delete(serialCode);
    setPicks((prev) => prev.filter((p) => p.serialCode !== serialCode));
  }, []);

  const onScan = useCallback(
    (raw: string): ScanOutcome => {
      let verified;
      try {
        verified = verifyScannedCode(raw);
      } catch (e) {
        return { kind: 'invalid', reason: e instanceof Error ? e.message : 'Cannot verify code' };
      }
      if (!verified.ok) {
        return {
          kind: 'invalid',
          reason:
            verified.reason === 'signature'
              ? 'This QR code was not issued by this system.'
              : 'Not a bottle QR code.',
        };
      }
      const { serialCode } = verified;
      if (picked.current.has(serialCode)) return { kind: 'duplicate', serialCode };
      if (!lookup.cylinders.has(serialCode)) {
        // Possibly a batch booked in since the list was fetched — fetch it again, so
        // the next scan of this label finds it.
        if (online) void refreshIndex();
        return {
          kind: 'invalid',
          reason: `${serialCode} is not on record — it may have been returned to the supplier. ${
            online ? 'Refreshing the list; scan it again.' : 'Scan it again once you have signal.'
          }`,
        };
      }
      addPick({ serialCode, qrPayload: raw, scannedAt: new Date().toISOString() });
      return { kind: 'accepted', serialCode, payload: raw };
    },
    [addPick, lookup, online, refreshIndex],
  );

  const groups = useMemo(() => groupByBatch(picks, lookup), [picks, lookup]);
  const bottleCount = groups.reduce((n, g) => n + g.bottles.length, 0);

  // ---- the action ----
  const states = useMemo(
    () => actionStates(groups, lookup, { mayActivateUnscanned: isManager }),
    [groups, lookup, isManager],
  );
  const [chosen, setChosen] = useState<ScanAction | null>(null);
  const suggested = suggestAction(groups);
  // The person's own choice wins; until they make one, the suggestion stands. A choice
  // the list no longer allows (a bottle was removed or added) falls back the same way.
  const enabled = (a: ScanAction | null) => !!a && states.find((s) => s.action === a)?.enabled;
  const action: ScanAction | null = enabled(chosen)
    ? chosen
    : enabled(suggested)
      ? suggested
      : null;

  const siteChoices = useMemo(() => otherSiteChoices(groups, lookup), [groups, lookup]);
  const [otherSiteId, setOtherSiteId] = useState<string>(OWN_SITE);
  const effectiveOtherSite =
    siteChoices && siteChoices.some((s) => s.id === otherSiteId) ? otherSiteId : null;

  const plan = useMemo(
    () =>
      action ? planSubmissions(groups, action, lookup, { otherSiteId: effectiveOtherSite }) : null,
    [action, groups, lookup, effectiveOtherSite],
  );
  const movingCylinders = useMemo(
    () => plan?.submissions.flatMap((s) => s.cylinders) ?? [],
    [plan],
  );
  const movingSerials = movingCylinders.map((c) => c.serialCode);

  // ---- stores: cages and empties ----
  const [cages, setCages] = useState<Record<string, number>>({});
  const [empties, setEmpties] = useState<string[]>([]);
  const setCage = (gasTypeId: string, cage: number | null) =>
    setCages((prev) => {
      const next = { ...prev };
      if (cage === null) delete next[gasTypeId];
      else next[gasTypeId] = cage;
      return next;
    });
  const toggleEmpty = (serialCode: string) =>
    setEmpties((prev) =>
      prev.includes(serialCode) ? prev.filter((s) => s !== serialCode) : [...prev, serialCode],
    );
  const cageGases =
    action === 'TO_STORES'
      ? gasesIn(movingCylinders, movingSerials)
      : action === 'ACTIVATE'
        ? gasesIn(
            movingCylinders.filter((c) => c.deliveryPoint === 'STORES'),
            movingSerials,
          )
        : [];

  // ---- evidence ----
  const [photo, setPhoto] = useState<CapturedPhoto | null>(null);
  const [photoOverride, setPhotoOverride] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsDriver = action !== null && action !== 'ACTIVATE';
  /** Whether "Continue without a photo" is offered for THIS action — the same rule
   *  the server applies to the submission. */
  const mayOverridePhoto = !!user && !!action && canOverrideEvidence(user.role, kindOf(action));
  // Only counts while the chosen action allows it: a stores manager who skipped the
  // photo for a transfer and then changed the list to an activation needs one again.
  const skipPhoto = photoOverride && mayOverridePhoto;
  const overrideCount = picks.filter((p) => !p.qrPayload).length;
  /** Every bottle on the list is new: this is an activation, however far along. */
  const activating =
    bottleCount > 0 && groups.every((g) => g.bottles.every((b) => !b.cylinder.activated));

  const blocker = !action
    ? 'Choose what is happening'
    : !plan || plan.submissions.length === 0
      ? 'Nothing to move — every bottle is already there'
      : !photo && !skipPhoto
        ? 'Photograph the bottles first'
        : needsDriver && !driver.ready
          ? (driver.blocker ?? 'Driver sign-off')
          : null;

  const submit = async () => {
    if (!action || !plan || blocker || !index) return;
    setSubmitting(true);
    setError(null);
    playCue('clang');
    try {
      const signOff = needsDriver ? driver.build() : null;
      if (needsDriver && !signOff) {
        setError('The signature did not record. Please clear the pad and sign again.');
        setSubmitting(false);
        return;
      }

      // One outbox row per batch, each with its own idempotency key minted here, once.
      // A retry — now, or after three days in a dead spot — replays the same key.
      const ids: string[] = [];
      for (const sub of plan.submissions) {
        const id = Crypto.randomUUID();
        await enqueueMutation(
          buildMutation(id, sub, { cages, empties, photo, photoOverride: skipPhoto, signOff }),
        );
        ids.push(id);
      }

      // The mirror as it will be, so a second round of scanning before signal returns
      // sees these bottles where they now are. The server's list replaces it later.
      await (await getStore()).cacheScanIndex(applyPlan(index, plan));
      await sync();
      router.replace({ pathname: '/scan/result', params: { ids: ids.join(',') } });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not queue this.');
      setSubmitting(false);
    }
  };

  // ---- render ----
  if (indexLoading && !index) return <LoadingState label="Loading the bottle list…" />;
  if (!index) {
    return (
      <ScreenScroll>
        <ErrorState
          message={
            indexError ??
            'The bottle list has not been downloaded to this phone yet. Connect once to fetch it.'
          }
          onRetry={() => void refreshIndex()}
        />
      </ScreenScroll>
    );
  }

  if (!qrVerificationConfigured && !mayTypeSerials) {
    return (
      <ScreenScroll>
        <ErrorText>
          This build has no QR verification key (EXPO_PUBLIC_QR_VERIFY_PUBLIC_KEY), so scans cannot
          be trusted. Scanning is disabled.
        </ErrorText>
      </ScreenScroll>
    );
  }

  const bottleList = (
    <BottleList
      groups={groups}
      lookup={lookup}
      onRemove={removePick}
      disabled={submitting}
      // Whenever the list is all new bottles — not only once Activate is chosen, since
      // Activate cannot be chosen until the count this shows has reached zero.
      showActivation={activating}
      onAddRemaining={
        isManager
          ? (g) =>
              activationRemaining(g, lookup).forEach((c) =>
                addPick({
                  serialCode: c.serialCode,
                  qrPayload: null,
                  scannedAt: new Date().toISOString(),
                }),
              )
          : undefined
      }
    />
  );

  if (phase === 'scan') {
    return (
      <ScreenScroll>
        <Text style={type.caption}>
          Scan the QR code on every bottle you are moving. Each one shows whose it is as you go —
          bottles from different projects can go on one list.
        </Text>
        {!online ? (
          <Notice tone="neutral" title="Offline">
            Working from the list saved on this phone. What you submit is queued and sent when
            signal returns.
          </Notice>
        ) : null}

        {qrVerificationConfigured ? (
          <Scanner onScan={onScan} footer={bottleList} />
        ) : (
          <View style={{ gap: space.md }}>
            <ErrorText>
              This build has no QR verification key, so the camera is disabled. Only adding bottles
              without a scan is available.
            </ErrorText>
            {bottleList}
          </View>
        )}

        {mayTypeSerials ? (
          <AddUnscanned lookup={lookup} picked={picked.current} onAdd={addPick} />
        ) : null}

        <PrimaryButton
          title={bottleCount === 0 ? 'Scan a bottle to start' : `Done scanning (${bottleCount})`}
          onPress={() => setFlyby(true)}
          disabled={bottleCount === 0 || flyby}
        />
        <RocketFlyby
          playing={flyby}
          onDone={() => {
            setFlyby(false);
            setPhase('finish');
          }}
        />
      </ScreenScroll>
    );
  }

  return (
    <ScreenScroll>
      {bottleList}
      <SecondaryButton
        title="Scan more bottles"
        onPress={() => setPhase('scan')}
        disabled={submitting}
      />

      {/* ---- what is happening ---- */}
      <Card>
        <Text style={type.heading}>What is happening?</Text>
        <View style={s.actions}>
          {states.map((st) => {
            const selected = action === st.action;
            return (
              <Pressable
                key={st.action}
                role="radio"
                aria-checked={selected}
                accessibilityState={{ checked: selected, disabled: !st.enabled || submitting }}
                disabled={!st.enabled || submitting}
                onPress={() => setChosen(st.action)}
                style={[
                  s.action,
                  selected ? s.actionOn : s.actionOff,
                  !st.enabled && s.actionDisabled,
                ]}
              >
                <Text style={selected ? s.actionTextOn : s.actionText}>
                  {ACTION_LABELS[st.action]}
                </Text>
                {!st.enabled && st.reason ? <Text style={s.actionReason}>{st.reason}</Text> : null}
              </Pressable>
            );
          })}
        </View>
        {action ? <Text style={type.caption}>{actionHint(action)}</Text> : null}
      </Card>

      {action === 'TO_SITE' && siteChoices ? (
        <Card>
          <Select
            label="Which site?"
            value={effectiveOtherSite ?? OWN_SITE}
            onChange={setOtherSiteId}
            options={[
              { value: OWN_SITE, label: 'Each bottle’s own site' },
              ...siteChoices.map((site) => ({ value: site.id, label: site.location })),
            ]}
            disabled={submitting}
          />
        </Card>
      ) : null}

      {plan && plan.submissions.length > 0 ? <PlanSummary submissions={plan.submissions} /> : null}
      {plan && plan.skipped.length > 0 ? (
        <Notice tone="warning" title={`${plan.skipped.length} bottle(s) left out`}>
          {plan.skipped.map((k) => `${k.serialCode} — ${k.reason}`).join('\n')}
        </Notice>
      ) : null}

      {cageGases.length > 0 ? (
        <CageChooser gases={cageGases} cages={cages} onChange={setCage} disabled={submitting} />
      ) : null}
      {action === 'TO_STORES' && movingCylinders.length > 0 ? (
        <EmptyMarker
          cylinders={movingCylinders}
          serials={movingSerials}
          empties={empties}
          onToggle={toggleEmpty}
          disabled={submitting}
        />
      ) : null}

      {overrideCount > 0 ? (
        <Notice tone="warning" title={`${overrideCount} added without a scan`}>
          They are recorded as a manager&apos;s override, not as scanned.
        </Notice>
      ) : null}

      {/* ---- photo ---- */}
      {action ? (
        photo || skipPhoto ? (
          <Card>
            <View style={s.done}>
              {photo ? <CheckIcon size={20} /> : null}
              <Text style={type.bodyStrong}>
                {photo ? 'Photo taken' : 'No photo — recorded as an override'}
              </Text>
            </View>
            <Pressable
              role="button"
              disabled={submitting}
              onPress={() => {
                setPhoto(null);
                setPhotoOverride(false);
              }}
              style={{ paddingVertical: space.sm }}
            >
              <Text style={s.link}>Retake</Text>
            </Pressable>
          </Card>
        ) : (
          <Card>
            <PhotoCapture
              title="Photograph the bottles"
              hint="Get them in frame together. The photo is stamped with the time and, where the phone can get a fix, the location. It goes with the email."
              ctaLabel="Use this photo"
              onDone={(taken) => {
                setPhoto(taken);
                setPhotoOverride(false);
              }}
              canOverride={mayOverridePhoto}
              onOverride={() => {
                setPhoto(null);
                setPhotoOverride(true);
              }}
            />
          </Card>
        )
      ) : null}

      {/* ---- driver ---- */}
      {needsDriver && (photo || skipPhoto) ? (
        <DriverSignOffForm driver={driver} submitting={submitting} />
      ) : null}

      {!online ? (
        <Notice tone="neutral" title="Offline">
          This is queued on the phone with its photo and signature, and sent when signal returns.
        </Notice>
      ) : null}

      <ErrorText>{error}</ErrorText>

      <PrimaryButton
        title={
          submitting
            ? 'Submitting…'
            : (blocker ?? (needsDriver ? 'Sign & submit' : `Activate ${bottleCount} bottle(s)`))
        }
        onPress={() => void submit()}
        disabled={!!blocker || submitting}
        busy={submitting}
      />
      <Text style={base.hint}>
        The project manager and the stores managers are emailed the details and the photo.
      </Text>
    </ScreenScroll>
  );
}

/** Which movement the server records an action as — and so whose overrides it takes. */
function kindOf(action: ScanAction): MovementKind {
  return action === 'ACTIVATE' ? 'initialization' : action === 'RETURN' ? 'return' : 'transfer';
}

function actionHint(action: ScanAction): string {
  switch (action) {
    case 'TO_SITE':
      return 'Each bottle goes to its own project’s site.';
    case 'TO_STORES':
      return 'The bottles come back into stores. Choose cages and mark any that came back empty.';
    case 'RETURN':
      return 'The bottles go back to the supplier for good and leave the system.';
    case 'ACTIVATE':
      return 'First scan after the QR labels are stuck on. Every bottle of the batch has to be scanned.';
  }
}

/** The request each planned submission becomes, and the outbox row it is queued as. */
function buildMutation(
  id: string,
  sub: PlannedSubmission,
  ev: {
    cages: Record<string, number>;
    empties: string[];
    photo: CapturedPhoto | null;
    photoOverride: boolean;
    signOff: ReturnType<ReturnType<typeof useDriverSignOff>['build']>;
  },
) {
  const count = sub.cylinders.length;
  const serials = sub.cylinders.map((c) => c.serialCode);
  const project = sub.batch.projectNumber;

  if (sub.action === 'ACTIVATE') {
    const storesGases = gasesIn(
      sub.cylinders.filter((c) => c.deliveryPoint === 'STORES'),
      serials,
    );
    const body: CreateInitializationRequest = {
      batchId: sub.batch.id,
      clientRequestId: id,
      scans: sub.scans,
      overrideSerials: sub.overrides,
      cages: cagesPayload(storesGases, ev.cages),
      photo: ev.photo,
      photoOverride: ev.photoOverride,
    };
    return {
      id,
      kind: 'initialize' as const,
      path: '/initializations',
      body,
      label: `${project}: ${count} bottle(s) activated`,
    };
  }

  const signOff = ev.signOff!;
  if (sub.action === 'RETURN') {
    const body: CreateReturnRequest = {
      batchId: sub.batch.id,
      clientRequestId: id,
      scans: sub.scans,
      overrideSerials: sub.overrides,
      ...signOff,
      photo: ev.photo,
      photoOverride: ev.photoOverride,
    };
    return {
      id,
      kind: 'return' as const,
      path: '/returns',
      body,
      label: `${project}: ${count} bottle(s) returned to supplier by ${signOff.driverName}`,
    };
  }

  const toStores = sub.destination?.type !== 'SITE';
  const where = sub.destination?.type === 'SITE' ? sub.destination.siteLocation : 'Stores';
  const body: CreateTransferRequest = {
    batchId: sub.batch.id,
    clientRequestId: id,
    destination:
      sub.destination?.type === 'SITE'
        ? { type: 'SITE', siteId: sub.destination.siteId }
        : { type: 'STORES' },
    scans: sub.scans,
    overrideSerials: sub.overrides,
    // Stores only — the server refuses either on a move to a site.
    cages: toStores ? cagesPayload(gasesIn(sub.cylinders, serials), ev.cages) : [],
    emptySerials: toStores ? ev.empties.filter((e) => serials.includes(e)) : [],
    ...signOff,
    photo: ev.photo,
    photoOverride: ev.photoOverride,
  };
  return {
    id,
    kind: 'transfer' as const,
    path: '/transfers',
    body,
    label: `${project}: ${count} bottle(s) → ${where}, taken by ${signOff.driverName}`,
  };
}

/** The scanned bottles, one card per batch: whose they are and where they are now. */
function BottleList({
  groups,
  lookup,
  onRemove,
  disabled,
  showActivation,
  onAddRemaining,
}: {
  groups: BatchGroup[];
  lookup: ReturnType<typeof buildLookup>;
  onRemove: (serialCode: string) => void;
  disabled: boolean;
  showActivation: boolean;
  onAddRemaining?: (g: BatchGroup) => void;
}) {
  if (groups.length === 0) {
    return <Text style={[type.caption, { textAlign: 'center' }]}>No bottles scanned yet.</Text>;
  }
  return (
    <View style={{ gap: space.md }}>
      {groups.map((g) => {
        const remaining = showActivation ? activationRemaining(g, lookup) : [];
        return (
          <Card key={g.batch.id}>
            <Text style={type.heading}>{g.batch.projectNumber}</Text>
            <Text style={type.caption}>
              {g.batch.clientName} · {g.batch.siteLocation} · PM {g.batch.projectManagerName}
            </Text>
            <View style={s.chips}>
              {g.bottles.map((b) => (
                <Pressable
                  key={b.pick.serialCode}
                  role="button"
                  aria-label={`${b.pick.serialCode}, tap to remove`}
                  disabled={disabled}
                  onPress={() => onRemove(b.pick.serialCode)}
                  style={[s.chip, b.pick.qrPayload ? s.chipScanned : s.chipOverridden]}
                >
                  <Text style={s.chipText}>
                    {b.pick.serialCode} · {b.cylinder.gasTypeName}
                  </Text>
                  <Text style={s.chipSub}>
                    {b.cylinder.activated ? whereIs(b.cylinder, lookup) : 'Not activated'} ✕
                  </Text>
                </Pressable>
              ))}
            </View>
            {remaining.length > 0 ? (
              <View style={{ gap: space.xs, marginTop: space.xs }}>
                <Text style={type.bodyStrong}>
                  {remaining.length} more to scan before this batch can be activated
                </Text>
                {onAddRemaining ? (
                  <OverrideButton
                    title={`Add the other ${remaining.length} without scanning`}
                    onPress={() => onAddRemaining(g)}
                    disabled={disabled}
                  />
                ) : null}
              </View>
            ) : null}
          </Card>
        );
      })}
      <Text style={type.caption}>Tap a bottle to take it off the list.</Text>
    </View>
  );
}

/** Where each batch's bottles are going — said before anyone signs. */
function PlanSummary({ submissions }: { submissions: PlannedSubmission[] }) {
  return (
    <Card>
      <Text style={type.heading}>
        {submissions.length === 1 ? 'One record' : `${submissions.length} records, one per batch`}
      </Text>
      {submissions.map((sub) => (
        <Text key={sub.batch.id} style={type.body}>
          {sub.batch.projectNumber} · {sub.cylinders.length} bottle(s)
          {sub.destination?.type === 'SITE'
            ? ` → ${sub.destination.siteLocation}`
            : sub.destination?.type === 'STORES'
              ? ' → Stores'
              : sub.action === 'RETURN'
                ? ' → supplier'
                : ' activated'}
        </Text>
      ))}
    </Card>
  );
}

/**
 * A project manager's way past a label the camera cannot read: type the serial. The
 * bottle goes on the list in amber and is recorded as an override, never as a scan.
 */
function AddUnscanned({
  lookup,
  picked,
  onAdd,
}: {
  lookup: ReturnType<typeof buildLookup>;
  picked: Set<string>;
  onAdd: (p: PickedBottle) => void;
}) {
  const [serial, setSerial] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const add = () => {
    const code = serial.trim().toUpperCase();
    if (!SERIAL_CODE_RE.test(code)) return setMessage('That is not a bottle serial.');
    if (picked.has(code)) return setMessage(`${code} is already on the list.`);
    if (!lookup.cylinders.has(code)) return setMessage(`${code} is not on record.`);
    onAdd({ serialCode: code, qrPayload: null, scannedAt: new Date().toISOString() });
    setSerial('');
    setMessage(null);
  };
  return (
    <Card>
      <Field
        label="Add a bottle without scanning (manager)"
        value={serial}
        onChangeText={setSerial}
        placeholder="e.g. NIT26-001"
        autoCapitalize="characters"
        autoCorrect={false}
      />
      <OverrideButton title="Add without scanning" onPress={add} disabled={!serial.trim()} />
      {message ? <Text style={base.hint}>{message}</Text> : null}
    </Card>
  );
}

const s = StyleSheet.create({
  actions: { gap: space.sm, marginTop: space.xs },
  action: {
    borderRadius: radius.md,
    borderWidth: 1,
    paddingVertical: space.md,
    paddingHorizontal: space.lg,
  },
  actionOn: { backgroundColor: colors.brand, borderColor: colors.brand },
  actionOff: { backgroundColor: colors.surface, borderColor: colors.borderStrong },
  actionDisabled: { opacity: 0.5 },
  actionText: { ...type.bodyStrong, color: colors.ink },
  actionTextOn: { ...type.bodyStrong, color: colors.onBrand },
  actionReason: { ...type.caption, marginTop: 2 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm - 2, marginTop: space.sm },
  chip: {
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.xs + 2,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  // Green = physically scanned. Amber = a project manager's word for it.
  chipScanned: { backgroundColor: colors.success, borderColor: colors.success },
  chipOverridden: { backgroundColor: colors.warning, borderColor: colors.warning },
  chipText: { fontFamily: 'monospace', fontSize: 12, color: colors.onBrand, fontWeight: '700' },
  chipSub: { fontSize: 11, color: colors.onBrand },
  done: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  link: { color: colors.brand, fontWeight: '700' },
});
