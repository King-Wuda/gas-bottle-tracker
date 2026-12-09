import { describe, it, expect } from 'vitest';
import { canOverrideEvidence, roleSchema } from '../src/schemas/common';
import { loginRequestSchema, userDtoSchema } from '../src/schemas/auth';

describe('shared schemas', () => {
  it('roleSchema matches the Prisma Role enum set (parity guard)', () => {
    // Mirror of `enum Role` in apps/api/prisma/schema.prisma. If the schema.prisma
    // enum changes, update both and this test keeps them honest.
    const prismaRoleValues = [
      'TECHNICIAN',
      'SUBCONTRACTOR',
      'STORES_MANAGER',
      'PROJECT_MANAGER',
    ].sort();
    expect([...roleSchema.options].sort()).toEqual(prismaRoleValues);
  });

  it('loginRequestSchema rejects a bad email', () => {
    expect(loginRequestSchema.safeParse({ email: 'nope', password: 'x' }).success).toBe(false);
    expect(loginRequestSchema.safeParse({ email: 'a@b.co', password: 'x' }).success).toBe(true);
  });

  it('userDtoSchema strips unknown keys like passwordHash', () => {
    const parsed = userDtoSchema.parse({
      id: '1',
      email: 'a@b.co',
      name: 'A',
      role: 'PROJECT_MANAGER',
      company: null,
      active: true,
      passwordHash: 'leak',
    });
    expect(parsed).not.toHaveProperty('passwordHash');
  });
});

describe('canOverrideEvidence', () => {
  it('lets a project manager override anything', () => {
    for (const kind of ['transfer', 'return', 'initialization'] as const) {
      expect(canOverrideEvidence('PROJECT_MANAGER', kind)).toBe(true);
    }
  });

  it('lets a stores manager override a transfer or a return, never an activation', () => {
    expect(canOverrideEvidence('STORES_MANAGER', 'transfer')).toBe(true);
    expect(canOverrideEvidence('STORES_MANAGER', 'return')).toBe(true);
    expect(canOverrideEvidence('STORES_MANAGER', 'initialization')).toBe(false);
  });

  it('refuses technicians and subcontractors everything', () => {
    for (const role of ['TECHNICIAN', 'SUBCONTRACTOR'] as const) {
      for (const kind of ['transfer', 'return', 'initialization'] as const) {
        expect(canOverrideEvidence(role, kind)).toBe(false);
      }
    }
  });
});
