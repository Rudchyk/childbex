import type {
  BaseQueryFn,
  FetchArgs,
  FetchBaseQueryError,
} from '@reduxjs/toolkit/query/react';
import { projectCapabilitySignature, tokenClaims } from './projectCapabilities';
import { DASHBOARD_CLIENT_ID } from './clientConfig';
import {
  currentProjectSession,
  endProjectSession,
  isCurrentProjectClinicalWorkspace,
  trackProjectRefresh,
  type ProjectClinicalWorkspaceScope,
} from './projectSession';

/** The part of keycloak-js used for API authentication. */
export interface TokenSource {
  token?: string;
  /** Refreshes when the token expires within `minValidity` s; -1 forces. */
  updateToken(minValidity: number): Promise<boolean>;
}

/** Tokens sent to the API stay valid at least this long (clock skew, latency). */
export const MIN_TOKEN_VALIDITY_SECONDS = 30;

/**
 * Proactively refreshes a token that is about to expire. Failures are left
 * to the 401 handling below (and to keycloak-js, which clears the token and
 * signals logout when the refresh token itself is rejected).
 */
export const ensureFreshToken = async (
  auth: TokenSource | undefined,
  minValidity = MIN_TOKEN_VALIDITY_SECONDS
) => {
  if (!auth?.token) return;
  try {
    await trackProjectRefresh(auth, () => auth.updateToken(minValidity));
  } catch {
    // Handled when the API answers 401.
  }
};

export interface TokenRefresher {
  /**
   * Called after the API rejected `tokenUsed` with 401. Resolves `true` when
   * a new token is available (the request may be retried once). Concurrent
   * callers share a single refresh; a failed refresh ends the session once.
   */
  recover(tokenUsed: string | undefined, sessionKey?: string): Promise<boolean>;
}

export const createTokenRefresher = (
  getAuth: () => TokenSource | undefined,
  onSessionExpired: () => void
): TokenRefresher => {
  let inFlight: { key?: string; promise: Promise<boolean> } | undefined;
  let expiredNotified = false;
  let notifiedGeneration: string | undefined;

  const refresh = async () => {
    const auth = getAuth();
    if (!auth) return false;
    try {
      // Forced: the server rejected the token even if the client
      // considers it valid (e.g. clock difference).
      await trackProjectRefresh(auth, () => auth.updateToken(-1));
      return !!auth.token;
    } catch {
      return false;
    }
  };

  return {
    async recover(tokenUsed, sessionKey) {
      if (sessionKey && currentProjectSession()?.generation !== sessionKey)
        return false;
      const generation = sessionKey ?? currentProjectSession()?.generation;
      if (notifiedGeneration !== generation) {
        notifiedGeneration = generation;
        expiredNotified = false;
      }
      const current = getAuth()?.token;
      // Another request already refreshed the token meanwhile.
      if (current && current !== tokenUsed) return true;

      // Do not join an adapter refresh started by a previous authorization
      // generation. A new 401 may be reported, but the old failure cannot
      // expire or retry the newer session's request.
      if (inFlight && inFlight.key !== generation) return false;

      if (!inFlight) {
        const pending = refresh().finally(() => {
          if (inFlight?.promise === pending) inFlight = undefined;
        });
        inFlight = { key: generation, promise: pending };
      }
      const ok = await inFlight.promise;
      if (generation && currentProjectSession()?.generation !== generation)
        return false;
      if (!ok && getAuth()?.token && getAuth()?.token !== tokenUsed)
        return false;
      if (ok) {
        expiredNotified = false;
      } else if (!expiredNotified) {
        expiredNotified = true;
        onSessionExpired();
      }
      return ok;
    },
  };
};

type ApiBaseQuery = BaseQueryFn<
  string | FetchArgs,
  unknown,
  FetchBaseQueryError
>;

