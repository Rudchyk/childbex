import {
  projectActor,
  requireProjectClinicalReviewer,
  requireProjectAdmin,
  trustedProjectRoles,
  validProjectId,
} from './project-access.service';
import type { Ctx } from '../api/v1/lib/types';

const actor = (realm: string[] = [], clients: Record<string, string[]> = {}) =>
  ({
    req: {
      kauth: {
        grant: {
          access_token: {
            content: {
              sub: 'synthetic-subject',
              realm_access: { roles: realm },
              resource_access: Object.fromEntries(
                Object.entries(clients).map(([name, roles]) => [
                  name,
                  { roles },
                ])
              ),
            },
          },
        },
      },
    },
  } as unknown as Ctx);

describe('project access role scope', () => {
  it('accepts configured realm/client roles and ignores unrelated clients', () => {
    const token = {
      sub: 'synthetic-subject',
      realm_access: { roles: ['doctor'] },
      resource_access: {
        childbex: { roles: ['admin'] },
        unrelated: { roles: ['principle'] },
      },
    };
    expect([...trustedProjectRoles(token, 'childbex')]).toEqual([
      'doctor',
      'admin',
    ]);
    expect([...trustedProjectRoles(token, 'another-client')]).toEqual([
      'doctor',
    ]);
  });

  it('rejects invalid project UUIDs before a database lookup', () => {
    expect(validProjectId('not-a-uuid')).toBe(false);
    expect(validProjectId('99999999-9999-4999-8999-000000000001')).toBe(true);
  });

  it('matches dashboard:admin without accepting realm or unrelated-client admin', () => {
    expect(() => requireProjectAdmin(actor(['admin']))).toThrow();
    expect(() =>
      requireProjectAdmin(actor([], { unrelated: ['admin'] }))
    ).toThrow();
    expect(() => projectActor(actor())).toThrow();
    expect(
      requireProjectAdmin(actor([], { dashboard: ['admin'] }))
    ).toMatchObject({
      admin: true,
      clinical: false,
    });
  });

  it('keeps clinical roles separate for realm-only and mixed tokens', () => {
    expect(projectActor(actor(['doctor']))).toMatchObject({
      admin: false,
      clinical: true,
    });
    expect(projectActor(actor(['doctor', 'admin']))).toMatchObject({
      admin: false,
      clinical: true,
    });
    expect(
      projectActor(actor(['doctor'], { dashboard: ['admin'] }))
    ).toMatchObject({ admin: true, clinical: true });
  });

  it('allows only doctor or principle without dashboard administration to write clinically', () => {
    expect(requireProjectClinicalReviewer(actor(['doctor']))).toMatchObject({
      id: 'synthetic-subject',
    });
    expect(requireProjectClinicalReviewer(actor(['principle']))).toMatchObject({
      id: 'synthetic-subject',
    });
    for (const context of [
      actor(['user']),
      actor([], { dashboard: ['admin'] }),
      actor(['doctor'], { dashboard: ['admin'] }),
    ]) {
      expect(() => requireProjectClinicalReviewer(context)).toThrow();
    }
  });
});
