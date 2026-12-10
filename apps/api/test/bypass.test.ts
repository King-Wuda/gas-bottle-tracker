import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ScanInput } from '@gct/shared';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { processPendingEmails } from '../src/services/emailWorker.js';
import { qrPayloadFor } from '../src/services/qr.js';
import { readFileAt } from '../src/services/storage.js';
import {
  bearer,
  DEMO,
  initializeBatch,
  loginAs,
  makeProjectManager,
  resetDb,
  supplierForGas,
  testSignOff,
  uniqueProjectNumber,
} from './helpers.js';

/**
 * Bypass: a transfer or a return that happened without scanning, recorded after the
 * fact by a manager who picks the bottles from the batch. It is an ordinary
 * `POST /transfers` / `POST /returns` with every bottle in `overrideSerials` and
 * `bypass` set — no photo, no signature, a time and a reason.
 */

let app: FastifyInstance;
let techToken: string;
let storesToken: string;
let adminToken: string;
let projectId: string;
let siteA: string;
let siteB: string;
let nitrogenId: string;
let supplierId: string;

beforeAll(async () => {
  await resetDb();
  app = await buildApp();
  await app.ready();
  techToken = await loginAs(app, DEMO.technician);
  storesToken = await loginAs(app, DEMO.stores);
  adminToken = await loginAs(app, DEMO.admin);

  const created = await app.inject({
    method: 'POST',
    url: '/projects',
    headers: bearer(techToken),
    payload: {
      projectNumber: uniqueProjectNumber(),
      projectManagerId: (await makeProjectManager('Bypass PM')).id,
      clientName: 'Bypass Client',
      location: 'Durban',
    },
  });
  projectId = created.json().project.id;
  siteA = created.json().project.sites[0].id;
  const second = await app.inject({
    method: 'POST',
    url: `/projects/${projectId}/sites`,
    headers: bearer(techToken),
    payload: { location: 'Delmas' },
  });
  siteB = second.json().site.id;

  const gt = await app.inject({ method: 'GET', url: '/gas-types', headers: bearer(techToken) });
  nitrogenId = gt.json().gasTypes.find((g: { name: string }) => g.name === 'Nitrogen').id;
  supplierId = await supplierForGas(nitrogenId);
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function makeBatch(quantity: number): Promise<{ batchId: string; serials: string[] }> {
  const res = await app.inject({
    method: 'POST',
    url: '/batches',
    headers: bearer(techToken),
    payload: {
      projectId,
      siteId: siteA,
      clientRequestId: randomUUID(),
      lines: [{ gasTypeId: nitrogenId, supplierId, quantity, initialDeliveryPoint: 'STORES' }],
    },
  });
  if (res.statusCode !== 201) throw new Error(`makeBatch failed: ${res.statusCode} ${res.body}`);
  const batchId = res.json().batch.id as string;
  const serials = res.json().serials as string[];
  await initializeBatch(app, techToken, batchId, serials);
  return { batchId, serials };
}

const scan = (serialCode: string): ScanInput => ({
  serialCode,
  qrPayload: qrPayloadFor(serialCode),
  scannedAt: new Date().toISOString(),
});

/**
 * A moment after the test's batch was booked in. Not "an hour ago": every batch here
 * was created a few milliseconds earlier, and a bypass may not predate its batch.
 */
const earlier = () => new Date(Date.now() - 1);

/** The driver, but no signature: nobody is there to sign after the fact. */
const driverOnly = () => ({ ...testSignOff(), signaturePng: null });

/** No driver at all: nobody remembers who drove. Allowed on a bypass only. */
const noDriver = {
  driverId: null,
  driverName: null,
  driverEmail: null,
  driverPhone: null,
  signaturePng: null,
};

function bypassTransfer(
  token: string,
  batchId: string,
  serials: string[],
  extra: Record<string, unknown> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/transfers',
    headers: bearer(token),
    payload: {
      ...driverOnly(),
      batchId,
      clientRequestId: randomUUID(),
      destination: { type: 'SITE', siteId: siteB },
      scans: [],
      overrideSerials: serials,
      photo: null,
      bypass: { occurredAt: earlier().toISOString(), reason: 'Truck left before scanning' },
      ...extra,
    },
  });
}

