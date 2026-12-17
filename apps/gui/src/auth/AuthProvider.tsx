import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type Keycloak from 'keycloak-js';
import { initKeycloak, renewKeycloak } from './keycloak';
import {
  AuthContext,
  AuthContextType,
  type AuthPhase,
  type RecoveryProblem,
} from './AuthContext';
import {
  projectCapabilities,
  projectCapabilitySignature,
  tokenClaims,
} from './projectCapabilities';
import {
  abandonProjectRefreshes,
  beginProjectSession,
  currentProjectSession,
  endProjectSession,
  hasPendingProjectRefresh,
  ownsProjectRefresh,
  trackProjectRefresh,
} from './projectSession';
import { onSignInAnnounced, openSignInWindow } from './signInWindow';
import { discardUnsavedWork, unsavedWorkSubjects } from './unsavedWork';
import { apiStore } from '../store/apis';
import { useAppDispatch } from '../store/useAppStore';

type Session = Pick<
  AuthContextType,
  | 'authenticated'
  | 'token'
  | 'username'
  | 'userId'
  | 'roles'
  | 'sessionKey'
  | 'canManageProjects'
  | 'canReadProjects'
  | 'canReviewProjects'
>;

const emptySession: Session = {
  authenticated: false,
  token: undefined,
  username: undefined,
  userId: undefined,
  roles: [],
  sessionKey: undefined,
  canManageProjects: false,
  canReadProjects: false,
  canReviewProjects: false,
};

/**
 * The refresh starts when the access token expires, and keycloak-js waits for
 * its answer without a limit. After this the session is closed (#114).
 */
const REFRESH_LIMIT_MS = 10_000;

const loadPage = (url: string) => window.location.assign(url);

