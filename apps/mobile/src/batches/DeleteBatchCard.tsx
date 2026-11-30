import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { describeImpact, groupsOf, maskToGroups, type BatchDto } from '@gct/shared';
import { ApiError, apiAdminBatchImpact, apiAdminDeleteBatch } from '../api/client';
import { Card, ErrorText, Field, Notice, styles } from '../ui/components';
import { colors } from '../ui/theme';

/**
 * Deleting ONE batch — for a batch booked in wrong that has to be redone.
 *
 * Unlike deleting a project, the project, the client and the client's sites all stay,
 * so the batch can simply be booked in again under the same job.
 *
 * Built as an in-page typed confirmation rather than `confirmByTyping`, because that
 * helper degrades to a plain OK/Cancel on Android (no `Alert.prompt` there) — and the
 * APK is the deliverable. Typing the project number here works the same on both.
 * As with every delete, the impact is fetched and shown first.
 */
export function DeleteBatchCard({ batch, onDeleted }: { batch: BatchDto; onDeleted: () => void }) {
  const [summary, setSummary] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = groupsOf(batch.projectNumber);
  const matches = typed.trim() === batch.projectNumber;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const { impact } = await apiAdminBatchImpact(batch.id);
      setSummary(describeImpact(impact) ?? 'this batch');
      setTyped('');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not check what this would delete.');
    } finally {
      setBusy(false);
    }
  };

  const destroy = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiAdminDeleteBatch(batch.id);
      onDeleted();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not delete this batch.');
      setBusy(false);
    }
  };

  return (
    <Card>
      <Text style={{ fontWeight: '700' }}>Delete this batch</Text>
      <Text style={styles.hint}>
        For a batch that was made wrong and has to be redone. Project {batch.projectNumber}, the
        client and their sites are kept.
      </Text>

      {summary ? (
        <View style={{ gap: 8, marginTop: 6 }}>
          <Notice tone="danger" title={`Deleting this batch destroys ${summary}.`}>
            Its QR labels stop working, and every transfer, return and photo recorded against it
            goes too. This cannot be undone.
          </Notice>
          <Field
            label={`Type ${batch.projectNumber} to confirm`}
            value={typed}
            onChangeText={(t) => setTyped(groups ? maskToGroups(t, groups) : t)}
            placeholder={batch.projectNumber}
            keyboardType={groups ? 'number-pad' : 'default'}
            inputMode={groups ? 'numeric' : 'text'}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <View style={{ flexDirection: 'row', gap: 18, alignItems: 'center' }}>
            <Pressable
              role="button"
              disabled={!matches || busy}
              onPress={() => void destroy()}
              style={{ paddingVertical: 10 }}
            >
              <Text style={{ color: matches ? colors.danger : colors.inkFaint, fontWeight: '700' }}>
                {busy ? 'Deleting…' : 'Delete permanently'}
              </Text>
            </Pressable>
            <Pressable
              role="button"
              onPress={() => setSummary(null)}
              style={{ paddingVertical: 10 }}
            >
              <Text style={{ color: colors.brand, fontWeight: '600' }}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Pressable
          role="button"
          disabled={busy}
          onPress={() => void start()}
          style={{ paddingVertical: 10 }}
        >
          <Text style={{ color: colors.danger, fontWeight: '600' }}>
            {busy ? 'Checking…' : 'Delete this batch…'}
          </Text>
        </Pressable>
      )}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
