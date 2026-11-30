import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ScanIndexResponse } from '@gct/shared';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { qrPayloadFor } from '../src/services/qr.js';
import {
  bearer,
  DEMO,
  initializeBatch,
  loginAs,
  makeProjectManager,
  resetDb,
  supplierForGas,
  testPhoto,
  testSignOff,
  uniqueProjectNumber,
} from './helpers.js';

/**
 * `GET /scan-index` — what the one-page Scan bottles screen looks a serial up in.
 * A QR label carries only the serial, so this has to say, for every live bottle, whose
 * it is, where it is, and whether its label has been scanned in yet.
 */
let app: FastifyInstance;
let techToken: string;
let nitrogenId: string;

beforeAll(async () => {
  await resetDb();
  app = await buildApp();
  await app.ready();
  techToken = await loginAs(app, DEMO.technician);
  const gt = await app.inject({ method: 'GET', url: '/gas-types', headers: bearer(techToken) });
  nitrogenId = gt.json().gasTypes.find((g: { name: string }) => g.name === 'Nitrogen').id;
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function makeBatch(quantity: number) {
  const pm = await makeProjectManager(`PM ${randomUUID().slice(0, 8)}`);
  const created = await app.inject({
    method: 'POST',
    url: '/projects',
    headers: bearer(techToken),
    payload: {
      projectNumber: uniqueProjectNumber(),
      projectManagerId: pm.id,
      clientName: `Client ${randomUUID().slice(0, 8)}`,
      location: 'Durban',
    },
  });
  expect(created.statusCode).toBe(201);
  const { project, siteId } = created.json();
  const batchRes = await app.inject({
    method: 'POST',
    url: '/batches',
    headers: bearer(techToken),
    payload: {
      projectId: project.id,
      siteId,
      clientRequestId: randomUUID(),
      lines: [
        {
          gasTypeId: nitrogenId,
          supplierId: await supplierForGas(nitrogenId),
          quantity,
          initialDeliveryPoint: 'STORES',
        },
      ],
    },
  });
  expect(batchRes.statusCode).toBe(201);
  return {
    project,
    siteId: siteId as string,
    batchId: batchRes.json().batch.id as string,
    serials: batchRes.json().serials as string[],
  };
}

const fetchIndex = async (): Promise<ScanIndexResponse> => {
  const res = await app.inject({ method: 'GET', url: '/scan-index', headers: bearer(techToken) });
  expect(res.statusCode).toBe(200);
  return res.json();
};

describe('GET /scan-index', () => {
  it('names every live bottle’s batch, client and site, and whether it is activated', async () => {
    const { project, siteId, batchId, serials } = await makeBatch(2);

    let index = await fetchIndex();
    const batch = index.batches.find((b) => b.id === batchId);
    expect(batch).toMatchObject({
      projectNumber: project.projectNumber,
      clientName: project.clientName,
      siteId,
      siteLocation: 'Durban',
      contents: '2 × Nitrogen',
    });
    expect(index.sites.some((s) => s.id === siteId)).toBe(true);
    const mine = index.cylinders.filter((c) => c.batchId === batchId);
    expect(mine.map((c) => c.serialCode).sort()).toEqual([...serials].sort());
    expect(mine.every((c) => !c.activated && c.currentSiteId === null)).toBe(true);
    expect(mine[0]).toMatchObject({ gasTypeName: 'Nitrogen', deliveryPoint: 'STORES' });

    await initializeBatch(app, techToken, batchId, serials);
    index = await fetchIndex();
    expect(index.cylinders.filter((c) => c.batchId === batchId).every((c) => c.activated)).toBe(
      true,
    );
  });

  it('leaves out a bottle once it has gone back to the supplier', async () => {
    const { batchId, serials } = await makeBatch(2);
    await initializeBatch(app, techToken, batchId, serials);
    const res = await app.inject({
      method: 'POST',
      url: '/returns',
      headers: bearer(await loginAs(app, DEMO.stores)),
      payload: {
        batchId,
        clientRequestId: randomUUID(),
        scans: [
          {
            serialCode: serials[0]!,
            qrPayload: qrPayloadFor(serials[0]!),
            scannedAt: new Date().toISOString(),
          },
        ],
        ...testSignOff(),
        photo: testPhoto(),
      },
    });
    expect(res.statusCode).toBe(201);

    const index = await fetchIndex();
    const left = index.cylinders.filter((c) => c.batchId === batchId).map((c) => c.serialCode);
    expect(left).toEqual([serials[1]]);
  });

  it('needs a signed-in user', async () => {
    const res = await app.inject({ method: 'GET', url: '/scan-index' });
    expect(res.statusCode).toBe(401);
  });
});
