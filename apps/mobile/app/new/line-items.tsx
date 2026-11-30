import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Redirect, useRouter } from 'expo-router';
import {
  INITIAL_DELIVERY_POINT_LABELS,
  MAX_BATCH_CYLINDERS,
  type GasTypeDto,
  type InitialDeliveryPoint,
  type SupplierDto,
} from '@gct/shared';
import {
  ApiError,
  apiCreateBatch,
  apiGasTypes,
  apiListBatches,
  apiSuppliers,
} from '../../src/api/client';
import { useNewFlow } from '../../src/new/NewFlowContext';
import {
  Card,
  ErrorText,
  Field,
  LoadingState,
  PrimaryButton,
  ScreenScroll,
  styles,
} from '../../src/ui/components';
import { SegmentedToggle, Select } from '../../src/ui/controls';
import { space, type } from '../../src/ui/theme';

const DELIVERY_POINTS: { value: InitialDeliveryPoint; label: string }[] = [
  { value: 'STORES', label: INITIAL_DELIVERY_POINT_LABELS.STORES },
  { value: 'SITE', label: INITIAL_DELIVERY_POINT_LABELS.SITE },
];

/** One gas's row: how many, from whom, delivered where. Blank quantity = not in it. */
interface Row {
  quantity: string;
  supplierId: string | null;
  deliveryPoint: InitialDeliveryPoint;
}

/**
 * Every gas on one screen.
 *
 * It used to be one line at a time — choose a gas, choose its supplier, choose where it
 * was delivered, type the quantity, Add line, repeat. Now every gas is listed with a
 * quantity box; typing a number is what puts a gas in the batch. The supplier is
 * filled in for you — the only one when a gas has one, otherwise whoever supplied it
 * last — and the delivery point starts on Stores, where almost everything arrives.
 */
