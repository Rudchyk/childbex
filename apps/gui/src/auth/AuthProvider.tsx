import React, { useEffect, useMemo, useRef, useState } from 'react';
import { initKeycloak } from './keycloak';
import { AuthContext, AuthContextType } from './AuthContext';
import {
  projectCapabilities,
  projectSessionKey,
  tokenClaims,
} from './projectCapabilities';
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

      const publish = () => {
        const claims =
          keycloak.authenticated && keycloak.token
            ? tokenClaims(keycloak.token)
            : undefined;
        const capability = projectCapabilities(claims, keycloak.clientId);
        const sessionKey = projectSessionKey(claims, keycloak.clientId);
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

      keycloak.onAuthSuccess = publish;
      keycloak.onAuthRefreshSuccess = publish;
      keycloak.onAuthLogout = publish;
      keycloak.onAuthError = publish;
      keycloak.onAuthRefreshError = publish;
      keycloak.onTokenExpired = async () => {
        try {
          await keycloak.updateToken(60);
          publish();
        } catch {
          keycloak.clearToken();
          publish();
        }
      };
      publish();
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
      logout: () =>
        window.keycloak?.logout({ redirectUri: window.location.origin }),
      hasRole: (role) => session.roles.includes(role),
    }),
    [ready, session]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
