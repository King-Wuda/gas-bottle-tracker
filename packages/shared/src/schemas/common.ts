import { z } from 'zod';

/** Roles — the source of truth. `apps/api/prisma/schema.prisma` mirrors this set by
 *  hand (shared cannot import the Prisma-generated enum); a test asserts parity. */
/**
 * PROJECT_MANAGER is the admin role. There is no separate ADMIN: the people who run
 * the console are the people the paperwork is addressed to, and every one of them has
 * a `ProjectManager` row as well as a login.
 */
export const roleSchema = z.enum([
  'TECHNICIAN',
  'SUBCONTRACTOR',
  'STORES_MANAGER',
  'PROJECT_MANAGER',
]);
export type Role = z.infer<typeof roleSchema>;

/**
 * The roles the People screen assigns. PROJECT_MANAGER is deliberately absent: making
 * someone a project manager also gives them a manager record that batches are
 * addressed to, so it happens on the Project managers screen and nowhere else.
 */
export const staffRoleSchema = z.enum(['TECHNICIAN', 'SUBCONTRACTOR', 'STORES_MANAGER']);
export type StaffRole = z.infer<typeof staffRoleSchema>;

/** Stable error envelope returned by every non-2xx API response. */
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

/** The three movements a person records from Scan bottles. */
export type MovementKind = 'transfer' | 'return' | 'initialization';

/**
 * Who may record a movement on their own word instead of evidence: a bottle added by
 * typing its serial (`overrideSerials`) and a submission with no photo
 * (`photoOverride`). Both are recorded as assertions, never as scans or photos.
 *
 * A project manager may do it for anything. A stores manager may do it for what they
 * run day to day — transfers and returns to the supplier — but not for an activation,
 * which books a new delivery into rotation and stays the project manager's call.
 * The server gates on this; the app uses the same function only to stop offering a
 * button the server would refuse.
 */
export function canOverrideEvidence(role: Role, kind: MovementKind): boolean {
  if (role === 'PROJECT_MANAGER') return true;
  return role === 'STORES_MANAGER' && kind !== 'initialization';
}