describe('bypass — a transfer recorded after the fact', () => {
  it('moves the picked bottles with no photo or signature, stamped when it happened', async () => {
    const { batchId, serials } = await makeBatch(3);
    const occurredAt = earlier();

    const res = await bypassTransfer(storesToken, batchId, serials.slice(0, 2), {
      bypass: { occurredAt: occurredAt.toISOString(), reason: 'Truck left before scanning' },
    });
    expect(res.statusCode).toBe(201);
    const transfer = res.json().transfer;
    expect(transfer.movedSerials.sort()).toEqual(serials.slice(0, 2).sort());
    expect(transfer.overriddenSerials.sort()).toEqual(serials.slice(0, 2).sort());
    expect(transfer.bypass).toEqual({
      occurredAt: occurredAt.toISOString(),
      reason: 'Truck left before scanning',
    });
    // No photo to take after the fact — recorded as waived, not as missing.
    expect(transfer.photo).toBeNull();
    expect(transfer.photoOverridden).toBe(true);

    const row = await prisma.transfer.findUniqueOrThrow({ where: { id: transfer.id } });
    expect(row.signaturePath).toBeNull();
    expect(row.driverName).toBe('Sipho Ndlovu');

    // The trail says WHEN it happened, not when it was typed in, and that it was not seen.
    const events = await prisma.movementEvent.findMany({ where: { transferId: transfer.id } });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.overridden)).toBe(true);
    expect(events.every((e) => e.deviceAt.getTime() === occurredAt.getTime())).toBe(true);

    const moved = await prisma.cylinder.findMany({ where: { serialCode: { in: serials } } });
    expect(moved.filter((c) => c.currentSiteId === siteB)).toHaveLength(2);

    // The project manager is told it was a bypass, and why.
    const email = await prisma.outboundEmail.findFirstOrThrow({
      where: { type: 'TRANSFER_NOTICE', payload: { path: ['transferId'], equals: transfer.id } },
    });
    expect(email.subject).toContain('bypass');
    expect(email.bodyText).toContain('BYPASS');
    expect(email.bodyText).toContain('Truck left before scanning');
  });

  it('is open to a project manager too', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(adminToken, batchId, serials);
    expect(res.statusCode).toBe(201);
  });

  it('is refused to a technician, even with real scans', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(techToken, batchId, [], { scans: [scan(serials[0]!)] });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BYPASS_FORBIDDEN');
  });

  it('refuses a time in the future, or before the batch was booked in', async () => {
    const { batchId, serials } = await makeBatch(1);
    const future = await bypassTransfer(storesToken, batchId, serials, {
      bypass: { occurredAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), reason: 'x y z' },
    });
    expect(future.statusCode).toBe(400);
    expect(future.json().error.code).toBe('INVALID_OCCURRED_AT');

    const tooEarly = await bypassTransfer(storesToken, batchId, serials, {
      bypass: { occurredAt: '2020-01-01T00:00:00.000Z', reason: 'x y z' },
    });
    expect(tooEarly.statusCode).toBe(400);
    expect(tooEarly.json().error.code).toBe('INVALID_OCCURRED_AT');

    // Nothing moved on either.
    const c = await prisma.cylinder.findUniqueOrThrow({ where: { serialCode: serials[0]! } });
    expect(c.currentSiteId).toBeNull();
  });

  it('is judged by DAY: the day before booking-in is refused, earlier that same day is moved up', async () => {
    // A bypass is entered with a date, not a time, and the app sends midday for an
    // earlier day — which can be before the batch was booked in on that same day.
    const { batchId, serials } = await makeBatch(2);
    const { createdAt } = await prisma.batch.findUniqueOrThrow({ where: { id: batchId } });

    const dayBefore = await bypassTransfer(storesToken, batchId, [serials[0]!], {
      bypass: {
        occurredAt: new Date(createdAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        reason: 'Left the day before',
      },
    });
    expect(dayBefore.statusCode).toBe(400);
    expect(dayBefore.json().error.code).toBe('INVALID_OCCURRED_AT');

    const sameDay = await bypassTransfer(storesToken, batchId, [serials[1]!], {
      bypass: {
        occurredAt: new Date(createdAt.getTime() - 1).toISOString(),
        reason: 'Left the same morning',
      },
    });
    expect(sameDay.statusCode).toBe(201);
    // Never before the bottle existed on record.
    expect(sameDay.json().transfer.bypass.occurredAt).toBe(createdAt.toISOString());
    const event = await prisma.movementEvent.findFirstOrThrow({
      where: { transferId: sameDay.json().transfer.id },
    });
    expect(event.deviceAt.getTime()).toBe(createdAt.getTime());
  });

  it('needs a reason', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, serials, {
      bypass: { occurredAt: earlier().toISOString(), reason: ' ' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('still requires a signature and a photo on a live transfer', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, [], {
      scans: [scan(serials[0]!)],
      bypass: null,
      photo: null,
    });
    expect(res.statusCode).toBe(400);
  });

  it('may leave the driver out, and the notice says it was not recorded', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, serials, noDriver);
    expect(res.statusCode).toBe(201);
    const transfer = res.json().transfer;
    expect(transfer.driverName).toBeNull();
    expect(transfer.driverEmail).toBeNull();
    expect(transfer.driverPhone).toBeNull();

    const notice = await prisma.outboundEmail.findFirstOrThrow({
      where: { type: 'TRANSFER_NOTICE', payload: { path: ['transferId'], equals: transfer.id } },
    });
    expect(notice.bodyText).toContain('Driver:       not recorded');
    expect(notice.bodyText).not.toContain('Name:       —');

    // An omitted driver is the same as an explicit null.
    const { batchId: b2, serials: s2 } = await makeBatch(1);
    const omitted = await app.inject({
      method: 'POST',
      url: '/transfers',
      headers: bearer(storesToken),
      payload: {
        batchId: b2,
        clientRequestId: randomUUID(),
        destination: { type: 'SITE', siteId: siteB },
        overrideSerials: s2,
        bypass: { occurredAt: earlier().toISOString(), reason: 'Truck left before scanning' },
      },
    });
    expect(omitted.statusCode).toBe(201);
  });

  it('refuses half a driver, even on a bypass', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, serials, {
      ...noDriver,
      driverName: 'Sipho Dlamini',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('email address');
  });

  it('still requires the driver on a live transfer', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, [], {
      ...testSignOff(),
      ...noDriver,
      scans: [scan(serials[0]!)],
      signaturePng: testSignOff().signaturePng,
      photoOverride: true,
      bypass: null,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('driver’s name');
  });

  it('shows in History with when it happened and why', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await bypassTransfer(storesToken, batchId, serials);
    expect(res.statusCode).toBe(201);

    const feed = await app.inject({
      method: 'GET',
      url: `/history?batchId=${batchId}&kind=TRANSFER`,
      headers: bearer(storesToken),
    });
    expect(feed.statusCode).toBe(200);
    const [event] = feed.json().events;
    expect(event.bypass).toMatchObject({ reason: 'Truck left before scanning' });
    expect(event.detail).toContain('Bypass');
  });
});

