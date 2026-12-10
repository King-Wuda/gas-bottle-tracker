import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import type {
  CreateInitializationResponse,
  CreateReturnResponse,
  CreateTransferResponse,
  ScanRejection,
} from '@gct/shared';
import { getStore, type OutboxRecord } from '../../src/db';
import { useSync } from '../../src/sync/SyncContext';
import {
  Card,
  Notice,
  PrimaryButton,
  ScreenScroll,
  SecondaryButton,
  styles,
} from '../../src/ui/components';
import { CheckIcon } from '../../src/ui/icons';
import { colors, space, type } from '../../src/ui/theme';

interface RejectionEnvelope {
  status: number;
  code: string;
  message: string;
  details?: { rejected?: ScanRejection[] };
}

/**
 * What became of a Scan bottles submission — one line per batch, because that is how
 * the server records it. Each is its own outbox row, so one batch can be accepted
 * while another is still queued or was refused.
 */
export default function ScanResult() {
  const router = useRouter();
  const { ids, from } = useLocalSearchParams<{ ids?: string; from?: string }>();
  /** Bypass lands here too: it queues the same rows, but has no photo and no scanner. */
  const bypass = from === 'bypass';
  const { sync, syncing, online } = useSync();
  const [rows, setRows] = useState<OutboxRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const store = await getStore();
    const list = (ids ?? '').split(',').filter(Boolean);
    const found = await Promise.all(list.map((id) => store.getOutbox(id)));
    setRows(found.filter((r): r is OutboxRecord => r !== null));
    setLoading(false);
  }, [ids]);

  useEffect(() => {
    void load();
  }, [load, syncing]);

  if (loading) {
    return (
      <ScreenScroll>
        <ActivityIndicator />
      </ScreenScroll>
    );
  }

  const pending = rows.filter((r) => r.status === 'pending').length;
  const refused = rows.filter((r) => r.status === 'rejected').length;

  return (
    <ScreenScroll>
      {rows.length > 0 && pending === 0 && refused === 0 ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
          <CheckIcon size={24} />
          <Text style={type.title}>Done</Text>
        </View>
      ) : null}
      {pending > 0 ? (
        <Notice tone="neutral" title={`${pending} waiting to send`}>
          {online
            ? 'Sending…'
            : 'Saved on this phone and sent automatically when signal returns — you can close the app.'}
        </Notice>
      ) : null}
      {refused > 0 ? (
        <Notice tone="danger" title={`${refused} not accepted`}>
          See below. Refused submissions also wait in the queue on the dashboard.
        </Notice>
      ) : null}

      {rows.map((row) => (
        <Card key={row.id}>
          <Text style={type.bodyStrong}>{row.label}</Text>
          {row.status === 'done' ? <Accepted row={row} /> : null}
          {row.status === 'pending' ? (
            <Text style={styles.hint}>
              Queued{row.lastError ? ` — last attempt: ${row.lastError}` : ''}
            </Text>
          ) : null}
          {row.status === 'rejected' ? <Refused result={row.result} /> : null}
        </Card>
      ))}

      {pending > 0 ? (
        <SecondaryButton
          title={syncing ? 'Sending…' : 'Retry now'}
          onPress={() => void sync()}
          disabled={syncing}
        />
      ) : null}
      <Text style={styles.hint}>
        The project manager and the stores managers are emailed each one
        {bypass ? ', marked as a bypass.' : ', with the photo.'}
      </Text>
      {bypass ? (
        <PrimaryButton title="Record another bypass" onPress={() => router.replace('/bypass')} />
      ) : (
        <PrimaryButton title="Scan more bottles" onPress={() => router.replace('/scan')} />
      )}
      <SecondaryButton title="Back to dashboard" onPress={() => router.replace('/')} />
    </ScreenScroll>
  );
}

function Accepted({ row }: { row: OutboxRecord }) {
  if (!row.result) return <Text style={{ color: colors.success }}>Accepted.</Text>;
  const { moved, rejected } = summarise(row.kind, row.result);
  return (
    <>
      <Text style={{ color: colors.success, fontWeight: '700' }}>
        Accepted · {moved} bottle(s) recorded
      </Text>
      {rejected.length > 0 ? <RejectionList rejected={rejected} /> : null}
    </>
  );
}

/** How many bottles the server recorded, and any it turned away, by submission kind. */
function summarise(
  kind: OutboxRecord['kind'],
  result: string,
): { moved: number; rejected: ScanRejection[] } {
  if (kind === 'transfer') {
    const body = JSON.parse(result) as CreateTransferResponse;
    return { moved: body.transfer.movedSerials.length, rejected: body.rejected };
  }
  if (kind === 'return') {
    const body = JSON.parse(result) as CreateReturnResponse;
    return { moved: body.returnRecord.returnedSerials.length, rejected: body.rejected };
  }
  const body = JSON.parse(result) as CreateInitializationResponse;
  return { moved: body.initialization.initializedSerials.length, rejected: body.rejected };
}

function Refused({ result }: { result: string | null }) {
  const body = result ? (JSON.parse(result) as RejectionEnvelope) : null;
  return (
    <>
      <Text style={{ color: colors.danger, fontWeight: '700' }}>
        Not accepted — {body?.message ?? 'the server refused it'}
      </Text>
      {body?.details?.rejected?.length ? <RejectionList rejected={body.details.rejected} /> : null}
    </>
  );
}

function RejectionList({ rejected }: { rejected: ScanRejection[] }) {
  return (
    <View style={{ marginTop: space.xs }}>
      {rejected.map((r) => (
        <Text key={`${r.serialCode}-${r.code}`} style={styles.hint}>
          {r.serialCode}: {r.message}
        </Text>
      ))}
    </View>
  );
}
