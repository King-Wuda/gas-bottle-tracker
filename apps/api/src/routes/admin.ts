import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  createClientRequestSchema,
  createGasTypeRequestSchema,
  createProjectManagerRequestSchema,
  createSupplierRequestSchema,
  createUserRequestSchema,
  gasSupplierPairingRequestSchema,
  serialYear,
  staffRoleSchema,
  systemClock,
  updateBatchRequestSchema,
  updateClientRequestSchema,
  updateGasTypeRequestSchema,
  updateProjectManagerRequestSchema,
  updateSupplierRequestSchema,
  updateUserRequestSchema,
  type AdminClientDto,
  type AdminClientResponse,
  type AdminClientsResponse,
  type AdminGasTypeDto,
  type AdminGasTypeResponse,
  type AdminGasTypesResponse,
  type AdminProjectManagerDto,
  type AdminProjectsResponse,
  type AdminProjectManagerResponse,
  type AdminProjectManagersResponse,
  type AdminSupplierDto,
  type AdminSupplierResponse,
  type AdminSuppliersResponse,
  type AdminUserDto,
  type AdminUserResponse,
  type AdminUsersResponse,
  type BatchAmendmentDto,
  type BatchAmendmentsResponse,
  type BatchDetailResponse,
  type DeletionImpactResponse,
  type DeletionResponse,
  type MovementType,
  type Role,
  type StaffRole,
} from '@gct/shared';
import { prisma, Prisma } from '../db.js';
import { env } from '../env.js';
import { hashPassword } from '../lib/password.js';
import { allocateSerials } from '../services/serial.js';
import { emailDeliveryFor, loadBatchDto } from '../services/batchView.js';
import {
  batchImpact,
  clientImpact,
  deleteAllSitesOfClient,
  deleteBatch,
  deleteClient,
  deleteGasType,
  deleteProject,
  deleteSite,
  deleteSupplier,
  gasTypeImpact,
  projectImpact,
  siteImpact,
  supplierImpact,
} from '../services/adminDelete.js';

/**
 * The admin console: who can use the system, who the paperwork goes to, and fixing a
 * batch that was booked in wrong.
 *
 * Every route here is PROJECT_MANAGER-only — the project managers are the admins —
 * and every one of them is careful about the same
 * thing: this system's product is *evidence*. A batch that was mis-keyed can be
 * corrected, but only in ways that do not contradict what the movement log already
 * proves, and never without recording that the correction happened.
 *
 * Deactivating remains the everyday way to retire a person, a gas or a supplier, and
 * it is what the pickers respect. The DELETE routes below are the deliberate
 * exception: a depot that has finished with a client wants the client gone, not
 * greyed out. They are destructive on purpose, they report exactly what they removed,
 * and every one of them has a matching `/impact` route so the screen can say "3
 * batches, 41 cylinders and 2 signed delivery notes" before anyone confirms.
 *
 * Users are the one thing a delete does NOT cascade through, because their foreign
 * keys run into other clients' records — see DELETE /admin/users/:id.
 */

/** One recorded field change, as stored in `BatchAmendment.changes`. */
interface Change {
  field: string;
  from: string;
  to: string;
}

const renderChanges = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  return (raw as Change[])
    .filter((c) => c && typeof c.field === 'string')
    .map((c) => `${c.field}: ${c.from} → ${c.to}`);
};

/** Refuses a correction that would contradict the movement log. */
class ImmutableHistoryError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

type Tx = Prisma.TransactionClient | typeof prisma;

/** End every session a login holds. The access token already issued still runs out
 *  its short TTL; this stops it being renewed. */
const revokeSessions = (tx: Tx, userId: string) =>
  tx.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

/** How many history records name this login — zero means it can be removed outright. */
async function authoredBy(userId: string): Promise<number> {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      _count: {
        select: {
          batchesCreated: true,
          movementEvents: true,
          transfers: true,
          returnsManaged: true,
          amendments: true,
          initializations: true,
          batchPhotos: true,
        },
      },
    },
  });
  return Object.values(u._count).reduce((n, c) => n + c, 0);
}

/**
 * Destroy a login but keep its name: email released for reuse, password scrambled so
 * the old hash checks against nothing. The name is deliberately untouched — it is what
 * History attributes their work to.
 */
