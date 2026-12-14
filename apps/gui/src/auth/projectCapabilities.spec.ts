import {
  projectCapabilities,
  projectCapabilitySignature,
  tokenClaims,
} from './projectCapabilities';

const token = (claims: object) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const sub = 'reviewer-synthetic';

describe('trusted project capabilities', () => {
  it('grants technical administration only to dashboard:admin', () => {
    const realm = projectCapabilities({
      sub,
      realm_access: { roles: ['admin'] },
    });
    const unrelated = projectCapabilities({
      sub,
      resource_access: { other: { roles: ['admin'] } },
    });
    const dashboard = projectCapabilities({
      sub,
      resource_access: { dashboard: { roles: ['admin'] } },
    });
    expect(realm.technicalAdmin).toBe(false);
    expect(unrelated.technicalAdmin).toBe(false);
    expect(dashboard.technicalAdmin).toBe(true);
    expect(dashboard.archiveRead).toBe(true);
    expect(dashboard.clinicalReview).toBe(false);
  });

  it('supports trusted realm and configured-client doctor/principle roles', () => {
    expect(
      projectCapabilities({ sub, realm_access: { roles: ['doctor'] } })
        .clinicalReview
    ).toBe(true);
    expect(
      projectCapabilities({
        sub,
        resource_access: { dashboard: { roles: ['principle'] } },
      }).clinicalReview
    ).toBe(true);
    expect(
      projectCapabilities({
        sub,
        resource_access: { other: { roles: ['doctor'] } },
      }).archiveRead
    ).toBe(false);
    expect(
      projectCapabilities(
        { sub, resource_access: { app: { roles: ['doctor'] } } },
        'app'
      ).clinicalReview
    ).toBe(true);
    expect(
      projectCapabilities({ sub, realm_access: { roles: ['user'] } })
        .archiveRead
    ).toBe(true);
  });

  it('blocks clinical review for a mixed technical-admin token', () => {
    const capabilities = projectCapabilities({
      sub,
      realm_access: { roles: ['doctor'] },
      resource_access: { dashboard: { roles: ['admin'] } },
    });
    expect(capabilities.technicalAdmin).toBe(true);
    expect(capabilities.clinicalReview).toBe(false);
  });

  it('fails closed without an authenticated subject and changes scope on role changes', () => {
    expect(
      projectCapabilities({ realm_access: { roles: ['doctor'] } }).archiveRead
    ).toBe(false);
    const doctor = { sub, realm_access: { roles: ['doctor'] } };
    const user = { sub, realm_access: { roles: ['user'] } };
    expect(projectCapabilitySignature(doctor)).not.toBe(
      projectCapabilitySignature(user)
    );
    expect(projectCapabilitySignature({ ...doctor, sub: 'other' })).not.toBe(
      projectCapabilitySignature(doctor)
    );
    expect(projectCapabilitySignature(undefined)).toBeUndefined();
  });

  it('reads synthetic JWT claims and rejects malformed tokens', () => {
    expect(tokenClaims(token({ sub }))?.sub).toBe(sub);
    expect(tokenClaims('bad')).toBeUndefined();
  });
});
