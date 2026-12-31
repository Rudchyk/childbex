/**
 * Issue #81 Phase 81.3a, tests only: the persistence core wired to the fake
 * annotation server through the real transport and the real token refresher.
 * The session (the signed-in user's token) is under the test's control.
 */
import { createTokenRefresher, tokenSubject, type TokenSource } from '../../../auth/reauth';
import type { AnnotationPayload, AnnotationScope } from '../apiContract';
import { createLoadIndex, type LoadedImage } from '../imageIdentity';
import { createQueueRegistry } from '../queueRegistry';
import type { QueueEvent } from '../saveQueue';
import { createAnnotationTransport } from '../transport';
import {
  FP,
  createFakeAnnotationServer,
  fakeToken,
  ruler,
  type Fault,
} from './fakeAnnotationServer';

export const DOCTOR_A = 'synthetic-doctor-a';
export const DOCTOR_B = 'synthetic-doctor-b';

/** A promise and its resolver (to hold a request or a response). */
export const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** Lets every pending promise continuation run. */
export const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

export const createRig = ({
  subject = DOCTOR_A,
  timeoutMs = 30_000,
}: { subject?: string; timeoutMs?: number } = {}) => {
  const server = createFakeAnnotationServer();
  let variant = 0;
  const session = {
    token: fakeToken(subject) as string | undefined,
    /** Runs inside `updateToken` (a proactive or forced refresh). */
    onRefresh: null as null | ((minValidity: number) => Promise<void> | void),
    expired: false,
  };
  const auth: TokenSource = {
    get token() {
      return session.token;
    },
    async updateToken(minValidity: number) {
      if (session.onRefresh) await session.onRefresh(minValidity);
      return true;
    },
  };
  const refresher = createTokenRefresher(
    () => auth,
    () => {
      session.expired = true;
    }
  );
  const transport = createAnnotationTransport({
    baseUrl: '/api/v1',
    getAuth: () => auth,
    refresher,
    fetch: server.fetch,
    timeoutMs,
  });
  const currentSubject = () => tokenSubject(session.token);
  const events: (QueueEvent & { subject: string; scope: AnnotationScope })[] = [];
  const registry = createQueueRegistry({ transport, currentSubject, onChange: (e) => events.push(e) });
  const queue = registry.queueFor(subject, server.scope);
  const image = server.images[0];
  const payload = (
    expression = '{length}',
    img = image,
    imageSha256 = img.fileSha256 as string
  ): AnnotationPayload => ({
    patientImageId: img.id,
    imageSha256,
    imageFingerprint: FP,
    representation: ruler(img.sopInstanceUid, expression),
  });
  /** The verified load of the fake Series, as the viewer would index it. */
  const loadIndex = (over: Partial<Record<number, Partial<LoadedImage>>> = {}) =>
    createLoadIndex({
      images: server.images.map((img, i) => ({
        patientImageId: img.id,
        header: {
          sopInstanceUid: [img.sopInstanceUid],
          sopClassUid: [img.sopClassUid],
          rows: [String(img.rows)],
          columns: [String(img.columns)],
        },
        sha256: img.fileSha256,
        fingerprint: FP,
        ...over[i],
      })),
      sliceUids: new Set(server.images.map((img) => img.sopInstanceUid)),
    });
  return {
    server,
    session,
    auth,
    transport,
    registry,
    queue,
    image,
    payload,
    loadIndex,
    events,
    currentSubject,
    /** The same tab signs in as `sub` (a new token). */
    signInAs(sub: string | undefined) {
      variant += 1;
      session.token = sub ? fakeToken(sub, variant) : undefined;
    },
    fault(...faults: Fault[]) {
      server.faults.push(...faults);
    },
    /** Waits until this queue has nothing in flight. */
    async settle() {
      for (let i = 0; i < 3; i++) {
        await queue.idle();
        await flush(2);
      }
    },
  };
};