describe('bypass — a return recorded after the fact', () => {
  it('returns the picked bottles unsigned, and the delivery note still renders', async () => {
    const { batchId, serials } = await makeBatch(2);
    const occurredAt = earlier();

    const res = await app.inject({
      method: 'POST',
      url: '/returns',
      headers: bearer(storesToken),
      payload: {
        ...driverOnly(),
        batchId,
        clientRequestId: randomUUID(),
        scans: [],
        overrideSerials: [serials[0]!],
        photo: null,
        bypass: { occurredAt: occurredAt.toISOString(), reason: 'Supplier collected at night' },
      },
    });
    expect(res.statusCode).toBe(201);
    const record = res.json().returnRecord;
    expect(record.returnedSerials).toEqual([serials[0]!]);
    expect(record.bypass).toMatchObject({ reason: 'Supplier collected at night' });
    expect(record.photoOverridden).toBe(true);

    const row = await prisma.returnRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(row.signaturePath).toBeNull();
    const event = await prisma.movementEvent.findFirstOrThrow({
      where: { returnRecordId: record.id },
    });
    expect(event.deviceAt.getTime()).toBe(occurredAt.getTime());
    expect(event.overridden).toBe(true);

    const note = await prisma.outboundEmail.findFirstOrThrow({
      where: { type: 'DELIVERY_NOTE', payload: { path: ['returnRecordId'], equals: record.id } },
    });
    expect(note.subject).toContain('bypass');
    expect(note.bodyText).toContain('Supplier collected at night');

    // The note renders with no signature to draw, rather than failing the email.
    // Every earlier test in this file queued mail too; drain until the queue is empty.
    while ((await processPendingEmails(50)) > 0) {
      /* keep draining */
    }
    const sent = await prisma.outboundEmail.findUniqueOrThrow({ where: { id: note.id } });
    expect(sent.status).toBe('SENT');
    const pdf = await readFileAt(sent.attachmentPaths[0]!);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('may leave the driver out; the email and delivery note say it was not recorded', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await app.inject({
      method: 'POST',
      url: '/returns',
      headers: bearer(storesToken),
      payload: {
        ...noDriver,
        batchId,
        clientRequestId: randomUUID(),
        overrideSerials: serials,
        bypass: { occurredAt: earlier().toISOString(), reason: 'Supplier collected at night' },
      },
    });
    expect(res.statusCode).toBe(201);
    const record = res.json().returnRecord;
    expect(record.driverName).toBeNull();

    const note = await prisma.outboundEmail.findFirstOrThrow({
      where: { type: 'DELIVERY_NOTE', payload: { path: ['returnRecordId'], equals: record.id } },
    });
    expect(note.bodyText).toContain('Driver:       not recorded');
    while ((await processPendingEmails(50)) > 0) {
      /* keep draining */
    }
    const sent = await prisma.outboundEmail.findUniqueOrThrow({ where: { id: note.id } });
    expect(sent.status).toBe('SENT');

    const feed = await app.inject({
      method: 'GET',
      url: `/history?batchId=${batchId}&kind=RETURN`,
      headers: bearer(storesToken),
    });
    const [event] = feed.json().events;
    expect(event.detail).not.toContain('Collected by');
  });

  it('the database refuses a return with no driver unless it is a bypass', async () => {
    const { batchId } = await makeBatch(1);
    const user = await prisma.user.findFirstOrThrow({ where: { email: DEMO.stores } });
    await expect(
      prisma.returnRecord.create({
        data: {
          batchId,
          storesManagerId: user.id,
          driverName: null,
          signaturePath: 'signatures/x.png',
          clientRequestId: randomUUID(),
        },
      }),
    ).rejects.toThrow(/ReturnRecord_driver_unless_bypass/);
  });

  it('refuses a live return with no signature', async () => {
    const { batchId, serials } = await makeBatch(1);
    const res = await app.inject({
      method: 'POST',
      url: '/returns',
      headers: bearer(storesToken),
      payload: {
        ...driverOnly(),
        batchId,
        clientRequestId: randomUUID(),
        scans: [scan(serials[0]!)],
        photoOverride: true,
      },
    });
    expect(res.statusCode).toBe(400);
  });
});
