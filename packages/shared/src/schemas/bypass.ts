import { z } from 'zod';

/**
 * Bypass — a transfer or a return that physically happened WITHOUT scanning, recorded
 * after the fact.
 *
 * Under time pressure bottles sometimes leave, or go back to the supplier, before
 * anyone scans them, and their labels may not be readable again until they are back
 * in stores. A manager then opens the batch, ticks the bottles that went, and says
 * when it happened and why it was not scanned. The submission is an ordinary
 * `POST /transfers` or `POST /returns` with every bottle in `overrideSerials` and this
 * object set, so every rule, email and piece of paperwork is the same as a live one.
 *
 * What a bypass relaxes, and only because nobody is standing there any more: the
 * driver's signature, the photo, and the driver themselves — named if known, left
 * out if not (`checkDriverSignOff`). Who may record one is `canOverrideEvidence` — a
 * bypass is an override.
 */
export const bypassSchema = z.object({
  /** When it physically happened. Becomes each movement event's `deviceAt`. */
  occurredAt: z.string().datetime(),
  /** Why it was not scanned at the time. Printed on the email and the delivery note. */
  reason: z
    .string()
    .trim()
    .min(3, 'Say why the bottles were not scanned')
    .max(500, 'Keep the reason under 500 characters'),
});
export type Bypass = z.infer<typeof bypassSchema>;

/** The fields a transfer or a return request carries for it. */
export const bypassSubmissionFields = {
  bypass: bypassSchema.nullable().default(null),
} as const;

/** How a transfer or a return DTO reports it. Null on everything recorded live. */
export const bypassDtoSchema = z.object({ occurredAt: z.string(), reason: z.string() }).nullable();
export type BypassDto = z.infer<typeof bypassDtoSchema>;

/** How far ahead of the server's clock `occurredAt` may be — a phone's clock drifts. */
export const BYPASS_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const SIGNATURE_REQUIRED_MESSAGE = 'The driver must sign.';