/** The authenticated subject (JWT `sub`) of a token; undefined if unreadable. */
export const tokenSubject = (token: string | undefined): string | undefined => {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(
      base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    );
    // UTF-8, as keycloak-js decodes it (tokenParsed.sub).
    const json = new TextDecoder().decode(
      Uint8Array.from(binary, (char) => char.charCodeAt(0))
    );
    const sub = (JSON.parse(json) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub ? sub : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The authorization generation (#100) `auth` owns for `subject` now: its
 * token, adapter and trusted capabilities are exactly the registered ones and
 * the token is that subject's. Undefined: nothing may be sent with it.
 */
export const authorizedGeneration = (
  auth: (TokenSource & { clientId?: string }) | undefined,
  subject: string
): string | undefined => {
  const active = currentProjectSession();
  return auth?.token &&
    active &&
    active.adapter === auth &&
    active.token === auth.token &&
    tokenSubject(auth.token) === subject &&
    active.signature ===
      projectCapabilitySignature(
        tokenClaims(auth.token),
        auth.clientId ?? DASHBOARD_CLIENT_ID
      )
    ? active.generation
    : undefined;
};

/**
 * A request prepared for one user: sent (and retried after a 401) only while
 * the token is that user's. A refreshed token of the same user is fine.
 */
export interface SubjectBoundArgs extends FetchArgs {
  subject: string;
  /** Scoped calls bind one runtime authorization generation. */
  sessionKey?: string;
  /** Client-only clinical lease; never forwarded to HTTP. */
  clinicalScope?: ProjectClinicalWorkspaceScope & {
    completionVersion?: number;
  };
}

export const SUBJECT_CHANGED = 'SUBJECT_CHANGED';

const sessionClosed: FetchBaseQueryError = {
  status: 'CUSTOM_ERROR',
  error: 'the session ended, so it was not sent',
};

const subjectChanged: FetchBaseQueryError = {
  status: 'CUSTOM_ERROR',
  error: 'the signed-in user changed, so it was not sent',
  data: { code: SUBJECT_CHANGED },
};

/**
 * Wraps a base query: refreshes a token about to expire before sending, and
 * on 401 refreshes once and retries the original request once. A second 401,
 * network errors and failed refreshes are returned to the caller as they are
 * (no reloads, no redirect loops). A request bound to a subject
 * (`SubjectBoundArgs`) is never sent, nor retried, with another user's token.
 */
export const createReauthBaseQuery = (
  baseQuery: ApiBaseQuery,
  {
    getAuth,
    refresher,
  }: {
    getAuth: () => TokenSource | undefined;
    refresher: TokenRefresher;
  }
): ApiBaseQuery => {
  return async (args, api, extraOptions) => {
    let request = args;
    let subject: string | undefined;
    let sessionKey: string | undefined;
    let clinicalScope: SubjectBoundArgs['clinicalScope'];
    if (typeof args === 'object' && 'subject' in args) {
      // Never passed on to fetch.
      ({ subject, sessionKey, clinicalScope, ...request } =
        args as SubjectBoundArgs);
    }
    const matchesScope = () => {
      if (subject === undefined) return true;
      if (
        clinicalScope &&
        (clinicalScope.subject !== subject ||
          clinicalScope.sessionKey !== sessionKey ||
          !isCurrentProjectClinicalWorkspace(clinicalScope))
      )
        return false;
      const auth = getAuth();
      if (tokenSubject(auth?.token) !== subject) return false;
      if (sessionKey === undefined) return true;
      const active = currentProjectSession();
      return (
        active?.generation === sessionKey &&
        (active.adapter === undefined || active.adapter === auth) &&
        (active.token === undefined || active.token === auth?.token) &&
        active.signature ===
          projectCapabilitySignature(
            tokenClaims(auth?.token),
            (auth as (TokenSource & { clientId?: string }) | undefined)
              ?.clientId ?? DASHBOARD_CLIENT_ID
          )
      );
    };
    // Checked right before each send: prepareHeaders reads the same token
    // synchronously when the base query starts.
    const send = async () =>
      !matchesScope()
        ? { error: subjectChanged }
        : baseQuery(request, api, extraOptions);

    if (!matchesScope()) return { error: subjectChanged };
    const wasSignedIn = !!getAuth()?.token;
    await ensureFreshToken(getAuth());
    // The session was closed while this waited: it must not go out later.
    if (wasSignedIn && !getAuth()?.token)
      return { error: matchesScope() ? sessionClosed : subjectChanged };
    // The token the request is sent with (prepareHeaders reads the same).
    const tokenUsed = getAuth()?.token;
    const result = await send();
    if (!matchesScope()) return { error: subjectChanged };
    if (result.error?.status !== 401) return result;
    if (!(await refresher.recover(tokenUsed, sessionKey)))
      return matchesScope() ? result : { error: subjectChanged };
    const retry = await send();
    return matchesScope() ? retry : { error: subjectChanged };
  };
};

/** Ends the session so the existing sign-in flow (ProtectedRoute) redirects. */
const endSession = () => {
  endProjectSession();
  window.keycloak?.clearToken();
};

/** Application-wide refresher for the keycloak-js instance. */
export const keycloakRefresher = createTokenRefresher(
  () => window.keycloak,
  endSession
);
