import { DASHBOARD_CLIENT_ID } from './clientConfig';

type Claims = {
  sub?: unknown;
  name?: unknown;
  realm_access?: { roles?: unknown };
  resource_access?: Record<string, { roles?: unknown } | undefined>;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((role): role is string => typeof role === 'string')
    : [];

export const projectCapabilities = (
  claims: Claims | undefined,
  clientId = DASHBOARD_CLIENT_ID
) => {
  const subject =
    typeof claims?.sub === 'string' && claims.sub ? claims.sub : undefined;
  const roles = [
    ...new Set([
      ...strings(claims?.realm_access?.roles),
      ...strings(claims?.resource_access?.[clientId]?.roles),
    ]),
  ].sort();
  const technicalAdmin = strings(
    claims?.resource_access?.dashboard?.roles
  ).includes('admin');
  const archiveRead =
    !!subject &&
    (technicalAdmin ||
      roles.some(
        (role) => role === 'user' || role === 'doctor' || role === 'principle'
      ));
  const clinicalReview =
    archiveRead &&
    !technicalAdmin &&
    (roles.includes('doctor') || roles.includes('principle'));
  return { subject, roles, technicalAdmin, archiveRead, clinicalReview };
};

/** Changes when a subject or trusted role scope changes; never contains a token. */
export const projectCapabilitySignature = (
  claims: Claims | undefined,
  clientId = DASHBOARD_CLIENT_ID
) => {
  const capability = projectCapabilities(claims, clientId);
  return capability.subject
    ? JSON.stringify([
        capability.subject,
        capability.roles,
        capability.technicalAdmin,
      ])
    : undefined;
};

export const tokenClaims = (token: string | undefined): Claims | undefined => {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(
      base64.length + ((4 - (base64.length % 4)) % 4),
      '='
    );
    const binary =
      typeof atob === 'function'
        ? atob(padded)
        : Buffer.from(padded, 'base64').toString('binary');
    const json =
      typeof TextDecoder === 'function'
        ? new TextDecoder().decode(
            Uint8Array.from(binary, (char) => char.charCodeAt(0))
          )
        : Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json) as Claims;
  } catch {
    return undefined;
  }
};
