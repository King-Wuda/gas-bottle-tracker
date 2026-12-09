import type { FastifyInstance } from 'fastify';
import { summariseLines, type ScanIndexResponse } from '@gct/shared';
import { prisma } from '../db.js';

/**
 * `GET /scan-index` — what the one-page "Scan bottles" screen looks a serial up in.
 *
 * A label carries only the serial, and the screen accepts bottles from ANY batch in
 * one go (stores sends McCains' and Sasol's bottles out on one truck), so it needs
 * every live cylinder, not one batch's. The app mirrors this on the device and works
 * from the mirror, so a scan in a dead spot still says whose bottle it is.
 *
 * Open to every role that can move a cylinder. It reveals nothing a signed-in user
 * could not already read from `GET /batches/:id`.
 */
export async function scanIndexRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/scan-index',
    {
      preHandler: app.requireRole(
        'TECHNICIAN',
        'SUBCONTRACTOR',
        'STORES_MANAGER',
        'PROJECT_MANAGER',
      ),
    },
    async () => {
      const batches = await prisma.batch.findMany({
        where: { status: { not: 'RETURNED' } },
        include: {
          project: {
            select: { projectNumber: true, clientId: true, client: { select: { name: true } } },
          },
          site: { select: { location: true } },
          projectManager: { select: { name: true } },
          lines: { include: { gasType: { select: { name: true } } } },
        },
        orderBy: { createdAt: 'desc' },
      });
      const batchIds = batches.map((b) => b.id);

      const cylinders = batchIds.length
        ? await prisma.cylinder.findMany({
            where: { batchId: { in: batchIds }, status: { not: 'RETURNED' } },
            select: {
              serialCode: true,
              batchId: true,
              batchLineId: true,
              gasTypeId: true,
              status: true,
              currentSiteId: true,
              _count: { select: { movementEvents: { where: { type: 'INITIALIZE' } } } },
            },
            orderBy: { serialCode: 'asc' },
          })
        : [];

      const clientIds = [...new Set(batches.map((b) => b.project.clientId))];
      const sites = clientIds.length
        ? await prisma.site.findMany({
            where: { clientId: { in: clientIds } },
            select: { id: true, clientId: true, location: true },
            orderBy: { location: 'asc' },
          })
        : [];

      const lineById = new Map(batches.flatMap((b) => b.lines).map((l) => [l.id, l]));

      const body: ScanIndexResponse = {
        batches: batches.map((b) => ({
          id: b.id,
          projectId: b.projectId,
          projectNumber: b.project.projectNumber,
          clientId: b.project.clientId,
          clientName: b.project.client.name,
          siteId: b.siteId,
          siteLocation: b.site.location,
          contents: summariseLines(
            b.lines.map((l) => ({ quantity: l.quantity, gasTypeName: l.gasType.name })),
          ),
          projectManagerId: b.projectManagerId,
          projectManagerName: b.projectManager.name,
          createdAt: b.createdAt.toISOString(),
        })),
        cylinders: cylinders.map((c) => {
          const line = lineById.get(c.batchLineId);
          return {
            serialCode: c.serialCode,
            batchId: c.batchId,
            gasTypeId: c.gasTypeId,
            gasTypeName: line?.gasType.name ?? '—',
            deliveryPoint: line?.initialDeliveryPoint === 'SITE' ? 'SITE' : 'STORES',
            status: c.status,
            currentSiteId: c.currentSiteId,
            activated: c._count.movementEvents > 0,
          };
        }),
        sites,
        generatedAt: new Date().toISOString(),
      };
      return body;
    },
  );
}
