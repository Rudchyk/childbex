/**
 * Issue #81 Phase 81.3b: the annotation save queues of this browser tab
 * (DESIGN-81.md §8.1, §8.5). One registry for the page's lifetime, above the
 * router: drafts and unknown attempts outlive the Viewer that made them, in
 * memory only. Used by the project-aware private Viewer and the logout guard.
 */
import { currentProjectSession } from '../../auth/projectSession';
import {
  keycloakRefresher,
  tokenSubject,
  type TokenRefresher,
  type TokenSource,
} from '../../auth/reauth';
import { apiBaseUrl } from '../../store/apis/lib/apiStore';
import {
  createAnnotationTransport,
  createQueueRegistry,
  type AnnotationTransport,
  type FetchLike,
  type QueueRegistry,
} from '../annotationPersistence';

export interface AnnotationRuntime {
  readonly registry: QueueRegistry;
  readonly transport: AnnotationTransport;
  /** Called after every change of any queue. */
  subscribe(listener: () => void): () => void;
  /** Explicit, user-confirmed discard of everything unsaved in this tab. */
  discardAll(): void;
}

/**
 * The signed-in session, or nobody: after a logout started, or while another
 * adapter owns the session, no token may be used (#100 session ownership).
 */
const sessionAuth = (): TokenSource | undefined => {
  const session = currentProjectSession();
  const keycloak = window.keycloak;
  if (!session || !keycloak) return undefined;
  return session.adapter === undefined || session.adapter === keycloak ? keycloak : undefined;
};

export const createAnnotationRuntime = ({
  baseUrl = apiBaseUrl,
  getAuth = sessionAuth,
  refresher = keycloakRefresher,
  fetch,
  timeoutMs,
}: {
  baseUrl?: string;
  getAuth?: () => TokenSource | undefined;
  refresher?: TokenRefresher;
  fetch?: FetchLike;
  timeoutMs?: number;
} = {}): AnnotationRuntime => {
  const listeners = new Set<() => void>();
  const transport = createAnnotationTransport({ baseUrl, getAuth, refresher, fetch, timeoutMs });

  // A tab closing or reloading loses every draft, also one of a Series that
  // is not on screen any more. Listening only while there is one.
  let guarding = false;
  const beforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  const changed = () => {
    const unsaved = registry.unsaved().length > 0;
    if (unsaved !== guarding) {
      guarding = unsaved;
      if (unsaved) window.addEventListener('beforeunload', beforeUnload);
      else window.removeEventListener('beforeunload', beforeUnload);
    }
    for (const listener of [...listeners]) listener();
  };
  const registry = createQueueRegistry({
    transport,
    currentSubject: () => tokenSubject(getAuth()?.token),
    onChange: changed,
  });

  return {
    registry,
    transport,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    discardAll() {
      for (const subject of new Set(registry.unsaved().map((q) => q.subject)))
        registry.discard(subject);
      changed();
    },
  };
};

let runtime: AnnotationRuntime | undefined;

/** The tab's runtime (created on first use). */
export const annotationRuntime = (): AnnotationRuntime => (runtime ??= createAnnotationRuntime());

/** Tests only: replaces the tab's runtime. */
export const setAnnotationRuntimeForTests = (next: AnnotationRuntime | undefined) => {
  runtime = next;
};
