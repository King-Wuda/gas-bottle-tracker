import { z } from 'zod';
import { cylinderStatusSchema } from './batch';

/**
 * The scanner's lookup table: every cylinder still in rotation, with the batch,
 * project, client and site it belongs to.
 *
 * A QR label carries nothing but the serial, so the one-page "Scan bottles" screen
 * cannot know which project a bottle is on until it looks the serial up. It looks it
 * up HERE — fetched while there is signal, and mirrored on the device — so a driver
 * can scan bottles from five different batches in a dead spot and still see, bottle
 * by bottle, whose they are and where they belong.
 *
 * Returned cylinders are left out: they are terminal, and a label that answers
 * "not on record" is the truth about a bottle that has gone back to the supplier.
 */
export const scanIndexBatchSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectNumber: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  /** The batch's own site — where "To site" sends its bottles by default. */
  siteId: z.string(),
  siteLocation: z.string(),
  /** "7 × Nitrogen, 4 × Argon". */
  contents: z.string(),
  projectManagerId: z.string(),
  projectManagerName: z.string(),
  /** When it was booked in. A bypass cannot be dated before it, so the date picker
   *  starts here — offline too, rather than bouncing off the server hours later. */
  createdAt: z.string(),
});
export type ScanIndexBatch = z.infer<typeof scanIndexBatchSchema>;

export const scanIndexCylinderSchema = z.object({
  serialCode: z.string(),
  batchId: z.string(),
  gasTypeId: z.string(),
  gasTypeName: z.string(),
  /** Where its line was delivered: an activation cages the STORES ones only. */
  deliveryPoint: z.enum(['STORES', 'SITE']),
  status: cylinderStatusSchema,
  /** NULL = at stores. */
  currentSiteId: z.string().nullable(),
  /** Its label has been scanned in (it has an INITIALIZE event). Until then it can
   *  only be activated — the server refuses to move it. */
  activated: z.boolean(),
});
export type ScanIndexCylinder = z.infer<typeof scanIndexCylinderSchema>;

export const scanIndexSiteSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  location: z.string(),
});
export type ScanIndexSite = z.infer<typeof scanIndexSiteSchema>;

export const scanIndexResponseSchema = z.object({
  batches: z.array(scanIndexBatchSchema),
  cylinders: z.array(scanIndexCylinderSchema),
  /** Every site of every client in `batches` — the "different site" choices. */
  sites: z.array(scanIndexSiteSchema),
  generatedAt: z.string(),
});
export type ScanIndexResponse = z.infer<typeof scanIndexResponseSchema>;
