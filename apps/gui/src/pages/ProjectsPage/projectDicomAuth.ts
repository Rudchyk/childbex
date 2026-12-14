import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../auth/projectCapabilities';
import { currentProjectSession } from '../../auth/projectSession';
import { ensureFreshToken, tokenSubject } from '../../auth/reauth';
import type { ProjectSeriesContext } from '../../store/apis/lib/projectApi';

const DICOM_TOKEN_MIN_VALIDITY_SECONDS = 240;

/** DWV captures these headers once for its queued load; bind them to the route and session. */
export const projectDicomAuthorization = (
  context: ProjectSeriesContext,
  pathname: string
) => {
  const isCurrent = () => {
    const auth = window.keycloak;
    const active = currentProjectSession();
    return (
      window.location.pathname === pathname &&
      !!auth?.token &&
      active?.generation === context.sessionKey &&
      active.adapter === auth &&
      active.token === auth.token &&
      tokenSubject(auth.token) === context.subject &&
      active.signature ===
        projectCapabilitySignature(tokenClaims(auth.token), auth.clientId)
    );
  };
  const getHeaders = async (): Promise<Record<string, string>> => {
    if (!isCurrent()) return {};
    await ensureFreshToken(window.keycloak, DICOM_TOKEN_MIN_VALIDITY_SECONDS);
    return isCurrent()
      ? { authorization: `Bearer ${window.keycloak?.token}` }
      : {};
  };
  return { isCurrent, getHeaders };
};