async function tombstoneUser(tx: Tx, id: string): Promise<void> {
  await tx.user.update({
    where: { id },
    data: {
      deletedAt: new Date(),
      active: false,
      email: `deleted+${id}@deleted.invalid`,
      passwordHash: await hashPassword(randomUUID() + randomUUID()),
    },
  });
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // The console is the project manager's. There is no separate admin role.
  const adminOnly = { preHandler: app.requireRole('PROJECT_MANAGER') };

  // ------------------------------------------------------------------ users

  /**
   * Staff only. A project manager is a login too, but one with a manager record behind
   * it, and the People routes cannot keep the two in step — so they refuse to touch
   * one and point at the Project managers routes instead.
   */
  const notAManager = (role: Role) =>
    role === 'PROJECT_MANAGER'
      ? {
          error: {
            code: 'IS_PROJECT_MANAGER',
            message: 'Project managers are managed on the Project managers screen.',
          },
        }
      : null;

  const toUserDto = (u: {
    id: string;
    email: string;
    name: string;
    role: Role;
    company: string | null;
    active: boolean;
    createdAt: Date;
    _count: { batchesCreated: number; movementEvents: number };
  }): AdminUserDto => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role as StaffRole,
    company: u.company,
    active: u.active,
    createdAt: u.createdAt.toISOString(),
    batchesCreated: u._count.batchesCreated,
    movementsRecorded: u._count.movementEvents,
  });

  const userCounts = {
    _count: { select: { batchesCreated: true, movementEvents: true } },
  } as const;

  app.get('/admin/users', adminOnly, async () => {
    const rows = await prisma.user.findMany({
      // A deleted account is not an account any more: it survives only to give the
      // history a name, and listing it would invite someone to "reactivate" a login
      // whose password was scrambled on the way out. Project managers have their own
      // list — showing them here too is the duplicate this screen used to have.
      where: { deletedAt: null, role: { in: staffRoleSchema.options } },
      include: userCounts,
      // Active first, then by role, then by name: the list is read to find someone,
      // and a deactivated account is the one you are least likely to be looking for.
      orderBy: [{ active: 'desc' }, { role: 'asc' }, { name: 'asc' }],
    });
    const body: AdminUsersResponse = { users: rows.map(toUserDto) };
    return body;
  });

  app.post('/admin/users', adminOnly, async (request, reply) => {
    // The schema only admits staff roles, so a project manager cannot be minted here
    // without the manager record that has to come with one.
    const input = createUserRequestSchema.parse(request.body);
    const email = input.email.trim().toLowerCase();

    try {
      const user = await prisma.user.create({
        data: {
          email,
          name: input.name.trim(),
          role: input.role,
          company: input.role === 'SUBCONTRACTOR' ? (input.company ?? null) : null,
          passwordHash: await hashPassword(input.password),
        },
        include: userCounts,
      });
      const body: AdminUserResponse = { user: toUserDto(user) };
      return reply.code(201).send(body);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply
          .code(409)
          .send({ error: { code: 'EMAIL_TAKEN', message: 'That email already has an account' } });
      }
      throw err;
    }
  });

  app.patch('/admin/users/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateUserRequestSchema.parse(request.body);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.deletedAt) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    // Also what stops a manager deactivating or demoting themselves here: the caller
    // is always a project manager, so "self" is always refused by this.
    const refusal = notAManager(target.role);
    if (refusal) return reply.code(400).send(refusal);

    // A subcontractor always has a company and nobody else does, whichever way the
    // role changes: moving someone out of the role must not carry the employer along,
    // and moving someone into it must say who employs them.
    const nextRole = input.role ?? target.role;
    const nextCompany = nextRole === 'SUBCONTRACTOR' ? (input.company ?? target.company) : null;
    if (nextRole === 'SUBCONTRACTOR' && !nextCompany) {
      return reply.code(400).send({
        error: { code: 'COMPANY_REQUIRED', message: 'A subcontractor needs a company.' },
      });
    }

    const user = await prisma.user.update({
      where: { id },
      data: {
        company: nextCompany,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
        ...(input.password !== undefined
          ? { passwordHash: await hashPassword(input.password) }
          : {}),
      },
      include: userCounts,
    });

    // A deactivated or re-roled account must lose its existing sessions too: the
    // access token in its pocket is still signed and still valid, and only revoking
    // the refresh tokens stops it being renewed indefinitely. (The access token
    // itself expires on its own short TTL.)
    if (input.active === false || input.role !== undefined || input.password !== undefined) {
      await revokeSessions(prisma, id);
    }

    const body: AdminUserResponse = { user: toUserDto(user) };
    return body;
  });

  // ------------------------------------------------------- project managers

  /**
   * A project manager is two rows — the login (`User`, role PROJECT_MANAGER) and the
   * paperwork identity (`ProjectManager`) — kept in step by these routes and only by
   * these routes. Name, email and active are written to both, in one transaction.
   */
  const toPmDto = (p: {
    id: string;
    userId: string;
    name: string;
    email: string;
    active: boolean;
    createdAt: Date;
    _count: { projects: number };
    batches?: { id: string }[];
  }): AdminProjectManagerDto => ({
    id: p.id,
    userId: p.userId,
    name: p.name,
    email: p.email,
    active: p.active,
    createdAt: p.createdAt.toISOString(),
    projectCount: p._count.projects,
    openBatchCount: p.batches?.length ?? 0,
  });

  const pmInclude = {
    _count: { select: { projects: true } },
    // Only the batches still live: a manager with 400 closed batches behind them is
    // not the question being asked before deactivating them.
    batches: { where: { status: { not: 'RETURNED' as const } }, select: { id: true } },
  } as const;

  const emailTaken = {
    error: { code: 'EMAIL_TAKEN', message: 'That email already has an account' },
  } as const;

  /**
   * The two ways to lock everyone out of this console: a manager removing their own
   * access, or the last active manager losing theirs. Either leaves no route back in
   * short of a database console, so both are refused before anything changes.
   */
  const lockoutRefusal = async (
    callerId: string,
    targetUserId: string,
    verb: 'deactivate' | 'delete',
  ) => {
    if (targetUserId === callerId) {
      return verb === 'delete'
        ? {
            code: 'CANNOT_DELETE_SELF',
            message: 'You cannot delete your own account. Ask another project manager to do it.',
          }
        : { code: 'CANNOT_DEMOTE_SELF', message: 'You cannot deactivate your own account.' };
    }
    const others = await prisma.user.count({
      where: {
        role: 'PROJECT_MANAGER',
        active: true,
        deletedAt: null,
        id: { not: targetUserId },
      },
    });
    if (others === 0) {
      return {
        code: 'LAST_PROJECT_MANAGER',
        message: 'This is the only active project manager. Add another one first.',
      };
    }
    return null;
  };

  app.get('/admin/project-managers', adminOnly, async () => {
    const rows = await prisma.projectManager.findMany({
      // A deleted manager survives only to give old paperwork a name; listing them
      // would invite someone to "reactivate" a record whose email is already gone.
      where: { deletedAt: null },
      include: pmInclude,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    const body: AdminProjectManagersResponse = { projectManagers: rows.map(toPmDto) };
    return body;
  });

  app.post('/admin/project-managers', adminOnly, async (request, reply) => {
    const input = createProjectManagerRequestSchema.parse(request.body);
    const name = input.name.trim();
    const email = input.email.trim().toLowerCase();
    const passwordHash = await hashPassword(input.password);
    try {
      const pm = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email, name, role: 'PROJECT_MANAGER', passwordHash },
        });
        return tx.projectManager.create({
          data: { userId: user.id, name, email },
          include: pmInclude,
        });
      });
      const body: AdminProjectManagerResponse = { projectManager: toPmDto(pm) };
      return reply.code(201).send(body);
    } catch (err) {
      // Either half can collide: a technician already signing in with this address,
      // or a manager already addressed at it. Both are "that email is taken".
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply.code(409).send(emailTaken);
      }
      throw err;
    }
  });

  app.patch('/admin/project-managers/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateProjectManagerRequestSchema.parse(request.body);

    const target = await prisma.projectManager.findUnique({ where: { id } });
    if (!target || target.deletedAt) {
      return reply
        .code(404)
        .send({ error: { code: 'NOT_FOUND', message: 'Project manager not found' } });
    }

    if (input.active === false && target.active) {
      const refusal = await lockoutRefusal(request.user.sub, target.userId, 'deactivate');
      if (refusal) return reply.code(400).send({ error: refusal });
    }

    const shared = {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.email !== undefined ? { email: input.email.trim().toLowerCase() } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    };

    try {
      const pm = await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: target.userId },
          data: {
            ...shared,
            ...(input.password !== undefined
              ? { passwordHash: await hashPassword(input.password) }
              : {}),
          },
        });
        // Losing access, or having the password changed by someone else, ends every
        // session — the same rule the People routes apply.
        if (input.active === false || input.password !== undefined) {
          await revokeSessions(tx, target.userId);
        }
        return tx.projectManager.update({ where: { id }, data: shared, include: pmInclude });
      });
      // NB: changing the email here deliberately does NOT rewrite
      // `Batch.projectManagerEmail` on batches already addressed to them. That column
      // answers "where did this batch's paperwork actually go?", and correcting a
      // typo in someone's address must not retroactively change the answer. Handing a
      // batch to a different manager is a separate, explicit act — a transfer, or the
      // batch correction below.
      const body: AdminProjectManagerResponse = { projectManager: toPmDto(pm) };
      return body;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply.code(409).send(emailTaken);
      }
      throw err;
    }
  });

  /**
   * Delete a project manager — their login and their manager record together.
   *
   * Each half has the same two outcomes as any delete of a person, decided by the
   * data. A manager record nothing points at is deleted outright; one named on
   * projects or batches is tombstoned, keeping its NAME because `Batch.projectManagerId`
   * is required and every delivery note addressed to them answers "who was this
   * delivered for?" through it. The login goes the same way, and is always kept as a
   * tombstone when its manager record is, since the record still points at it.
   */
  app.delete('/admin/project-managers/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };

    const target = await prisma.projectManager.findUnique({
      where: { id },
      include: { _count: { select: { projects: true, batches: true, transfers: true } } },
    });
    if (!target || target.deletedAt) {
      return reply
        .code(404)
        .send({ error: { code: 'NOT_FOUND', message: 'Project manager not found' } });
    }

    const refusal = await lockoutRefusal(request.user.sub, target.userId, 'delete');
    if (refusal) return reply.code(400).send({ error: refusal });

    const referenced = Object.values(target._count).reduce((n, c) => n + c, 0);
    const authored = await authoredBy(target.userId);

    await prisma.$transaction(async (tx) => {
      await tx.refreshToken.deleteMany({ where: { userId: target.userId } });

      if (referenced === 0) {
        // The manager row goes first: it is what holds the foreign key to the login.
        await tx.projectManager.delete({ where: { id } });
        if (authored === 0) {
          await tx.user.delete({ where: { id: target.userId } });
          return;
        }
      } else {
        await tx.projectManager.update({
          where: { id },
          data: {
            deletedAt: new Date(),
            active: false,
            // Released so the address can be given to a new manager. The name is
            // deliberately untouched — it is what the paperwork is addressed to.
            email: `deleted+${id}@deleted.invalid`,
          },
        });
      }
      await tombstoneUser(tx, target.userId);
    });

    request.log.warn(
      { projectManagerId: id, name: target.name, referenced, authored },
      'admin deleted a project manager',
    );
    return { deleted: true, recordsKept: referenced + authored };
  });

  // ------------------------------------------------------ batch correction

  app.get('/admin/batches/:id/amendments', adminOnly, async (request) => {
    const { id } = request.params as { id: string };
    const rows = await prisma.batchAmendment.findMany({
      where: { batchId: id },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const body: BatchAmendmentsResponse = {
      amendments: rows.map((a): BatchAmendmentDto => ({
        id: a.id,
        batchId: a.batchId,
        userId: a.userId,
        userName: a.user.name,
        changes: renderChanges(a.changes),
        reason: a.reason,
        createdAt: a.createdAt.toISOString(),
      })),
    };
    return body;
  });

  /**
   * Correct a batch that was entered wrong.
   *
   * The rule that shapes every branch below: **a cylinder that has moved is evidence,
   * not a typo.** Paperwork fields (manager, site label, supplier, delivery point) are
   * always correctable. Anything that would rewrite what a serial *is* — its gas, and
   * therefore its printed label — or make cylinders vanish is allowed only while the
   * cylinders in question have never left stores and have no movement beyond their
   * INTAKE. Otherwise the correction is refused with a reason, because silently
   * dropping a scanned cylinder would erase a rental someone is being charged for.
   */
  app.patch('/admin/batches/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateBatchRequestSchema.parse(request.body);

    const batch = await prisma.batch.findUnique({
      where: { id },
      include: {
        site: true,
        project: { select: { id: true, projectNumber: true } },
        projectManager: true,
        lines: { include: { gasType: true } },
      },
    });
    if (!batch) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Batch not found' } });
    }

    const changes: Change[] = [];
    /** Set when the project's number is corrected: the change also reaches every
     *  other batch on that project, and each of their trails must say so. */
    let projectRename: Change | null = null;
    const userId = request.user.sub;
    const year = serialYear(systemClock, env().SERIAL_YEAR_TZ);

    try {
      await prisma.$transaction(
        async (tx) => {
          // --- addressee ---
          if (input.projectManagerId && input.projectManagerId !== batch.projectManagerId) {
            const pm = await tx.projectManager.findUnique({
              where: { id: input.projectManagerId },
            });
            if (!pm || !pm.active) {
              throw new ImmutableHistoryError(
                'INVALID_PROJECT_MANAGER',
                'Unknown or deactivated project manager',
              );
            }
            await tx.batch.update({
              where: { id },
              data: { projectManagerId: pm.id, projectManagerEmail: pm.email },
            });
            changes.push({
              field: 'Project manager',
              from: batch.projectManager.name,
              to: pm.name,
            });
          }

          // --- project number ---
          // The number is the PROJECT's, so correcting it renames the project — and
          // with it every batch booked on that project. A number another project
          // already has is refused rather than merged: two jobs sharing one number is
          // the ambiguity the unique index exists to prevent.
          if (input.projectNumber && input.projectNumber !== batch.project.projectNumber) {
            const taken = await tx.project.findUnique({
              where: { projectNumber: input.projectNumber },
              include: { client: { select: { name: true } } },
            });
            if (taken) {
              throw new ImmutableHistoryError(
                'PROJECT_NUMBER_TAKEN',
                `Project number ${input.projectNumber} already belongs to another project ` +
                  `(${taken.client.name}).`,
              );
            }
            await tx.project.update({
              where: { id: batch.project.id },
              data: { projectNumber: input.projectNumber },
            });
            projectRename = {
              field: 'Project number',
              from: batch.project.projectNumber,
              to: input.projectNumber,
            };
            changes.push(projectRename);
          }

          // --- site ---
          if (input.siteId && input.siteId !== batch.siteId) {
            const site = await tx.site.findUnique({
              where: { id: input.siteId },
              include: { client: { select: { name: true } } },
            });
            if (!site || site.clientId !== batch.site.clientId) {
              throw new ImmutableHistoryError(
                'INVALID_SITE',
                'Site does not belong to this batch’s client',
              );
            }
            await tx.batch.update({ where: { id }, data: { siteId: site.id } });
            // The place, not the client: a correction here moves the batch between one
            // customer's sites, so naming the customer twice would say nothing.
            changes.push({ field: 'Site', from: batch.site.location, to: site.location });
          }

          // --- line removals ---
          for (const lineId of input.removeLineIds ?? []) {
            const line = batch.lines.find((l) => l.id === lineId);
            if (!line) {
              throw new ImmutableHistoryError('UNKNOWN_LINE', 'That line is not on this batch');
            }
            await assertLineUntouched(tx, lineId, `remove the ${line.gasType.name} line`);
            // Cylinder rows cascade from BatchLine; their INTAKE events do not, so
            // they are cleared explicitly. Safe only because assertLineUntouched has
            // just proved INTAKE is all there is.
            const cylinderIds = (
              await tx.cylinder.findMany({ where: { batchLineId: lineId }, select: { id: true } })
            ).map((c) => c.id);
            await tx.movementEvent.deleteMany({ where: { cylinderId: { in: cylinderIds } } });
            await tx.cylinder.deleteMany({ where: { batchLineId: lineId } });
            await tx.batchLine.delete({ where: { id: lineId } });
            changes.push({
              field: 'Line removed',
              from: `${line.quantity} × ${line.gasType.name}`,
              to: '—',
            });
          }

          // --- line edits and additions ---
          const ctx = { tx, batchId: id, userId, year, changes };
          for (const edit of input.lines ?? []) {
            if (edit.id) await editLine(ctx, edit);
            else await addLine(ctx, edit);
          }

          if (changes.length === 0) {
            throw new ImmutableHistoryError('NO_CHANGES', 'Nothing on this batch would change');
          }

          // The amendment is written in the SAME transaction as the edit it records.
          // A trail that can be committed separately from the change is a trail that
          // will eventually be missing the change that mattered.
          await tx.batchAmendment.create({
            data: {
              batchId: id,
              userId,
              changes: changes as unknown as Prisma.InputJsonValue,
              reason: input.reason?.trim() || null,
            },
          });

          // The other batches on a renamed project changed too, so their trails record
          // it — with the reason, and which batch it was corrected from — rather than
          // showing a different number with nothing to say why.
          if (projectRename) {
            const others = await tx.batch.findMany({
              where: { projectId: batch.project.id, id: { not: id } },
              select: { id: true },
            });
            if (others.length > 0) {
              await tx.batchAmendment.createMany({
                data: others.map((o) => ({
                  batchId: o.id,
                  userId,
                  changes: [projectRename] as unknown as Prisma.InputJsonValue,
                  reason:
                    `Project number corrected from another batch on this project` +
                    (input.reason?.trim() ? ` — ${input.reason.trim()}` : '.'),
                })),
              });
            }
          }
        },
        { timeout: 30_000, maxWait: 15_000 },
      );
    } catch (err) {
      if (err instanceof ImmutableHistoryError) {
        return reply.code(400).send({ error: { code: err.code, message: err.message } });
      }
      // Two corrections racing to the same new number: the unique index decides, and
      // the loser gets the same answer the check above would have given it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply.code(400).send({
          error: {
            code: 'PROJECT_NUMBER_TAKEN',
            message: `Project number ${input.projectNumber ?? ''} already belongs to another project.`,
          },
        });
      }
      throw err;
    }

    const dto = await loadBatchDto(id);
    const body: BatchDetailResponse = {
      batch: dto!,
      emailDelivery: await emailDeliveryFor(dto!.id),
    };
    return body;
  });

  // ------------------------------------------------------------ deleting a user

  /**
   * Delete a staff account.
   *
   * Two outcomes, and which one happens is decided by the data rather than by a
   * setting. An account that has never authored anything is deleted outright: nothing
   * points at it, so there is nothing to keep. An account that HAS is tombstoned —
   * password scrambled, email released for reuse, every session revoked — and its name
   * stays on the batches, scans and sign-offs it produced.
   *
   * That asymmetry is not a hedge. `Batch.createdByUserId` and five more are required
   * foreign keys, so a true cascade here would delete every batch the person ever
   * booked in, which for a depot technician means other clients' deliveries, their
   * signed delivery notes and their movement log. Removing one employee must not be a
   * way to destroy four customers' records.
   *
   * Project managers are refused here and deleted through their own route, which
   * also deals with their manager record and the last-manager guard.
   */
  app.delete('/admin/users/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.deletedAt) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    const refusal = notAManager(target.role);
    if (refusal) return reply.code(400).send(refusal);

    const authored = await authoredBy(id);

    await prisma.$transaction(async (tx) => {
      // Sessions die first either way: the access token already in their pocket is
      // still signed, and only revoking the refresh tokens stops it being renewed.
      await tx.refreshToken.deleteMany({ where: { userId: id } });
      if (authored === 0) {
        await tx.user.delete({ where: { id } });
        return;
      }
      await tombstoneUser(tx, id);
    });

    request.log.warn(
      { userId: id, name: target.name, authored, purged: authored === 0 },
      'admin deleted a user account',
    );
    return { deleted: true, authoredRecordsKept: authored };
  });

  // --------------------------------------------------------------- gases

  const gasInclude = {
    suppliers: { include: { supplier: { select: { id: true, name: true } } } },
    _count: { select: { batchLines: true } },
  } as const;

  type GasRow = {
    id: string;
    name: string;
    prefix: string;
    active: boolean;
    suppliers: { supplier: { id: string; name: string } }[];
    _count: { batchLines: number };
  };

  const toGasDto = (g: GasRow): AdminGasTypeDto => ({
    id: g.id,
    name: g.name,
    prefix: g.prefix,
    active: g.active,
    suppliers: g.suppliers.map((s) => s.supplier).sort((a, b) => a.name.localeCompare(b.name)),
    usageCount: g._count.batchLines,
  });

  app.get('/admin/gas-types', adminOnly, async () => {
    const rows = await prisma.gasType.findMany({
      include: gasInclude,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    const body: AdminGasTypesResponse = { gasTypes: rows.map(toGasDto) };
    return body;
  });

  app.post('/admin/gas-types', adminOnly, async (request, reply) => {
    const input = createGasTypeRequestSchema.parse(request.body);
    try {
      const gasType = await prisma.gasType.create({
        data: { name: input.name, prefix: input.prefix },
        include: gasInclude,
      });
      const body: AdminGasTypeResponse = { gasType: toGasDto(gasType) };
      return reply.code(201).send(body);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Both name and prefix are unique, and which one clashed is the useful half of
        // the message — the prefix especially, since two gases sharing it would issue
        // serials that collide on a physical label. `err.meta.target` does not survive
        // every driver, so the answer is read back from the table instead of guessed.
        const clash = await prisma.gasType.findUnique({ where: { prefix: input.prefix } });
        const field = clash ? 'prefix' : 'name';
        return reply.code(409).send({
          error: {
            code: 'GAS_TYPE_EXISTS',
            message: `A gas with that ${field} already exists.`,
          },
        });
      }
      throw err;
    }
  });

  /** Rename, or take it out of the pickers without destroying anything. */
  app.patch('/admin/gas-types/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateGasTypeRequestSchema.parse(request.body);
    const existing = await prisma.gasType.findUnique({ where: { id } });
    if (!existing) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Gas not found' } });
    }
    // The prefix is deliberately not editable: it is stamped into every serial the gas
    // has already issued, and those are printed on labels stuck to physical cylinders.
    const gasType = await prisma.gasType.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
      },
      include: gasInclude,
    });
    const body: AdminGasTypeResponse = { gasType: toGasDto(gasType) };
    return body;
  });

  app.get('/admin/gas-types/:id/impact', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.gasType.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Gas not found' } });
    }
    const body: DeletionImpactResponse = { impact: await gasTypeImpact(id) };
    return body;
  });

  app.delete('/admin/gas-types/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.gasType.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Gas not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteGasType(id, request.log) };
    return body;
  });

  // ------------------------------------------------- suppliers for a gas

  /**
   * Offer a supplier for a gas, or stop offering it.
   *
   * The only reversible delete in this console: `BatchLine` snapshots the supplier's
   * NAME at intake, so unpairing changes what tomorrow's batch form offers and nothing
   * about what yesterday's recorded. No impact preview, because there is no impact.
   */
  app.post('/admin/gas-types/:id/suppliers', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { supplierId } = gasSupplierPairingRequestSchema.parse(request.body);

    const [gas, supplier] = await Promise.all([
      prisma.gasType.findUnique({ where: { id } }),
      prisma.supplier.findUnique({ where: { id: supplierId } }),
    ]);
    if (!gas || !supplier) {
      return reply
        .code(404)
        .send({ error: { code: 'NOT_FOUND', message: 'Gas or supplier not found' } });
    }

    // Idempotent: pairing something already paired is the same end state, and the
    // screen should not have to care whether its list was a second stale.
    await prisma.gasSupplier.upsert({
      where: { gasTypeId_supplierId: { gasTypeId: id, supplierId } },
      create: { gasTypeId: id, supplierId },
      update: {},
    });

    const gasType = await prisma.gasType.findUniqueOrThrow({ where: { id }, include: gasInclude });
    const body: AdminGasTypeResponse = { gasType: toGasDto(gasType) };
    return body;
  });

  app.delete('/admin/gas-types/:id/suppliers/:supplierId', adminOnly, async (request, reply) => {
    const { id, supplierId } = request.params as { id: string; supplierId: string };
    if (!(await prisma.gasType.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Gas not found' } });
    }
    await prisma.gasSupplier.deleteMany({ where: { gasTypeId: id, supplierId } });
    const gasType = await prisma.gasType.findUniqueOrThrow({ where: { id }, include: gasInclude });
    const body: AdminGasTypeResponse = { gasType: toGasDto(gasType) };
    return body;
  });

  // --------------------------------------------------------------- suppliers

  const supplierInclude = {
    gasTypes: { include: { gasType: { select: { id: true, name: true } } } },
    _count: { select: { batchLines: true } },
  } as const;

  type SupplierRow = {
    id: string;
    name: string;
    active: boolean;
    gasTypes: { gasType: { id: string; name: string } }[];
    _count: { batchLines: number };
  };

  const toSupplierDto = (s: SupplierRow): AdminSupplierDto => ({
    id: s.id,
    name: s.name,
    active: s.active,
    gasTypes: s.gasTypes.map((g) => g.gasType).sort((a, b) => a.name.localeCompare(b.name)),
    usageCount: s._count.batchLines,
  });

  app.get('/admin/suppliers', adminOnly, async () => {
    const rows = await prisma.supplier.findMany({
      include: supplierInclude,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    const body: AdminSuppliersResponse = { suppliers: rows.map(toSupplierDto) };
    return body;
  });

  app.post('/admin/suppliers', adminOnly, async (request, reply) => {
    const input = createSupplierRequestSchema.parse(request.body);
    try {
      const supplier = await prisma.supplier.create({
        data: {
          name: input.name,
          ...(input.gasTypeIds?.length
            ? { gasTypes: { create: input.gasTypeIds.map((gasTypeId) => ({ gasTypeId })) } }
            : {}),
        },
        include: supplierInclude,
      });
      const body: AdminSupplierResponse = { supplier: toSupplierDto(supplier) };
      return reply.code(201).send(body);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2002') {
          return reply.code(409).send({
            error: {
              code: 'SUPPLIER_EXISTS',
              message: 'A supplier with that name already exists.',
            },
          });
        }
        // A gas id that does not exist — a stale form, not a reason to create one.
        if (err.code === 'P2003' || err.code === 'P2025') {
          return reply.code(400).send({
            error: { code: 'UNKNOWN_GAS_TYPE', message: 'One of those gases no longer exists.' },
          });
        }
      }
      throw err;
    }
  });

  app.patch('/admin/suppliers/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateSupplierRequestSchema.parse(request.body);
    if (!(await prisma.supplier.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Supplier not found' } });
    }
    if (input.gasTypeIds) {
      const known = await prisma.gasType.count({ where: { id: { in: input.gasTypeIds } } });
      if (known !== new Set(input.gasTypeIds).size) {
        return reply.code(400).send({
          error: { code: 'UNKNOWN_GAS_TYPE', message: 'One of those gases no longer exists.' },
        });
      }
    }
    try {
      const supplier = await prisma.$transaction(async (tx) => {
        // The gases it offers: replaced as a set. Only the pairings change — what the
        // batch form offers from now on — never a batch already booked.
        if (input.gasTypeIds) {
          const wanted = [...new Set(input.gasTypeIds)];
          await tx.gasSupplier.deleteMany({
            where: { supplierId: id, gasTypeId: { notIn: wanted } },
          });
          await tx.gasSupplier.createMany({
            data: wanted.map((gasTypeId) => ({ gasTypeId, supplierId: id })),
            skipDuplicates: true,
          });
        }
        return tx.supplier.update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.active !== undefined ? { active: input.active } : {}),
          },
          include: supplierInclude,
        });
      });
      const body: AdminSupplierResponse = { supplier: toSupplierDto(supplier) };
      return body;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply.code(409).send({
          error: { code: 'SUPPLIER_EXISTS', message: 'A supplier with that name already exists.' },
        });
      }
      throw err;
    }
  });

  app.get('/admin/suppliers/:id/impact', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.supplier.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Supplier not found' } });
    }
    const body: DeletionImpactResponse = { impact: await supplierImpact() };
    return body;
  });

  app.delete('/admin/suppliers/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.supplier.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Supplier not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteSupplier(id, request.log) };
    return body;
  });

  // ----------------------------------------------------- clients and locations

  // ----------------------------------------------- the client directory

  /**
   * Clients and the places they take delivery at.
   *
   * This is reference data, and it is what the batch form's Site and Location boxes
   * read. It replaced a screen that listed PROJECTS and called them clients, which was
   * the honest reflection of a schema where a site belonged to a project: "Delmas"
   * under 4521 and "Delmas" under 4522 were unrelated rows, nothing could group them,
   * and a misspelling was invisible forever.
   *
   * Deleting from here is genuinely destructive — a client's projects and their whole
   * delivery history go with it — so every route has its `/impact` twin, as everywhere
   * else in this console.
   */
  const directoryInclude = {
    sites: {
      orderBy: { location: 'asc' as const },
      include: { _count: { select: { batches: true } } },
    },
    _count: { select: { projects: true } },
  } as const;

  type DirectoryRow = {
    id: string;
    name: string;
    active: boolean;
    createdAt: Date;
    sites: { id: string; location: string; _count: { batches: number } }[];
    _count: { projects: number };
  };

  const toClientDto = (c: DirectoryRow, batchCount: number): AdminClientDto => ({
    id: c.id,
    name: c.name,
    active: c.active,
    createdAt: c.createdAt.toISOString(),
    locations: c.sites.map((s) => ({
      id: s.id,
      location: s.location,
      batchCount: s._count.batches,
    })),
    projectCount: c._count.projects,
    batchCount,
  });

  /** Batches per client, in one grouped query rather than one per row. */
  const batchCountsByClient = async (clientIds: string[]): Promise<Map<string, number>> => {
    if (clientIds.length === 0) return new Map();
    const rows = await prisma.$queryRaw<{ clientId: string; count: bigint }[]>`
      SELECT p."clientId" AS "clientId", COUNT(b.*)::bigint AS count
      FROM "Project" p
      JOIN "Batch" b ON b."projectId" = p."id"
      WHERE p."clientId" = ANY(${clientIds})
      GROUP BY p."clientId"
    `;
    return new Map(rows.map((r) => [r.clientId, Number(r.count)]));
  };

  app.get('/admin/clients', adminOnly, async () => {
    const rows = await prisma.client.findMany({
      include: directoryInclude,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    const counts = await batchCountsByClient(rows.map((r) => r.id));
    const body: AdminClientsResponse = {
      clients: rows.map((c) => toClientDto(c, counts.get(c.id) ?? 0)),
    };
    return body;
  });

  /**
   * Add a client, optionally with its first location.
   *
   * A name that already exists is NOT an error — it is the common case. The screen
   * asks "add this location to the existing McCains?" and the caller comes back with
   * `attachToExisting`, which is what turns two people typing McCains into one client
   * with two sites instead of a duplicate. Refusing outright would leave them stuck;
   * silently merging would hide that they had matched someone else's customer.
   */
  app.post('/admin/clients', adminOnly, async (request, reply) => {
    const input = createClientRequestSchema.parse(request.body);

    const existing = await prisma.client.findFirst({
      where: { name: { equals: input.name, mode: 'insensitive' } },
      include: directoryInclude,
    });

    if (existing && !input.attachToExisting) {
      return reply.code(409).send({
        error: {
          code: 'CLIENT_EXISTS',
          message: `${existing.name} is already in the directory.`,
          // The screen needs these to phrase its question — which client, and what
          // they already have — without a second round trip.
          details: {
            clientId: existing.id,
            name: existing.name,
            locations: existing.sites.map((s) => s.location),
          },
        },
      });
    }

    const client = existing ?? (await prisma.client.create({ data: { name: input.name } }));
    if (input.location) {
      // Idempotent on the place: adding Durban twice is the same end state.
      const site = await prisma.site.findFirst({
        where: { clientId: client.id, location: { equals: input.location, mode: 'insensitive' } },
      });
      if (!site) {
        await prisma.site.create({ data: { clientId: client.id, location: input.location } });
      }
    }

    const fresh = await prisma.client.findUniqueOrThrow({
      where: { id: client.id },
      include: directoryInclude,
    });
    const counts = await batchCountsByClient([client.id]);
    const body: AdminClientResponse = { client: toClientDto(fresh, counts.get(client.id) ?? 0) };
    return reply.code(existing ? 200 : 201).send(body);
  });

  /** Rename, or retire from the pickers without touching a single delivery. */
  app.patch('/admin/clients/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateClientRequestSchema.parse(request.body);
    if (!(await prisma.client.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
    }
    try {
      await prisma.client.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return reply.code(409).send({
          error: { code: 'CLIENT_EXISTS', message: 'Another client already has that name.' },
        });
      }
      throw err;
    }
    const fresh = await prisma.client.findUniqueOrThrow({
      where: { id },
      include: directoryInclude,
    });
    const counts = await batchCountsByClient([id]);
    const body: AdminClientResponse = { client: toClientDto(fresh, counts.get(id) ?? 0) };
    return body;
  });

  app.get('/admin/clients/:id/impact', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.client.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
    }
    const body: DeletionImpactResponse = { impact: await clientImpact(id) };
    return body;
  });

  /** The client, every job for them, and every place they take delivery at. */
  app.delete('/admin/clients/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.client.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteClient(id, request.log) };
    return body;
  });

  app.get('/admin/clients/:id/locations/:siteId/impact', adminOnly, async (request, reply) => {
    const { id, siteId } = request.params as { id: string; siteId: string };
    const site = await prisma.site.findUnique({ where: { id: siteId } });
    if (!site || site.clientId !== id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Site not found' } });
    }
    const body: DeletionImpactResponse = { impact: await siteImpact(siteId) };
    return body;
  });

  /** One location of a client. */
  app.delete('/admin/clients/:id/locations/:siteId', adminOnly, async (request, reply) => {
    const { id, siteId } = request.params as { id: string; siteId: string };
    const site = await prisma.site.findUnique({ where: { id: siteId } });
    // Checked against the client in the path, not just by id: a mistyped site id that
    // happens to exist under a DIFFERENT client must not silently delete that one.
    if (!site || site.clientId !== id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Site not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteSite(siteId, request.log) };
    return body;
  });

  /** Every location of a client, keeping the client itself. */
  app.delete('/admin/clients/:id/locations', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.client.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
    }
    const body: DeletionResponse = {
      deleted: true,
      impact: await deleteAllSitesOfClient(id, request.log),
    };
    return body;
  });

  // ------------------------------------------------------------- projects

  /**
   * Jobs, and deleting one along with its deliveries.
   *
   * Separate from the directory on purpose. A client and its locations are reference
   * data an admin edits without consequence; a project carries batches, signed
   * delivery notes and the movement log, and deleting one destroys them. Putting the
   * two controls on one screen would sit the irreversible action next to the routine
   * one and rely on the label to keep them apart.
   */
  app.get('/admin/projects', adminOnly, async () => {
    const rows = await prisma.project.findMany({
      include: {
        client: { select: { id: true, name: true } },
        projectManager: { select: { name: true } },
        _count: { select: { batches: true } },
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });
    const body: AdminProjectsResponse = {
      projects: rows.map((p) => ({
        id: p.id,
        projectNumber: p.projectNumber,
        status: p.status,
        clientId: p.client.id,
        clientName: p.client.name,
        projectManagerName: p.projectManager.name,
        batchCount: p._count.batches,
        createdAt: p.createdAt.toISOString(),
      })),
    };
    return body;
  });

  /**
   * One batch, on its own — for a batch booked in wrong that has to be redone. The
   * project, client and sites are left exactly as they are.
   */
  app.get('/admin/batches/:id/impact', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.batch.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Batch not found' } });
    }
    const body: DeletionImpactResponse = { impact: await batchImpact(id) };
    return body;
  });

  app.delete('/admin/batches/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.batch.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Batch not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteBatch(id, request.log) };
    return body;
  });

  app.get('/admin/projects/:id/impact', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.project.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Project not found' } });
    }
    const body: DeletionImpactResponse = { impact: await projectImpact(id) };
    return body;
  });

  app.delete('/admin/projects/:id', adminOnly, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await prisma.project.findUnique({ where: { id } }))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Project not found' } });
    }
    const body: DeletionResponse = { deleted: true, impact: await deleteProject(id, request.log) };
    return body;
  });
}

