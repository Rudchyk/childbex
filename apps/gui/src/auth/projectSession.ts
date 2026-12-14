/** Runtime authorization identity. Never reuse a generation within this page. */
let nextGeneration = 0;
let active:
  | { signature: string; generation: string; token?: string }
  | undefined;
const refreshOwners = new Map<string, number>();

export const currentProjectSession = () => active;

export const beginProjectSession = (
  signature: string,
  newAuthentication = false,
  token?: string
) => {
  if (!newAuthentication && active?.signature === signature) {
    active.token = token;
    return active.generation;
  }
  active = { signature, generation: `session-${++nextGeneration}`, token };
  return active.generation;
};

/** Keycloak reports refresh callbacks before settling updateToken's promise. */
export const trackProjectRefresh = async <T>(
  refresh: () => Promise<T>
): Promise<T> => {
  const owner = active?.generation;
  if (owner) refreshOwners.set(owner, (refreshOwners.get(owner) ?? 0) + 1);
  try {
    return await refresh();
  } finally {
    if (owner) {
      const remaining = (refreshOwners.get(owner) ?? 1) - 1;
      if (remaining) refreshOwners.set(owner, remaining);
      else refreshOwners.delete(owner);
    }
  }
};

export const hasObsoleteProjectRefresh = () =>
  [...refreshOwners.keys()].some((owner) => owner !== active?.generation);

/**
 * Keycloak clears its token itself on a rejected refresh token. A refresh
 * started before a new login must not clear that newer login's token.
 */
export const protectProjectSessionToken = <
  T extends {
    token?: string;
    clearToken(): void;
  }
>(
  auth: T
) => {
  const original = auth.clearToken.bind(auth);
  const guarded = () => {
    if (
      active?.token &&
      auth.token === active.token &&
      hasObsoleteProjectRefresh()
    )
      return;
    original();
  };
  auth.clearToken = guarded;
  return () => {
    if (auth.clearToken === guarded) auth.clearToken = original;
  };
};

/** An obsolete asynchronous failure must never end its successor. */
export const endProjectSession = (expectedGeneration?: string) => {
  if (expectedGeneration && active?.generation !== expectedGeneration)
    return false;
  active = undefined;
  return true;
};
