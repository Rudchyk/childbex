import { authorizedGeneration, ensureFreshToken } from '../../auth/reauth';
import type { ProjectSeriesContext } from '../../store/apis/lib/projectApi';

const DICOM_TOKEN_MIN_VALIDITY_SECONDS = 240;

/** DWV captures these headers once for its queued load; bind them to the route and session. */
export const projectDicomAuthorization = (
  context: ProjectSeriesContext,
  pathname: string
) => {
  const isAuthorizedSession = () => {
    const generation = authorizedGeneration(window.keycloak, context.subject);
    return generation !== undefined && generation === context.sessionKey;
  };
  // POP changes the browser URL before React Router asks whether to block it.
  // Only DICOM requests require the original pathname; draft ownership does not.
  const isCurrent = () =>
    window.location.pathname === pathname && isAuthorizedSession();
  const getHeaders = async (): Promise<Record<string, string>> => {
    if (!isCurrent()) return {};
    await ensureFreshToken(window.keycloak, DICOM_TOKEN_MIN_VALIDITY_SECONDS);
    return isCurrent()
      ? { authorization: `Bearer ${window.keycloak?.token}` }
      : {};
  };
  return { isAuthorizedSession, isCurrent, getHeaders };
};
