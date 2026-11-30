import { Text, View } from 'react-native';
import { Redirect, useRouter } from 'expo-router';
import {
  formatBatchDate,
  INITIAL_DELIVERY_POINT_LABELS,
  type InitialDeliveryPoint,
} from '@gct/shared';
import { useNewFlow } from '../../src/new/NewFlowContext';
import { ResendEmailButton } from '../../src/batches/ResendEmailButton';
import {
  Card,
  PrimaryButton,
  ScreenScroll,
  SecondaryButton,
  styles,
} from '../../src/ui/components';
import { colors } from '../../src/ui/theme';

export default function Confirm() {
  const router = useRouter();
  const { result, target, reset } = useNewFlow();

  if (!result) return <Redirect href="/new" />;

  const { batch, serials } = result;

  const done = () => {
    // Navigate first: reset() clears `result`, and if this screen renders once more
    // before the /new stack unmounts, the guard above would redirect back to /new.
    router.replace('/');
    reset();
  };

  return (
    <ScreenScroll>
      <Text style={{ fontSize: 16, fontWeight: '700' }}>Batch created</Text>
      <Text style={{ opacity: 0.7 }}>
        {target?.projectNumber ?? batch.projectNumber} · {target?.siteName ?? batch.siteName}. One
        printable QR sheet covering all {batch.quantity} cylinder(s) has been emailed to the project
        manager.
      </Text>

      <Card>
        <Text style={{ fontWeight: '700' }}>
          {batch.quantity} cylinder(s) across {batch.lines.length} line
          {batch.lines.length === 1 ? '' : 's'}
        </Text>
        <Text style={styles.hint}>Created {formatBatchDate(batch.createdAt)}</Text>

        <View style={{ gap: 4, marginTop: 8 }}>
          {batch.lines.map((l) => (
            <Text key={l.id}>
              <Text style={{ fontWeight: '700' }}>
                {l.quantity} × {l.gasTypeName}
              </Text>
              <Text style={{ opacity: 0.7 }}>
                {'  '}
                {l.supplierName} · to{' '}
                {INITIAL_DELIVERY_POINT_LABELS[l.initialDeliveryPoint as InitialDeliveryPoint] ??
                  l.initialDeliveryPoint}
              </Text>
            </Text>
          ))}
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {serials.map((s) => (
            <Text
              key={s}
              style={{
                fontFamily: 'monospace',
                fontSize: 12,
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: 6,
                backgroundColor: colors.sunken,
              }}
            >
              {s}
            </Text>
          ))}
        </View>

        <View style={{ marginTop: 10, gap: 6 }}>
          <Text style={styles.hint}>Sent to {batch.projectManagerEmail}</Text>
          <ResendEmailButton
            batchId={batch.id}
            lastEmailSentAt={batch.lastEmailSentAt}
            resendCount={batch.resendCount}
            recipient={batch.projectManagerEmail}
          />
          {/* This screen lives in memory, so a browser refresh loses it. The batch
              detail view is addressable by id, re-reads lastEmailSentAt from the
              server, and resumes the same countdown — so the resend is never
              stranded behind a refresh. */}
          <SecondaryButton
            title="Open batch details"
            onPress={() =>
              router.push({ pathname: '/history/batch/[id]', params: { id: batch.id } })
            }
          />
        </View>
      </Card>

      {/* The next physical step, offered where the operator already is. Nothing in
          this batch can move until it has been activated — a transfer or return of a
          batch not yet activated is refused — so burying it would leave a batch
          created and then stuck. Activation happens on Scan bottles. */}
      <PrimaryButton
        title="Activate this batch now"
        onPress={() => {
          router.replace('/scan');
          reset();
        }}
      />
      <Text style={[styles.hint, { textAlign: 'center' }]}>
        Each label on the sheet is printed with this batch&apos;s details. Stick a label on every
        bottle, then scan them all on Scan bottles and choose Activate — this batch cannot be
        transferred or returned until you have.
      </Text>

      <SecondaryButton title="Done — activate later" onPress={done} />
    </ScreenScroll>
  );
}