export const AuthProvider: React.FC<{
  children: React.ReactNode;
  /** Loads another page (tests). */
  leave?: (url: string) => void;
}> = ({ children, leave = loadPage }) => {
  const dispatch = useAppDispatch();
  const [phase, setPhaseState] = useState<AuthPhase>('starting');
  const [recoveryProblem, setRecoveryProblem] = useState<RecoveryProblem>();
  const [session, setSession] = useState<Session>(emptySession);
  const currentKey = useRef<string | undefined>(undefined);
  /** The phase as it is now, also before React renders it. */
  const phaseNow = useRef<AuthPhase>('starting');
  const setPhase = useCallback((next: AuthPhase, problem?: RecoveryProblem) => {
    phaseNow.current = next;
    setPhaseState(next);
    setRecoveryProblem(problem);
  }, []);
  /** Adapters of an earlier connection have no say any more. */
  const connection = useRef(0);

  const connect = useCallback(
    (keycloak: Keycloak, own: number) => {
      const isObsolete = () => connection.current !== own;

      const publish = (newAuthentication = false) => {
        const claims =
          keycloak.authenticated && keycloak.token
            ? tokenClaims(keycloak.token)
            : undefined;
        const capability = projectCapabilities(claims, keycloak.clientId);
        const signature = projectCapabilitySignature(claims, keycloak.clientId);
        // Unsaved work continues only under the account that made it (#114).
        // Anyone else gets neither the work nor a session beside it.
        if (
          signature &&
          [...unsavedWorkSubjects()].some((s) => s !== capability.subject)
        ) {
          failClosed();
          setPhase('otherAccount');
          return;
        }
        const sessionKey = signature
          ? beginProjectSession(
              signature,
              newAuthentication,
              keycloak.token,
              keycloak
            )
          : undefined;
        if (!sessionKey) endProjectSession();
        // Preserve the legacy UI's realm/all-client role hints. Project controls
        // use the separate trusted capabilities above and backend checks.
        const legacyRoles = [
          ...new Set([
            ...capability.roles,
            ...Object.values(claims?.resource_access ?? {}).flatMap((client) =>
              Array.isArray(client?.roles)
                ? client.roles.filter(
                    (role): role is string => typeof role === 'string'
                  )
                : []
            ),
          ]),
        ];
        if (currentKey.current !== sessionKey) {
          // Drop all cached private data before publishing a different identity or role scope.
          dispatch(apiStore.util.resetApiState());
          currentKey.current = sessionKey;
        }
        if (!sessionKey) {
          setSession(emptySession);
          setPhase(unsavedWorkSubjects().size ? 'sessionEnded' : 'ready');
          return;
        }
        setPhase('ready');
        setSession({
          authenticated: true,
          token: keycloak.token,
          username: typeof claims?.name === 'string' ? claims.name : undefined,
          userId: capability.subject,
          roles: legacyRoles,
          sessionKey,
          canManageProjects: capability.technicalAdmin,
          canReadProjects: capability.archiveRead,
          canReviewProjects: capability.clinicalReview,
        });
      };

      const expire = () => {
        if (isObsolete()) return;
        endProjectSession();
        if (currentKey.current) dispatch(apiStore.util.resetApiState());
        currentKey.current = undefined;
        setSession(emptySession);
        // Requests that still wait for a refresh end now, unsent.
        abandonProjectRefreshes(keycloak);
        // A logout stays a logout, and a refused account stays refused.
        if (
          phaseNow.current !== 'signingOut' &&
          phaseNow.current !== 'otherAccount'
        )
          setPhase(unsavedWorkSubjects().size ? 'sessionEnded' : 'ready');
      };
      const failClosed = () => {
        if (isObsolete()) {
          keycloak.clearToken();
          return;
        }
        expire();
        // The adapter may already have overwritten all three token types.
        // Clear through its own method so parsed state and timers are cleared too.
        keycloak.clearToken();
      };
      keycloak.onAuthSuccess = () => {
        if (isObsolete()) return;
        if (hasPendingProjectRefresh(keycloak)) failClosed();
        else publish(true);
      };
      keycloak.onAuthRefreshSuccess = () => {
        if (isObsolete()) {
          keycloak.clearToken();
          return;
        }
        const generation = currentKey.current;
        if (
          !generation ||
          currentProjectSession()?.generation !== generation ||
          currentProjectSession()?.adapter !== keycloak ||
          !ownsProjectRefresh(generation, keycloak)
        )
          failClosed();
        else publish();
      };
      keycloak.onAuthLogout = expire;
      keycloak.onAuthError = failClosed;
      keycloak.onAuthRefreshError = failClosed;
      keycloak.onTokenExpired = async () => {
        if (isObsolete()) return;
        const generation = currentKey.current;
        if (
          !generation ||
          currentProjectSession()?.generation !== generation ||
          currentProjectSession()?.token !== keycloak.token ||
          currentProjectSession()?.adapter !== keycloak
        )
          return;
        const expired = keycloak.token;
        setTimeout(() => {
          const current = currentProjectSession();
          if (
            isObsolete() ||
            current?.adapter !== keycloak ||
            current.token !== expired
          )
            return;
          failClosed();
        }, REFRESH_LIMIT_MS);
        try {
          await trackProjectRefresh(keycloak, () => keycloak.updateToken(60));
        } catch {
          if (
            !isObsolete() &&
            currentProjectSession()?.generation === generation &&
            currentProjectSession()?.adapter === keycloak
          )
            failClosed();
        }
      };
      if (hasPendingProjectRefresh(keycloak)) failClosed();
      else publish(true);
    },
    [dispatch, setPhase]
  );

  const start = useCallback(async () => {
    connection.current += 1;
    const own = connection.current;
    setPhase('starting');
    try {
      const keycloak = await initKeycloak();
      if (connection.current === own) connect(keycloak, own);
    } catch {
      if (connection.current === own) setPhase('unavailable');
    }
  }, [connect, setPhase]);

  useEffect(() => {
    void start();
    return () => {
      connection.current += 1;
    };
  }, [start]);

  const recover = useCallback(async () => {
    const from = phaseNow.current;
    if (from !== 'sessionEnded' && from !== 'otherAccount') return;
    connection.current += 1;
    const own = connection.current;
    setPhase('checking');
    let keycloak: Keycloak;
    try {
      keycloak = await renewKeycloak();
    } catch {
      if (connection.current === own) setPhase(from, 'unavailable');
      return;
    }
    if (connection.current !== own) {
      keycloak.clearToken();
      return;
    }
    if (!keycloak.token) {
      setPhase('sessionEnded', 'notSignedIn');
      return;
    }
    // In one step with the owner check in `connect`: nothing can use it between.
    window.keycloak = keycloak;
    connect(keycloak, own);
  }, [connect, setPhase]);

  const isWaiting = phase === 'sessionEnded' || phase === 'otherAccount';
  useEffect(
    () => (isWaiting ? onSignInAnnounced(() => void recover()) : undefined),
    [isWaiting, recover]
  );

  const login = useCallback<AuthContextType['login']>(
    (opts) => {
      switch (phaseNow.current) {
        case 'ready':
          void window.keycloak?.login({ ...opts });
          break;
        case 'sessionEnded':
        case 'otherAccount':
          setPhase(
            phaseNow.current,
            openSignInWindow(phaseNow.current === 'otherAccount')
              ? undefined
              : 'windowBlocked'
          );
          break;
        default: // No answer yet, or leaving: there is nothing to sign in to.
      }
    },
    [setPhase]
  );

  const value = useMemo<AuthContextType>(
    () => ({
      ready: phase !== 'starting' && phase !== 'unavailable',
      phase,
      recoveryProblem,
      ...session,
      login,
      logout: (redirectUri = window.location.origin) => {
        // Before the session is cleared: a page that needs one must not start
        // a sign-in, which would overtake the logout (#114).
        setPhase('signingOut');
        endProjectSession();
        dispatch(apiStore.util.resetApiState());
        currentKey.current = undefined;
        setSession(emptySession);
        return window.keycloak?.logout({ redirectUri });
      },
      retry: () => void start(),
      recover: () => void recover(),
      discardAndLeave: () => {
        discardUnsavedWork();
        // A full load: nothing of the previous account stays in memory.
        leave('/');
      },
      hasRole: (role) => session.roles.includes(role),
    }),
    [
      phase,
      recoveryProblem,
      session,
      login,
      dispatch,
      setPhase,
      start,
      recover,
      leave,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
