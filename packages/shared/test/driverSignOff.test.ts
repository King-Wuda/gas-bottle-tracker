import { describe, it, expect } from 'vitest';
import { createTransferRequestSchema } from '../src/schemas/transfer';
import { createReturnRequestSchema } from '../src/schemas/return';

/** The driver is required everywhere except a bypass, and even there all or nothing. */

const SIG = 'data:image/png;base64,' + 'A'.repeat(80);
const driver = {
  driverId: null,
  driverName: 'Sipho Dlamini',
  driverEmail: 'sipho@example.com',
  driverPhone: '082 555 0199',
};
const bypass = { occurredAt: '2026-12-01T10:00:00.000Z', reason: 'Truck left early' };
const base = {
  batchId: 'b1',
  clientRequestId: 'req-00000001',
  overrideSerials: ['NIT26-001'],
};
const transfer = (extra: Record<string, unknown>) =>
  createTransferRequestSchema.safeParse({
    ...base,
    destination: { type: 'STORES' },
    ...extra,
  });
const ret = (extra: Record<string, unknown>) =>
  createReturnRequestSchema.safeParse({ ...base, ...extra });
const paths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  (r.error?.issues ?? []).map((i) => i.path.join('.'));

describe('driver sign-off', () => {
  it('may be left out entirely on a bypass', () => {
    for (const parse of [transfer, ret]) {
      const r = parse({ bypass });
      expect(r.success).toBe(true);
      expect(r.data).toMatchObject({ driverName: null, driverEmail: null, driverPhone: null });
    }
  });

  it('is still accepted when given on a bypass', () => {
    expect(transfer({ bypass, ...driver }).success).toBe(true);
    expect(ret({ bypass, ...driver }).success).toBe(true);
  });

  it('is all or nothing on a bypass: each missing field is reported on its own path', () => {
    const r = transfer({ bypass, driverName: 'Sipho Dlamini' });
    expect(r.success).toBe(false);
    expect(paths(r)).toEqual(['driverEmail', 'driverPhone']);
    // A picked profile with no details copied is half a driver too.
    expect(ret({ bypass, driverId: 'drv1' }).success).toBe(false);
  });

  it('is required on a live transfer and a live return', () => {
    const live = { signaturePng: SIG, photoOverride: true };
    const t = transfer(live);
    expect(t.success).toBe(false);
    expect(paths(t)).toEqual(['driverName', 'driverEmail', 'driverPhone']);
    expect(ret(live).success).toBe(false);
    expect(transfer({ ...live, ...driver }).success).toBe(true);
    expect(ret({ ...live, ...driver }).success).toBe(true);
  });
});