/**
 * The events a cylinder can carry and still count as "never touched".
 *
 * INTAKE is the booking-in. INITIALIZE is the first scan, which proves the printed
 * label is physically on the cylinder — it records that the cylinder was SEEN where it
 * already was, and moves nothing. Treating it as history would be a quiet disaster
 * now that initialization is mandatory before anything can move: every batch in a
 * usable state would carry it, so admins could never correct any batch that had got
 * past its first day. A correction is refused because a cylinder went somewhere, not
 * because somebody looked at it.
 */
const NO_HISTORY_TYPES: MovementType[] = ['INTAKE', 'INITIALIZE'];

/**
 * Proves every cylinder on a line is still exactly as it was booked in — at stores,
 * not returned, and carrying nothing but its INTAKE and INITIALIZE events. Anything
 * else means the line has a history, and history is not editable.
 */
async function assertLineUntouched(
  tx: Prisma.TransactionClient,
  lineId: string,
  what: string,
): Promise<void> {
  const moved = await tx.cylinder.count({
    where: {
      batchLineId: lineId,
      OR: [
        { status: { not: 'IN_STORES' } },
        { currentSiteId: { not: null } },
        { movementEvents: { some: { type: { notIn: NO_HISTORY_TYPES } } } },
      ],
    },
  });
  if (moved > 0) {
    throw new ImmutableHistoryError(
      'CYLINDERS_ALREADY_MOVED',
      `Cannot ${what}: ${moved} of its cylinders have already been transferred or returned. ` +
        `Their movement history is a record of where they physically went.`,
    );
  }
}

