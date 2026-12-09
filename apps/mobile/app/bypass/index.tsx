import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Redirect, useRouter } from 'expo-router';
import { canOverrideEvidence } from '@gct/shared';
import { useAuth } from '../../src/auth/AuthContext';
import { batchCylinders } from '../../src/bypass/plan';
import { useScanIndex } from '../../src/scan/useScanIndex';
import {
  Card,
  EmptyState,
  ErrorState,
  Field,
  LoadingState,
  Notice,
  Pill,
  ScreenScroll,
} from '../../src/ui/components';
import { ChevronIcon } from '../../src/ui/icons';
import { space, type } from '../../src/ui/theme';

/**
 * Bypass — pick the batch whose bottles moved without being scanned.
 *
 * Works from the scan index the phone already holds, so it can be done with no
 * signal, the same as Scan bottles. Only managers get here: a bypass is nothing but
 * an override (`canOverrideEvidence`), and the server refuses anyone else.
 */
export default function BypassBatches() {
  const router = useRouter();
  const { user } = useAuth();
  const { index, lookup, loading, error, refresh } = useScanIndex();
  const [q, setQ] = useState('');

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (index?.batches ?? [])
      .filter(
        (b) =>
          !needle ||
          [b.projectNumber, b.clientName, b.siteLocation, b.projectManagerName, b.contents]
            .join(' ')
            .toLowerCase()
            .includes(needle),
      )
      .map((b) => {
        const cylinders = batchCylinders(lookup, b.id);
        return {
          batch: b,
          activated: cylinders.filter((c) => c.activated).length,
          inStores: cylinders.filter((c) => c.activated && c.currentSiteId === null).length,
          onSite: cylinders.filter((c) => c.activated && c.currentSiteId !== null).length,
        };
      })
      .sort((a, b) => b.batch.projectNumber.localeCompare(a.batch.projectNumber));
  }, [index, lookup, q]);

  if (!user) return <Redirect href="/login" />;
  if (!canOverrideEvidence(user.role, 'transfer')) return <Redirect href="/" />;
  if (loading && !index) return <LoadingState label="Loading batches…" />;
  if (!index) {
    return (
      <ScreenScroll>
        <ErrorState
          message={error ?? 'The bottle list has not been downloaded to this phone yet.'}
          onRetry={() => void refresh()}
        />
      </ScreenScroll>
    );
  }

  return (
    <ScreenScroll>
      <Notice tone="warning" title="For moves that were not scanned">
        When bottles went to site, came back to stores or went back to the supplier without being
        scanned, record it here afterwards: open the batch, tick the bottles, and say when it
        happened and why. It is recorded as a manager&apos;s override, not as a scan.
      </Notice>

      <Field
        label="Find a batch"
        value={q}
        onChangeText={setQ}
        placeholder="Project number, client, site or project manager"
        autoCorrect={false}
      />

      {rows.length === 0 ? (
        <EmptyState
          title="No batches"
          hint={q ? 'Nothing matches that.' : 'No batch has bottles in rotation.'}
        />
      ) : null}

      {rows.map(({ batch, activated, inStores, onSite }) => (
        <Card
          key={batch.id}
          onPress={activated > 0 ? () => router.push(`/bypass/${batch.id}`) : undefined}
        >
          <View style={s.row}>
            <View style={s.copy}>
              <Text style={type.bodyStrong}>{batch.projectNumber}</Text>
              <Text style={type.body}>
                {batch.clientName} · {batch.siteLocation}
              </Text>
              <Text style={type.caption}>{batch.contents}</Text>
              <View style={s.pills}>
                {activated > 0 ? (
                  <>
                    <Pill label={`${inStores} in stores`} />
                    <Pill label={`${onSite} on site`} />
                  </>
                ) : (
                  <Pill label="Not activated yet — activate it in Scan bottles" tone="warning" />
                )}
              </View>
            </View>
            {activated > 0 ? <ChevronIcon size={20} /> : null}
          </View>
        </Card>
      ))}
    </ScreenScroll>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  copy: { flex: 1, gap: space.xs },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.xs },
});
