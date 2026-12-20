/**
 * Issue #81: the HTTP transport of the annotation API (DESIGN-81.md §6, §8.1).
 *
 * - Every request goes to the scope carried by its attempt (or the queue
 *   being hydrated), never to the route's current scope.
 * - A request is bound to its subject: the token is read and its `sub`
 *   compared AFTER every asynchronous step (proactive refresh, 401 recovery)
 *   and immediately before `fetch`, in the same synchronous step that puts it
 *   in the header. Another user's token is never used, not even after an
 *   asynchronous refresh replaced the session.
 * - On 401: one shared token refresh and a single resend of the SAME attempt
 *   (same key and body bytes), only while the token is still the subject's.
 * - F20: a request is also bound to one authorization generation (#100): the
 *   registered token, adapter and capabilities are checked before every
 *   actual fetch and before 401 recovery. Under a replaced session it ends
 *   there, also when the same user signed in again.
 * - F16: a request whose queue was discarded is never started: liveness is
 *   checked before every actual fetch, including after asynchronous token
 *   steps. A request already dispatched is not recalled and may still commit.
 * - A network error, a timeout or an unreadable body is an unknown outcome.
 */
import { apiRoute, apiRoutes } from '@libs/constants';
import {
  ensureFreshToken,
  tokenSubject,
  type TokenRefresher,
  type TokenSource,
} from '../../auth/reauth';
import {
  classifyWriteResult,
  type AnnotationScope,
  type Attempt,
  type HttpResult,
  type SendResult,
} from './apiContract';
import type { ListResult, ListTransport } from './hydration';
import type { SaveTransport } from './saveQueue';
import { isObject, isUuid } from './util';

/** The part of `fetch` the transport uses (injectable for tests). */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<{ status: number; text(): Promise<string> }>;

export type AnnotationTransport = SaveTransport & ListTransport;

/** Fills a route pattern with UUIDs only (nothing else can reach the path). */
export const annotationPath = (
  pattern: string,
  params: Readonly<Record<string, string>>
): string =>
  pattern.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const value = params[name];
    if (!isUuid(value)) throw new Error(`Annotation route parameter ${name} is not a UUID`);
    return value;
  });

export const writeUrl = (baseUrl: string, attempt: Attempt) =>
  `${baseUrl}${annotationPath(apiRoutes.projectAnnotation, { ...attempt.scope, annotationId: attempt.annotationId })}`;
export const listUrl = (baseUrl: string, scope: AnnotationScope) =>
  `${baseUrl}${annotationPath(apiRoutes.projectSeriesAnnotations, {
    projectId: scope.projectId,
    patientId: scope.patientId,
    seriesId: scope.seriesId,
  })}`;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const createAnnotationTransport = ({
  baseUrl = apiRoute,
  getAuth,
  generationOf = () => '',
  refresher,
  fetch: fetchFn = (url, init) => globalThis.fetch(url, init),
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}: {
  baseUrl?: string;
  getAuth: () => TokenSource | undefined;
  /**
   * F20: the authorization generation the session validly owns for a subject
   * now (undefined: none). Default: the token's subject alone decides.
   */
  generationOf?: (subject: string) => string | undefined;
  refresher: TokenRefresher;
  fetch?: FetchLike;
  timeoutMs?: number;
}): AnnotationTransport => {
  /** One HTTP request with a timeout; a failure or a timeout is never a response. */
  const request = async (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
  ): Promise<HttpResult> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchFn(url, { ...init, signal: controller.signal });
      const text = await response.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined; // Not JSON (e.g. a proxy error page).
      }
      return { kind: 'response', status: response.status, body };
    } catch {
      return { kind: 'failed', code: timedOut ? 'TIMEOUT' : 'NETWORK' };
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * The token to send for `subject` in `generation`, read now; undefined when
   * the session is not theirs, or is not that session any more.
   */
  const tokenFor = (subject: string, generation: string | undefined) => {
    const token = getAuth()?.token;
    return token &&
      tokenSubject(token) === subject &&
      generation !== undefined &&
      generationOf(subject) === generation
      ? token
      : undefined;
  };

  /**
   * Sends one subject-bound request (and, after a 401, the same request once
   * more). `notSent` / `discarded` only when nothing left the client.
   *
   * F16: `isLive` (the caller's queue was not discarded) is checked
   * immediately before every actual fetch, in the same synchronous step as
   * the token read: after the proactive refresh and after 401 recovery. A
   * request already handed to `fetch` is never recalled: it may still commit.
   */
  const exchange = async (
    subject: string,
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    isLive: () => boolean,
    generation: string | undefined = generationOf(subject)
  ): Promise<HttpResult | 'notSent' | 'discarded'> => {
    if (!isLive()) return 'discarded';
    if (!tokenFor(subject, generation)) return 'notSent';
    await ensureFreshToken(getAuth());
    // Read after the await, put in the header in the same synchronous step.
    if (!isLive()) return 'discarded';
    const token = tokenFor(subject, generation);
    if (!token) return 'notSent';
    const first = await request(url, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
    });
    if (first.kind !== 'response' || first.status !== 401) return first;
    // Discarded meanwhile: no recovery and no resend; the first answer (401) stands.
    if (!isLive()) return first;
    // Another session meanwhile: its token must not recover this request.
    if (!tokenFor(subject, generation)) return first;
    if (!(await refresher.recover(token, generation))) return first;
    if (!isLive()) return first;
    const again = tokenFor(subject, generation);
    // The session was replaced: the first answer (401) stands.
    if (!again) return first;
    return request(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${again}` } });
  };
  const always = () => true;

  return {
    async send(
      attempt: Attempt,
      isLive: () => boolean = always,
      generation?: string
    ): Promise<SendResult> {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'idempotency-key': attempt.mutationId,
        'if-match': `"${attempt.expectedRevision}"`,
      };
      if (attempt.op === 'put') headers['content-type'] = 'application/json';
      let url: string;
      try {
        url = writeUrl(baseUrl, attempt);
      } catch {
        // An attempt without a complete scope is never sent anywhere else.
        return { kind: 'unknown', status: null, code: 'INVALID_SCOPE' };
      }
      const result = await exchange(attempt.subject, url, {
        method: attempt.op === 'put' ? 'PUT' : 'DELETE',
        headers,
        ...(attempt.op === 'put' && attempt.body !== null ? { body: attempt.body } : {}),
      }, isLive, generation);
      if (result === 'notSent') return { kind: 'notSent', code: 'SESSION_CHANGED' };
      if (result === 'discarded') return { kind: 'notSent', code: 'QUEUE_DISCARDED' };
      return classifyWriteResult(attempt, result);
    },
    async list(scope: AnnotationScope, subject: string, isLive: () => boolean = always): Promise<ListResult> {
      let url: string;
      try {
        url = listUrl(baseUrl, scope);
      } catch {
        return { kind: 'failed', code: 'INVALID_SCOPE' };
      }
      const result = await exchange(subject, url, { method: 'GET', headers: { accept: 'application/json' } }, isLive);
      if (result === 'notSent') return { kind: 'notSent', code: 'SESSION_CHANGED' };
      if (result === 'discarded') return { kind: 'notSent', code: 'QUEUE_DISCARDED' };
      if (result.kind === 'failed') return { kind: 'failed', code: result.code };
      if (result.status !== 200) return { kind: 'failed', code: `HTTP_${result.status}` };
      if (!isObject(result.body) || !Array.isArray(result.body.items))
        return { kind: 'failed', code: 'MALFORMED_RESPONSE' };
      return { kind: 'ok', items: result.body.items };
    },
  };
};