/** Resolve a gas/supplier pair the same way batch creation does. */
async function resolvePair(
  tx: Prisma.TransactionClient,
  gasTypeId: string,
  supplierId: string,
): Promise<{ gasType: { id: string; name: string; prefix: string }; supplierName: string }> {
  const gasType = await tx.gasType.findUnique({ where: { id: gasTypeId } });
  if (!gasType || !gasType.active) {
    throw new ImmutableHistoryError('INVALID_GAS_TYPE', 'Unknown or inactive gas type');
  }
  const supplier = await tx.supplier.findFirst({
    where: { id: supplierId, active: true, gasTypes: { some: { gasTypeId } } },
  });
  if (!supplier) {
    throw new ImmutableHistoryError(
      'INVALID_SUPPLIER',
      `Unknown supplier, or not a supplier of ${gasType.name}`,
    );
  }
  return { gasType, supplierName: supplier.name };
}

interface LineEditCtx {
  tx: Prisma.TransactionClient;
  batchId: string;
  userId: string;
  year: number;
  changes: Change[];
}

type LineEdit = {
  id?: string;
  gasTypeId?: string;
  supplierId?: string;
  quantity?: number;
  initialDeliveryPoint?: string;
};

/**
 * Book `count` fresh cylinders onto a line, with their INTAKE events.
 *
 * Adding a cylinder to a batch that was already initialized also **un-initializes the
 * batch**. `Batch.initializedAt` means "every cylinder in this batch has had its
 * printed label scanned back off it", and these new ones have not — nobody has even
 * printed their labels yet. Leaving the flag set would let a cylinder that was never
 * physically seen ride out of the yard on a scan somebody did of a different cylinder
 * last week, which is precisely the hole initialization exists to close. So the batch
 * drops back to needing a fresh first scan, and the amendment says so.
 */
