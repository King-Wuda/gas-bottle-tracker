import type {
  Bypass,
  CapturedPhoto,
  CreateInitializationRequest,
  CreateReturnRequest,
  CreateTransferRequest,
} from '@gct/shared';
import { cagesPayload, gasesIn } from '../stores/dropOff';
import type { PlannedSubmission } from './session';

/**
 * Turning a planned submission (`planSubmissions`) into the outbox row it is queued as.
 *
 * Shared by Scan bottles and Bypass: a bypass is the same `POST /transfers` or
 * `POST /returns`, with every bottle in `overrideSerials`, `bypass` set, and no
 * signature or photo — so it goes through exactly the same request shape, outbox and
 * server rules as a live one rather than a parallel path that could drift.
 */

/** The driver half of a transfer or a return. `signaturePng` null only on a bypass. */
export interface DriverSignOffFields {
  driverId: string | null;
  /** All three null together only on a bypass whose driver is not known. */
  driverName: string | null;
  driverEmail: string | null;
  driverPhone: string | null;
  signaturePng: string | null;
}

/** The request each planned submission becomes, and the outbox row it is queued as. */
export function buildMutation(
  id: string,
  sub: PlannedSubmission,
  ev: {
    cages: Record<string, number>;
    empties: string[];
    photo: CapturedPhoto | null;
    photoOverride: boolean;
    signOff: DriverSignOffFields | null;
    /** Set on a bypass: recorded after the fact, every bottle in `overrides`. */
    bypass: Bypass | null;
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
  /** On the sync queue's row, so a bypass waiting to send reads as one. */
  const tag = ev.bypass ? ' (bypass)' : '';
  if (sub.action === 'RETURN') {
    const body: CreateReturnRequest = {
      batchId: sub.batch.id,
      clientRequestId: id,
      scans: sub.scans,
      overrideSerials: sub.overrides,
      ...signOff,
      photo: ev.photo,
      photoOverride: ev.photoOverride,
      bypass: ev.bypass,
    };
    return {
      id,
      kind: 'return' as const,
      path: '/returns',
      body,
      label: `${project}: ${count} bottle(s) returned to supplier${signOff.driverName ? ` by ${signOff.driverName}` : ''}${tag}`,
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
    bypass: ev.bypass,
  };
  return {
    id,
    kind: 'transfer' as const,
    path: '/transfers',
    body,
    label: `${project}: ${count} bottle(s) → ${where}${signOff.driverName ? `, taken by ${signOff.driverName}` : ''}${tag}`,
  };
}
