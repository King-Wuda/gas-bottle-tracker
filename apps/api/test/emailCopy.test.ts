import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { RESEND_LOCKOUT_SECONDS } from '@gct/shared';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { resetEnvCache } from '../src/env.js';

import { emailDeliveryFor } from '../src/services/batchView.js';
import {
  bearer,
  DEMO,
  initializeBatch,
  loginAs,
  makeProjectManager,
  resetDb,
  supplierForGas,
  uniqueProjectNumber,
} from './helpers.js';

/**
 * PM_EMAIL_COPY_TO: every email a project manager gets is also queued to these
 * addresses, so the person testing the app sees what managers see. A stores manager
 * on the list is skipped where stores already has its own copy.
 */

const WATCHER = 'watcher@example.com';

let app: FastifyInstance;
let techToken: string;
let storesToken: string;
let projectId: string;
let siteId: string;
let otherSiteId: string;
let nitrogenId: string;
let supplierId: string;
let pmEmail: string;

beforeAll(async () => {
  process.env.PM_EMAIL_COPY_TO = ` ${WATCHER.toUpperCase()} , ${DEMO.stores}`;
  resetEnvCache();
  await resetDb();
  app = await buildApp();
  await app.ready();
  techToken = await loginAs(app, DEMO.technician);
  storesToken = await loginAs(app, DEMO.stores);

  const pm = await makeProjectManager('Copy PM');
  pmEmail = pm.email;
  const created = await app.inject({
    method: 'POST',
    url: '/projects',
    headers: bearer(techToken),
    payload: {
      projectNumber: uniqueProjectNumber(),
      projectManagerId: pm.id,
      clientName: 'Copy Client',
      location: 'Durban',
    },
  });
  projectId = created.json().project.id;
  siteId = created.json().project.sites[0].id;
  const second = await app.inject({
    method: 'POST',
    url: `/projects/${projectId}/sites`,
    headers: bearer(techToken),
    payload: { location: 'Delmas' },
  });
  otherSiteId = second.json().site.id;
  const gt = await app.inject({ method: 'GET', url: '/gas-types', headers: bearer(techToken) });
  nitrogenId = gt.json().gasTypes.find((g: { name: string }) => g.name === 'Nitrogen').id;
  supplierId = await supplierForGas(nitrogenId);
});

afterAll(async () => {
  delete process.env.PM_EMAIL_COPY_TO;
  resetEnvCache();
  await app.close();
  await prisma.$disconnect();
});

async function makeBatch(): Promise<{ batchId: string; serials: string[] }> {
  const res = await app.inject({
    method: 'POST',
    url: '/batches',
    headers: bearer(techToken),
    payload: {
      projectId,
      siteId,
      clientRequestId: randomUUID(),
      lines: [{ gasTypeId: nitrogenId, supplierId, quantity: 2, initialDeliveryPoint: 'STORES' }],
    },
  });
  expect(res.statusCode).toBe(201);
  return { batchId: res.json().batch.id, serials: res.json().serials };
}

/** Every queued email for one event, as "to → copy kind". */
async function recipients(type: string, key: string, id: string): Promise<string[]> {
  const rows = await prisma.outboundEmail.findMany({
    where: { type: type as never, payload: { path: [key], equals: id } },
    orderBy: { to: 'asc' },
  });
  return rows.map((r) => `${r.to} → ${(r.payload as { copy?: string }).copy ?? 'pm'}`);
}

const bypass = () => ({
  driverId: null,
  driverName: null,
  driverEmail: null,
  driverPhone: null,
  signaturePng: null,
  scans: [],
  photo: null,
  bypass: { occurredAt: new Date(Date.now() - 1).toISOString(), reason: 'Copy test' },
});

describe('PM_EMAIL_COPY_TO', () => {
  it('copies the QR sheet, and the batch screen still reports the manager’s own', async () => {
    const { batchId } = await makeBatch();
    expect(await recipients('QR_SHEET', 'batchId', batchId)).toEqual([
      `${pmEmail} → pm`,
      `${DEMO.stores} → stores`,
      `${WATCHER} → watch`,
    ]);
    const delivery = await emailDeliveryFor(batchId);
    expect(delivery?.to).toBe(pmEmail);
  });

  it('copies a resent QR sheet, to a stores manager on the list too (stores is not copied)', async () => {
    const { batchId } = await makeBatch();
    await prisma.batch.update({
      where: { id: batchId },
      data: { lastEmailSentAt: new Date(Date.now() - (RESEND_LOCKOUT_SECONDS + 5) * 1000) },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/batches/${batchId}/resend-email`,
      headers: bearer(techToken),
    });
    expect(res.statusCode).toBe(202);
    const resent = await prisma.outboundEmail.findMany({
      where: { type: 'QR_SHEET', subject: { startsWith: '[Resent]' } },
      orderBy: { to: 'asc' },
    });
    expect(resent.map((r) => r.to)).toEqual([pmEmail, DEMO.stores, WATCHER]);
  });

  it('copies every transfer notice and delivery note', async () => {
    const { batchId, serials } = await makeBatch();
    await initializeBatch(app, techToken, batchId, serials);

    const t = await app.inject({
      method: 'POST',
      url: '/transfers',
      headers: bearer(storesToken),
      payload: {
        ...bypass(),
        batchId,
        clientRequestId: randomUUID(),
        destination: { type: 'SITE', siteId: otherSiteId },
        overrideSerials: [serials[0]!],
      },
    });
    expect(t.statusCode).toBe(201);
    expect(await recipients('TRANSFER_NOTICE', 'transferId', t.json().transfer.id)).toEqual([
      `${pmEmail} → pm`,
      `${DEMO.stores} → stores`,
      `${WATCHER} → watch`,
    ]);

    const r = await app.inject({
      method: 'POST',
      url: '/returns',
      headers: bearer(storesToken),
      payload: {
        ...bypass(),
        batchId,
        clientRequestId: randomUUID(),
        overrideSerials: [serials[1]!],
      },
    });
    expect(r.statusCode).toBe(201);
    expect(await recipients('DELIVERY_NOTE', 'returnRecordId', r.json().returnRecord.id)).toEqual([
      `${pmEmail} → pm`,
      `${DEMO.stores} → stores`,
      `${WATCHER} → watch`,
    ]);
  });
});
