import React, { useEffect, useMemo, useRef, useState } from 'react';
import { initKeycloak } from './keycloak';
import { AuthContext, AuthContextType } from './AuthContext';
import {
  projectCapabilities,
  projectCapabilitySignature,
  tokenClaims,
} from './projectCapabilities';
import {
  beginProjectSession,
  currentProjectSession,
  endProjectSession,
  hasPendingProjectRefresh,
  ownsProjectRefresh,
  trackProjectRefresh,
} from './projectSession';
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

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const dispatch = useAppDispatch();
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session>(emptySession);
  const currentKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const keycloak = await initKeycloak();
      if (cancelled) return;

      const publish = (newAuthentication = false) => {
        const claims =
          keycloak.authenticated && keycloak.token
            ? tokenClaims(keycloak.token)
            : undefined;
        const capability = projectCapabilities(claims, keycloak.clientId);
        const signature = projectCapabilitySignature(claims, keycloak.clientId);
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
          return;
        }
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
        if (cancelled) return;
        endProjectSession();
        if (currentKey.current) dispatch(apiStore.util.resetApiState());
        currentKey.current = undefined;
        setSession(emptySession);
      };
      const failClosed = () => {
        if (cancelled) {
          keycloak.clearToken();
          return;
        }
        expire();
        // The adapter may already have overwritten all three token types.
        // Clear through its own method so parsed state and timers are cleared too.
        keycloak.clearToken();
      };
      keycloak.onAuthSuccess = () => {
        if (cancelled) return;
        if (hasPendingProjectRefresh(keycloak)) failClosed();
        else publish(true);
      };
      keycloak.onAuthRefreshSuccess = () => {
        if (cancelled) {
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
        if (cancelled) return;
        const generation = currentKey.current;
        if (
          !generation ||
          currentProjectSession()?.generation !== generation ||
          currentProjectSession()?.token !== keycloak.token ||
          currentProjectSession()?.adapter !== keycloak
        )
          return;
        try {
          await trackProjectRefresh(keycloak, () => keycloak.updateToken(60));
        } catch {
          if (
            !cancelled &&
            currentProjectSession()?.generation === generation &&
            currentProjectSession()?.adapter === keycloak
          )
            failClosed();
        }
      };
      if (hasPendingProjectRefresh(keycloak)) failClosed();
      else publish(true);
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [dispatch]);

  const value = useMemo<AuthContextType>(
    () => ({
      ready,
      ...session,
      login: (opts) => window.keycloak?.login({ ...opts }),
      logout: () => {
        endProjectSession();
        dispatch(apiStore.util.resetApiState());
        currentKey.current = undefined;
        setSession(emptySession);
        return window.keycloak?.logout({ redirectUri: window.location.origin });
      },
      hasRole: (role) => session.roles.includes(role),
    }),
    [ready, session, dispatch]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
