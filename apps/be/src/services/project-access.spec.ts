import { trustedProjectRoles, validProjectId } from './project-access.service';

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
});
