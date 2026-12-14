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
  endProjectSession,
  hasObsoleteProjectRefresh,
  protectProjectSessionToken,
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
    let restoreClearToken: (() => void) | undefined;
    (async () => {
      const keycloak = await initKeycloak();
      if (cancelled) return;
      restoreClearToken = protectProjectSessionToken(keycloak);

      const publish = (newAuthentication = false) => {
        const claims =
          keycloak.authenticated && keycloak.token
            ? tokenClaims(keycloak.token)
            : undefined;
        const capability = projectCapabilities(claims, keycloak.clientId);
        const signature = projectCapabilitySignature(claims, keycloak.clientId);
        const sessionKey = signature
          ? beginProjectSession(signature, newAuthentication, keycloak.token)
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
        endProjectSession();
        if (currentKey.current) dispatch(apiStore.util.resetApiState());
        currentKey.current = undefined;
        setSession(emptySession);
      };
      keycloak.onAuthSuccess = () => publish(true);
      keycloak.onAuthRefreshSuccess = () => {
        if (!hasObsoleteProjectRefresh()) publish();
      };
      keycloak.onAuthLogout = expire;
      keycloak.onAuthError = expire;
      keycloak.onAuthRefreshError = () => {
        if (!keycloak.token || !hasObsoleteProjectRefresh()) expire();
      };
      keycloak.onTokenExpired = async () => {
        const generation = currentKey.current;
        try {
          await trackProjectRefresh(() => keycloak.updateToken(60));
          if (currentKey.current === generation) publish();
        } catch {
          if (currentKey.current === generation) {
            expire();
            keycloak.clearToken();
          }
        }
      };
      publish(true);
      setReady(true);
    })();
    return () => {
      cancelled = true;
      restoreClearToken?.();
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