export default function LineItems() {
  const router = useRouter();
  const flow = useNewFlow();

  const [gasTypes, setGasTypes] = useState<GasTypeDto[]>([]);
  const [suppliers, setSuppliers] = useState<Record<string, SupplierDto[]>>({});
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { gasTypes: all } = await apiGasTypes();
        const gases = all.filter((g) => g.active);
        // Suppliers per gas, and the most recent batches to remember who supplied
        // what last. The history is a nicety: without it the supplier is just blank.
        const [supplierResults, recent] = await Promise.all([
          Promise.allSettled(gases.map((g) => apiSuppliers(g.id))),
          apiListBatches({ status: 'all', scope: 'history' }).catch(() => null),
        ]);
        if (!live) return;
        const byGas: Record<string, SupplierDto[]> = {};
        gases.forEach((g, i) => {
          const r = supplierResults[i];
          byGas[g.id] = r?.status === 'fulfilled' ? r.value.suppliers.filter((s) => s.active) : [];
        });
        const lastUsed = new Map<string, string>();
        for (const b of recent?.batches ?? []) {
          for (const l of b.lines) {
            if (l.supplierId && !lastUsed.has(l.gasTypeId)) lastUsed.set(l.gasTypeId, l.supplierId);
          }
        }
        const initial: Record<string, Row> = {};
        for (const g of gases) {
          const options = byGas[g.id] ?? [];
          const remembered = lastUsed.get(g.id);
          initial[g.id] = {
            quantity: '',
            supplierId:
              options.length === 1
                ? options[0]!.id
                : remembered && options.some((s) => s.id === remembered)
                  ? remembered
                  : null,
            deliveryPoint: 'STORES',
          };
        }
        setGasTypes(gases);
        setSuppliers(byGas);
        setRows(initial);
      } catch (e) {
        if (live) setLoadError(e instanceof ApiError ? e.message : 'Could not load the gases.');
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const setRow = (gasTypeId: string, patch: Partial<Row>) =>
    setRows((prev) => ({ ...prev, [gasTypeId]: { ...prev[gasTypeId]!, ...patch } }));

  const chosen = useMemo(
    () =>
      gasTypes
        .map((g) => ({
          gas: g,
          row: rows[g.id],
          qty: Number.parseInt(rows[g.id]?.quantity ?? '', 10),
        }))
        .filter((x) => x.row && Number.isInteger(x.qty) && x.qty > 0),
    [gasTypes, rows],
  );
  const total = chosen.reduce((n, x) => n + x.qty, 0);
  const missingSupplier = chosen.find((x) => !x.row!.supplierId);

  if (!flow.target) return <Redirect href="/new" />;
  const target = flow.target;

  const blocker =
    chosen.length === 0
      ? 'Type a quantity for at least one gas'
      : missingSupplier
        ? `Choose a supplier for ${missingSupplier.gas.name}`
        : total > MAX_BATCH_CYLINDERS
          ? `At most ${MAX_BATCH_CYLINDERS} bottles in one batch`
          : null;

  /** ONE batch, from every gas with a quantity — written whole or not at all. */
  const submit = async () => {
    if (blocker || !flow.clientRequestId) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await apiCreateBatch({
        projectId: target.projectId,
        siteId: target.siteId,
        clientRequestId: flow.clientRequestId,
        ...(target.projectManagerId ? { projectManagerId: target.projectManagerId } : {}),
        lines: chosen.map((x) => ({
          gasTypeId: x.gas.id,
          supplierId: x.row!.supplierId!,
          quantity: x.qty,
          initialDeliveryPoint: x.row!.deliveryPoint,
        })),
      });
      flow.setResult(res);
      router.replace('/new/confirm');
    } catch (e) {
      setSubmitError(
        e instanceof ApiError
          ? `${e.message} Nothing was created — tap Create batch to try again.`
          : 'Could not reach the server. Nothing was created — tap Create batch to try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ScreenScroll>
      <Text style={styles.hint}>
        {target.projectNumber} · {target.siteName}
      </Text>
      <Text style={type.caption}>Type how many of each gas arrived. Leave the rest blank.</Text>

      {loading ? (
        <LoadingState label="Loading gases…" />
      ) : loadError ? (
        <ErrorText>{loadError}</ErrorText>
      ) : (
        gasTypes.map((g) => {
          const row = rows[g.id];
          if (!row) return null;
          const qty = Number.parseInt(row.quantity, 10);
          const inBatch = Number.isInteger(qty) && qty > 0;
          const options = suppliers[g.id] ?? [];
          return (
            <Card key={g.id}>
              <View style={s.head}>
                <Text style={[type.heading, s.gas]}>{g.name}</Text>
                <View style={s.qty}>
                  <Field
                    label="Quantity"
                    keyboardType="number-pad"
                    inputMode="numeric"
                    value={row.quantity}
                    onChangeText={(t) => setRow(g.id, { quantity: t.replace(/[^0-9]/g, '') })}
                    placeholder="0"
                    editable={!submitting}
                  />
                </View>
              </View>
              {inBatch ? (
                <>
                  {options.length === 1 ? (
                    <Text style={styles.hint}>Supplier: {options[0]!.name}</Text>
                  ) : (
                    <Select
                      label="Supplier"
                      placeholder={
                        options.length === 0 ? 'No supplier offers this gas' : 'Choose a supplier'
                      }
                      options={options.map((o) => ({ value: o.id, label: o.name }))}
                      value={row.supplierId}
                      onChange={(v) => setRow(g.id, { supplierId: v })}
                      disabled={submitting || options.length === 0}
                    />
                  )}
                  <SegmentedToggle
                    label="Delivered to"
                    options={DELIVERY_POINTS}
                    value={row.deliveryPoint}
                    onChange={(v) => setRow(g.id, { deliveryPoint: v })}
                    disabled={submitting}
                  />
                </>
              ) : null}
            </Card>
          );
        })
      )}

      <ErrorText>{submitError}</ErrorText>
      <PrimaryButton
        title={blocker ?? `Create batch (${total} bottle${total === 1 ? '' : 's'})`}
        onPress={() => void submit()}
        disabled={!!blocker || submitting}
        busy={submitting}
      />
    </ScreenScroll>
  );
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'flex-end', gap: space.md },
  gas: { flex: 1, paddingBottom: space.md },
  qty: { width: 110 },
});
