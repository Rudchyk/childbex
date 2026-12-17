import { createContext } from 'react';

/**
 * Issue #114. `authenticated` is true only in `ready`.
 * - `starting`: Keycloak was asked who is signed in, no answer yet.
 * - `unavailable`: it did not answer, or failed.
 * - `ready`: the answer is known (signed in or not).
 * - `signingOut`: the browser is leaving for Keycloak's logout.
 * - `sessionEnded`: the session ended while this tab holds unsaved work.
 * - `checking`: as `sessionEnded`, asking Keycloak who is signed in now.
 * - `otherAccount`: the unsaved work belongs to another account than the one
 *   signed in now; this tab keeps no token.
 */
export type AuthPhase =
  | 'starting'
  | 'unavailable'
  | 'ready'
  | 'signingOut'
  | 'sessionEnded'
  | 'checking'
  | 'otherAccount';

/** Why the last attempt to continue did not work. */
export type RecoveryProblem = 'notSignedIn' | 'unavailable' | 'windowBlocked';

export interface AuthContextType {
  ready: boolean;
  phase: AuthPhase;
  recoveryProblem?: RecoveryProblem;
  authenticated: boolean;
  token?: string;
  username?: string;
  userId?: string;
  roles: string[];
  sessionKey?: string;
  canManageProjects: boolean;
  canReadProjects: boolean;
  canReviewProjects: boolean;
  /** Leaves for the sign-in page; with unsaved work it opens a window instead. */
  login: (opts?: Keycloak.KeycloakLoginOptions) => void;
  logout: (redirectUri?: string) => void;
  /** After `unavailable`: asks Keycloak again. */
  retry: () => void;
  /** After a sign-in in another window: continues if it is the owner of the unsaved work. */
  recover: () => void;
  /** Gives the unsaved work up (the user confirmed it) and starts with an empty page. */
  discardAndLeave: () => void;
  hasRole: (role: string) => boolean;
}

export const AuthContext = createContext<AuthContextType | null>(null);