async function createCylinders(
  ctx: LineEditCtx,
  args: { lineId: string; gasTypeId: string; prefix: string; count: number },
): Promise<string[]> {
  const { tx, batchId, userId, year, changes } = ctx;
  const serials = await allocateSerials(tx, args.prefix, year, args.count);
  const rows = serials.map((serialCode) => ({
    id: randomUUID(),
    serialCode,
    batchId,
    batchLineId: args.lineId,
    gasTypeId: args.gasTypeId,
    status: 'IN_STORES' as const,
  }));
  await tx.cylinder.createMany({ data: rows });
  await tx.movementEvent.createMany({
    data: rows.map((c) => ({
      cylinderId: c.id,
      type: 'INTAKE' as const,
      userId,
      deviceAt: new Date(),
    })),
  });

  const cleared = await tx.batch.updateMany({
    where: { id: batchId, initializedAt: { not: null } },
    data: { initializedAt: null },
  });
  if (cleared.count > 0) {
    changes.push({
      field: 'Activation',
      from: 'Activated',
      to: 'Must be activated again — cylinders were added',
    });
  }
  return serials;
}

async function editLine(ctx: LineEditCtx, edit: LineEdit): Promise<void> {
  const { tx, changes } = ctx;
  const line = await tx.batchLine.findUnique({
    where: { id: edit.id! },
    include: { gasType: true },
  });
  if (!line || line.batchId !== ctx.batchId) {
    throw new ImmutableHistoryError('UNKNOWN_LINE', 'That line is not on this batch');
  }

  const label = line.gasType.name;

  // Paperwork: correctable whatever has happened to the cylinders.
  if (edit.supplierId && edit.supplierId !== line.supplierId) {
    const { supplierName } = await resolvePair(
      tx,
      edit.gasTypeId ?? line.gasTypeId,
      edit.supplierId,
    );
    await tx.batchLine.update({
      where: { id: line.id },
      data: { supplierId: edit.supplierId, supplierName },
    });
    changes.push({ field: `${label} supplier`, from: line.supplierName, to: supplierName });
  }
  if (edit.initialDeliveryPoint && edit.initialDeliveryPoint !== line.initialDeliveryPoint) {
    await tx.batchLine.update({
      where: { id: line.id },
      data: { initialDeliveryPoint: edit.initialDeliveryPoint },
    });
    changes.push({
      field: `${label} delivery point`,
      from: line.initialDeliveryPoint,
      to: edit.initialDeliveryPoint,
    });
  }

  // Gas: rewrites every serial on the line, because the prefix encodes the gas. Only
  // while nothing has moved — and the labels already printed become wrong, so the
  // caller is expected to re-send the QR sheet afterwards.
  if (edit.gasTypeId && edit.gasTypeId !== line.gasTypeId) {
    await assertLineUntouched(tx, line.id, `change the gas on the ${label} line`);
    const supplierId = edit.supplierId ?? line.supplierId;
    if (!supplierId) {
      throw new ImmutableHistoryError('INVALID_SUPPLIER', 'Choose a supplier for the new gas type');
    }
    const { gasType, supplierName } = await resolvePair(tx, edit.gasTypeId, supplierId);

    const existing = await tx.cylinder.findMany({
      where: { batchLineId: line.id },
      select: { id: true },
      orderBy: { serialCode: 'asc' },
    });
    const serials = await allocateSerials(tx, gasType.prefix, ctx.year, existing.length);
    for (const [i, cyl] of existing.entries()) {
      await tx.cylinder.update({
        where: { id: cyl.id },
        data: { serialCode: serials[i]!, gasTypeId: gasType.id },
      });
    }
    await tx.batchLine.update({
      where: { id: line.id },
      data: { gasTypeId: gasType.id, supplierId, supplierName },
    });
    changes.push({ field: 'Gas type', from: label, to: gasType.name });
    changes.push({
      field: 'Serials re-issued',
      from: `${existing.length} × ${label}`,
      to: serials.length > 0 ? `${serials[0]}–${serials[serials.length - 1]}` : '—',
    });
  }

  // Quantity: up allocates; down deletes, and only what has never moved.
  if (edit.quantity !== undefined && edit.quantity !== line.quantity) {
    const current = await tx.cylinder.count({ where: { batchLineId: line.id } });
    const gasTypeId = edit.gasTypeId ?? line.gasTypeId;
    const gasType = await tx.gasType.findUniqueOrThrow({ where: { id: gasTypeId } });

    if (edit.quantity > current) {
      await createCylinders(ctx, {
        lineId: line.id,
        gasTypeId,
        prefix: gasType.prefix,
        count: edit.quantity - current,
      });
    } else {
      // Drop from the end, and only cylinders with no history at all.
      const wanted = current - edit.quantity;
      const droppable = await tx.cylinder.findMany({
        where: {
          batchLineId: line.id,
          status: 'IN_STORES',
          currentSiteId: null,
          movementEvents: { every: { type: { in: NO_HISTORY_TYPES } } },
        },
        select: { id: true },
        orderBy: { serialCode: 'desc' },
        take: wanted,
      });
      if (droppable.length < wanted) {
        throw new ImmutableHistoryError(
          'CYLINDERS_ALREADY_MOVED',
          `Cannot reduce the ${label} line to ${edit.quantity}: only ${droppable.length} of its ` +
            `cylinders have never moved. The rest have a movement history.`,
        );
      }
      const ids = droppable.map((c) => c.id);
      await tx.movementEvent.deleteMany({ where: { cylinderId: { in: ids } } });
      await tx.cylinder.deleteMany({ where: { id: { in: ids } } });
    }

    await tx.batchLine.update({ where: { id: line.id }, data: { quantity: edit.quantity } });
    changes.push({
      field: `${label} quantity`,
      from: String(line.quantity),
      to: String(edit.quantity),
    });
  }
}

async function addLine(ctx: LineEditCtx, edit: LineEdit): Promise<void> {
  const { tx, changes } = ctx;
  if (!edit.gasTypeId || !edit.supplierId || !edit.quantity || !edit.initialDeliveryPoint) {
    throw new ImmutableHistoryError(
      'INCOMPLETE_LINE',
      'A new line needs a gas, a supplier, a quantity and a delivery point',
    );
  }
  const { gasType, supplierName } = await resolvePair(tx, edit.gasTypeId, edit.supplierId);

  const line = await tx.batchLine.create({
    data: {
      batchId: ctx.batchId,
      gasTypeId: gasType.id,
      supplierId: edit.supplierId,
      supplierName,
      quantity: edit.quantity,
      initialDeliveryPoint: edit.initialDeliveryPoint,
    },
  });
  await createCylinders(ctx, {
    lineId: line.id,
    gasTypeId: gasType.id,
    prefix: gasType.prefix,
    count: edit.quantity,
  });
  changes.push({
    field: 'Line added',
    from: '—',
    to: `${edit.quantity} × ${gasType.name} (${supplierName})`,
  });
}
