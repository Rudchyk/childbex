/** Runtime authorization identity. Never reuse a generation within this page. */
let nextGeneration = 0;
let active:
  | { signature: string; generation: string; token?: string; adapter?: object }
  | undefined;
let activeClinicalEntry: string | undefined;
const refreshOwners = new Set<{ generation?: string; adapter: object }>();

export const currentProjectSession = () => active;

/** Only the mounted clinical workspace may send or retry its scoped writes. */
export const registerProjectClinicalEntry = (entryKey: string) => {
  activeClinicalEntry = entryKey;
  return () => {
    if (activeClinicalEntry === entryKey) activeClinicalEntry = undefined;
  };
};

export const isCurrentProjectClinicalEntry = (entryKey: string) =>
  activeClinicalEntry === entryKey;

export const beginProjectSession = (
  signature: string,
  newAuthentication = false,
  token?: string,
  adapter?: object
) => {
  if (
    !newAuthentication &&
    active?.signature === signature &&
    active.adapter === adapter
  ) {
    active.token = token;
    return active.generation;
  }
  active = {
    signature,
    generation: `session-${++nextGeneration}`,
    token,
    adapter,
  };
  activeClinicalEntry = undefined;
  return active.generation;
};

/** Keycloak reports refresh callbacks before settling updateToken's promise. */
export const trackProjectRefresh = async <T>(
  adapter: object,
  refresh: () => Promise<T>
): Promise<T> => {
  const owner = {
    generation:
      !active?.adapter || active.adapter === adapter
        ? active?.generation
        : undefined,
    adapter,
  };
  refreshOwners.add(owner);
  try {
    return await refresh();
  } finally {
    refreshOwners.delete(owner);
  }
};

export const hasPendingProjectRefresh = (adapter: object) =>
  [...refreshOwners].some((owner) => owner.adapter === adapter);

/** A callback is trusted only when every adapter refresh belongs to this generation. */
export const ownsProjectRefresh = (generation: string, adapter: object) => {
  const owners = [...refreshOwners].filter(
    (owner) => owner.adapter === adapter
  );
  return (
    owners.length > 0 &&
    owners.every((owner) => owner.generation === generation)
  );
};

/** An obsolete asynchronous failure must never end its successor. */
export const endProjectSession = (expectedGeneration?: string) => {
  if (expectedGeneration && active?.generation !== expectedGeneration)
    return false;
  active = undefined;
  activeClinicalEntry = undefined;
  return true;
};
