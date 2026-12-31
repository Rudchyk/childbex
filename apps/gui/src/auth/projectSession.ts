/** Runtime authorization identity. Never reuse a generation within this page. */
let nextGeneration = 0;
let active:
  | { signature: string; generation: string; token?: string; adapter?: object }
  | undefined;
export type ProjectClinicalWorkspaceScope = {
  workspaceId: string;
  entryKey: string;
  sessionKey: string;
  subject: string;
  projectId: string;
  patientId: string;
  studyId: string;
  seriesId: string;
  imageSetRevision: string;
};
type ActiveClinicalWorkspace = ProjectClinicalWorkspaceScope & {
  readinessVersion: number;
  ready: boolean;
};
let nextWorkspace = 0;
let activeClinicalWorkspace: ActiveClinicalWorkspace | undefined;
const refreshOwners = new Set<{
  generation?: string;
  adapter: object;
  abandon: () => void;
}>();

export const currentProjectSession = () => active;

/** Route entry keys may recur across image-set remounts; workspace IDs never do. */
export const newProjectClinicalWorkspaceId = () =>
  `clinical-workspace-${++nextWorkspace}`;

export const registerProjectClinicalWorkspace = (
  scope: ProjectClinicalWorkspaceScope
) => {
  activeClinicalWorkspace = { ...scope, readinessVersion: 0, ready: false };
  return () => {
    if (activeClinicalWorkspace?.workspaceId === scope.workspaceId)
      activeClinicalWorkspace = undefined;
  };
};

export const isCurrentProjectClinicalWorkspace = (
  scope: ProjectClinicalWorkspaceScope & { completionVersion?: number }
) => {
  const current = activeClinicalWorkspace;
  return (
    !!current &&
    current.workspaceId === scope.workspaceId &&
    current.entryKey === scope.entryKey &&
    current.sessionKey === scope.sessionKey &&
    current.subject === scope.subject &&
    current.projectId === scope.projectId &&
    current.patientId === scope.patientId &&
    current.studyId === scope.studyId &&
    current.seriesId === scope.seriesId &&
    current.imageSetRevision === scope.imageSetRevision &&
    (scope.completionVersion === undefined ||
      (current.ready && current.readinessVersion === scope.completionVersion))
  );
};

/** Called synchronously on every semantic DWV load change, before React renders. */
export const updateProjectClinicalReadiness = (
  scope: ProjectClinicalWorkspaceScope,
  ready: boolean
) => {
  if (!isCurrentProjectClinicalWorkspace(scope)) return undefined;
  const current = activeClinicalWorkspace;
  if (!current) return undefined;
  current.readinessVersion += 1;
  current.ready = ready;
  return current.readinessVersion;
};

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
  activeClinicalWorkspace = undefined;
  return active.generation;
};

/**
 * Keycloak reports refresh callbacks before settling updateToken's promise.
 * That promise has no time limit: `abandonProjectRefreshes` releases those who
 * wait for it, while the refresh stays known until it really settles (#114).
 */
export const trackProjectRefresh = async <T>(
  adapter: object,
  refresh: () => Promise<T>
): Promise<T> => {
  let abandon!: () => void;
  const abandoned = new Promise<never>((_resolve, reject) => {
    abandon = () => reject(new Error('The token refresh was abandoned.'));
  });
  const owner = {
    abandon,
    generation:
      !active?.adapter || active.adapter === adapter
        ? active?.generation
        : undefined,
    adapter,
  };
  refreshOwners.add(owner);
  const settled = (async () => {
    try {
      return await refresh();
    } finally {
      refreshOwners.delete(owner);
    }
  })();
  return Promise.race([settled, abandoned]);
};

/** Whoever waits for a refresh of this adapter gets a failure now. */
export const abandonProjectRefreshes = (adapter: object) => {
  for (const owner of refreshOwners)
    if (owner.adapter === adapter) owner.abandon();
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
  activeClinicalWorkspace = undefined;
  return true;
};
