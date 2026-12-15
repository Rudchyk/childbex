import { createContext } from 'react';

export interface AuthContextType {
  ready: boolean;
  authenticated: boolean;
  token?: string;
  username?: string;
  userId?: string;
  roles: string[];
  sessionKey?: string;
  canManageProjects: boolean;
  canReadProjects: boolean;
  canReviewProjects: boolean;
  login: (opts?: Keycloak.KeycloakLoginOptions) => void;
  logout: () => void;
  hasRole: (role: string) => boolean;
}

export const AuthContext = createContext<AuthContextType | null>(null);
