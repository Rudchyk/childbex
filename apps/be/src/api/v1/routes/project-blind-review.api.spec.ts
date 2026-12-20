/**
 * Issue #85 (Blind Review) Phase 85.2: the Ordinary Review disclosure boundary
 * of the project clinical routes over real HTTP, without a database, so it
 * runs in every `be:test` (and in CI). The services are mocked; the real
 * router, security, API-mode gate, role checks and response boundary run.
 *
 * Proves for the patient, study, Series list and Series detail reads and the
 * vote create/patch, bulk and Complete Review writes:
 * - a response body leaves only if it matches its closed schema: any extra
 *   field at any nesting level (a peer vote, identity, comment, aggregate,
 *   conflict flag or resolution) or a non-own value shape yields a generic
 *   500 without it (schema declarations alone protect nothing);
 * - `Cache-Control: private, no-store` and `Vary: Authorization`;
 * - the authorization boundary: only doctor/principle from trusted sources
 *   and without dashboard admin write, and others are refused before any
 *   service call (no side effect); readers without a clinical role get no
 *   own-review fields at all;
 * - error bodies carry only `{message, code}`.
 * The database-backed peer-state noninterference tests are in
 * services/blind-review.integration.spec.ts.
 */
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PatientImageReviewVoteTypes as Vote } from '@libs/schemas';
import { setupAPIRoutes } from '../api';
import type { ApiMode } from '../api-mode';
import { ReviewError } from '../../../services/review.service';
import {
  projectPatient,
  projectPatients,
  projectSeriesDetail,
  projectStudies,
  projectStudySeries,
} from '../../../services/project-read.service';
import {
  bulkProjectVotes,
  completeProjectSeries,
  createProjectVote,
  patchProjectVote,
} from '../../../services/project-review.service';
import { logger } from '../../../services/logger.service';
import { requireProjectClinicalReviewer } from '../../../services/project-access.service';
import type { Ctx } from '../lib/types';

jest.mock('../../../services/logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('../../../services/project-read.service', () => ({
  projectPatients: jest.fn(),
  projectPatient: jest.fn(),
  projectStudies: jest.fn(),
  projectStudySeries: jest.fn(),
  projectSeriesDetail: jest.fn(),
}));
jest.mock('../../../services/project-review.service', () => ({
  createProjectVote: jest.fn(),
  patchProjectVote: jest.fn(),
  bulkProjectVotes: jest.fn(),
  completeProjectSeries: jest.fn(),
}));
jest.mock('../../../services/project-access.service', () => ({
  ...jest.requireActual('../../../services/project-access.service'),
  // No database: the read transaction is a placeholder.
  withProjectRead: (read: (transaction: unknown) => unknown) => read({}),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- synthetic JSON under test
type Json = any;

const mocked = <T extends (...args: never[]) => unknown>(fn: T) =>
  fn as unknown as jest.MockedFunction<
    (...args: unknown[]) => Promise<unknown>
  >;
const reads = {
  patients: mocked(projectPatients),
  patient: mocked(projectPatient),
  studies: mocked(projectStudies),
  series: mocked(projectStudySeries),
  detail: mocked(projectSeriesDetail),
};
const writes = {
  create: mocked(createProjectVote),
  patch: mocked(patchProjectVote),
  bulk: mocked(bulkProjectVotes),
  complete: mocked(completeProjectSeries),
};

const PROJECT = '85858585-8585-4585-8585-000000000001';
const PATIENT = '85858585-8585-4585-8585-000000000002';
const STUDY = '85858585-8585-4585-8585-000000000003';
const SERIES = '85858585-8585-4585-8585-000000000004';
const IMAGE = '85858585-8585-4585-8585-000000000005';
const IMAGE2 = '85858585-8585-4585-8585-000000000006';
const VOTE = '85858585-8585-4585-8585-000000000007';
const COMPLETION = '85858585-8585-4585-8585-000000000008';
const REVISION = 'c'.repeat(64);
/** Appears only in injected peer data; must never reach a response. */
const PEER = 'PEER-EVIDENCE-85';

const base = `/api/v1/projects/${PROJECT}/patients/${PATIENT}`;
const paths = {
  patients: `/api/v1/projects/${PROJECT}/patients`,
  patient: base,
  studies: `${base}/studies`,
  series: `${base}/studies/${STUDY}/series`,
  detail: `${base}/series/${SERIES}`,
  create: `${base}/studies/${STUDY}/series/${SERIES}/images/${IMAGE}/review/votes`,
  patch: `${base}/studies/${STUDY}/series/${SERIES}/images/${IMAGE}/review/votes/${VOTE}`,
  bulk: `${base}/studies/${STUDY}/series/${SERIES}/review/votes`,
  complete: `${base}/studies/${STUDY}/series/${SERIES}/review/complete`,
};

const patient = () => ({
  id: PATIENT,
  slug: 'synthetic-85',
  name: 'Synthetic',
  studyCount: 1,
  seriesCount: 1,
  imageCount: 2,
});
const study = () => ({
  id: STUDY,
  studyDate: '2026-01-02',
  studyTime: '101500',
  seriesCount: 1,
  imageCount: 2,
});
const summary = () => ({
  id: SERIES,
  studyId: STUDY,
  seriesNumber: 1,
  seriesDescription: 'SYNTHETIC',
  modality: 'CT',
  imageType: ['ORIGINAL', 'PRIMARY'],
  convolutionKernel: null,
  sliceThickness: 1.25,
  imageCount: 2,
  brokenCount: 0,
  orientationCount: 1,
  multiFrameImageCount: 0,
  geometryCount: 1,
  geometryIncompleteCount: 0,
  reviewable: true,
  currentImageSetRevision: REVISION,
  ownVotedCount: 1,
  ownCompletionCurrent: true,
});
const ownVote = () => ({
  id: VOTE,
  vote: Vote.ABNORMAL,
  comment: 'own comment',
  revision: 2,
});
const detail = () => ({
  projectId: PROJECT,
  patientId: PATIENT,
  studyId: STUDY,
  series: summary(),
  currentImageSetRevision: REVISION,
  images: [
    {
      id: IMAGE,
      fileUrl: `/api/v1/projects/${PROJECT}/patients/${PATIENT}/series/${SERIES}/images/${IMAGE}/file`,
      instanceNumber: 1,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: ownVote(),
      ownImplicitNormal: false,
    },
    {
      id: IMAGE2,
      fileUrl: `/api/v1/projects/${PROJECT}/patients/${PATIENT}/series/${SERIES}/images/${IMAGE2}/file`,
      instanceNumber: 2,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: null,
      ownImplicitNormal: true,
    },
  ],
  ownCompletion: {
    id: COMPLETION,
    completedAt: '2026-01-02T10:15:00.000Z',
    imageSetRevision: REVISION,
    current: true,
  },
});
const bulkResult = () => ({
  requested: 2,
  created: 1,
  changed: 1,
  unchanged: 0,
});
const completeResult = () => ({
  completionId: COMPLETION,
  completedAt: '2026-01-02T10:15:00.000Z',
  imageSetRevision: REVISION,
  imageCount: 2,
  explicitAbnormal: 1,
  explicitUncertain: 0,
  explicitNormal: 0,
  implicitNormal: 1,
  skippedBroken: 0,
});

type Route = keyof typeof paths;
const clean: Record<Route, () => unknown> = {
  patients: () => [patient()],
  patient,
  studies: () => [study()],
  series: () => [summary()],
  detail,
  create: ownVote,
  patch: ownVote,
  bulk: bulkResult,
  complete: completeResult,
};
const services: Record<
  Route,
  jest.MockedFunction<(...args: unknown[]) => Promise<unknown>>
> = {
  ...reads,
  ...writes,
};
const methods: Record<Route, string> = {
  patients: 'GET',
  patient: 'GET',
  studies: 'GET',
  series: 'GET',
  detail: 'GET',
  create: 'POST',
  patch: 'PATCH',
  bulk: 'POST',
  complete: 'POST',
};
const bodies: Partial<Record<Route, unknown>> = {
  create: {
    vote: Vote.ABNORMAL,
    comment: 'own comment',
    expected: { voteId: null, revision: null },
  },
  patch: { vote: Vote.ABNORMAL, expected: { voteId: VOTE, revision: 1 } },
  bulk: {
    imageIds: [IMAGE, IMAGE2],
    vote: Vote.ABNORMAL,
    expected: [
      { imageId: IMAGE, voteId: VOTE, revision: 1 },
      { imageId: IMAGE2, voteId: null, revision: null },
    ],
  },
  complete: {
    presentedImageIds: [IMAGE, IMAGE2],
    expectedImageSetRevision: REVISION,
  },
};
const successStatus: Record<Route, number> = {
  patients: 200,
  patient: 200,
  studies: 200,
  series: 200,
  detail: 200,
  create: 201,
  patch: 200,
  bulk: 200,
  complete: 200,
};

/**
 * Fake Keycloak: realm roles from x-test-roles, the trusted ChildBEx client
 * (KEYCLOAK_CLIENT) from x-test-client, the dashboard client from
 * x-test-dashboard and an untrusted client from x-test-untrusted.
 */
const protect =
  () =>
  (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction
  ) => {
    const user = request.header('x-test-user');
    if (!user)
      return void response.status(401).json({ code: 'UNAUTHENTICATED' });
    const roles = (name: string) =>
      (request.header(name) ?? '').split(',').filter(Boolean);
    (request as unknown as { kauth: unknown }).kauth = {
      grant: {
        access_token: {
          content: {
            sub: `sub-${user}`,
            name: `Reviewer ${user}`,
            realm_access: { roles: roles('x-test-roles') },
            resource_access: {
              [process.env.KEYCLOAK_CLIENT as string]: {
                roles: roles('x-test-client'),
              },
              dashboard: { roles: roles('x-test-dashboard') },
              untrusted: { roles: roles('x-test-untrusted') },
            },
          },
        },
      },
    };
    next();
  };

interface Actor {
  user: string | null;
  roles?: string;
  client?: string;
  dashboard?: string;
  untrusted?: string;
}
const doctor: Actor = { user: 'a', roles: 'doctor' };
const principle: Actor = { user: 'p', roles: 'principle' };
const clientDoctor: Actor = { user: 'c', roles: 'user', client: 'doctor' };
/** Not allowed to write clinical evidence; each with the expected status. */
const refused: [string, Actor, number][] = [
  ['unauthenticated', { user: null }, 401],
  ['ordinary user', { user: 'u', roles: 'user' }, 403],
  [
    'technical admin (dashboard:admin)',
    { user: 't', roles: 'user', dashboard: 'admin' },
    403,
  ],
  [
    'mixed technical admin and doctor',
    { user: 'm', roles: 'doctor', dashboard: 'admin' },
    403,
  ],
  [
    'mixed technical admin and principle',
    { user: 'm', roles: 'principle', dashboard: 'admin' },
    403,
  ],
  ['realm admin only', { user: 'r', roles: 'admin' }, 403],
  [
    'doctor on an untrusted client',
    { user: 'w', roles: 'user', untrusted: 'doctor' },
    403,
  ],
  [
    'principle on an untrusted client',
    { user: 'w', roles: 'user', untrusted: 'principle' },
    403,
  ],
  [
    'doctor on the dashboard client only',
    { user: 'w', roles: 'user', dashboard: 'doctor' },
    403,
  ],
  ['no ChildBEx role at all', { user: 'n', roles: 'offline_access' }, 403],
];

const start = async (mode: ApiMode) => {
  const app = express();
  app.use(express.json()); // as in main.ts
  setupAPIRoutes(app, { protect } as never, mode);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    server,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
};
const stop = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

describe('Issue #85 Ordinary Review disclosure boundary (HTTP, no database)', () => {
  const savedClient = process.env.KEYCLOAK_CLIENT;
  let server: Server;
  let origin: string;
  beforeAll(async () => {
    process.env.KEYCLOAK_CLIENT = 'childbex-synthetic';
    ({ server, origin } = await start('PROJECT_SCOPED'));
  });
  afterAll(async () => {
    await stop(server);
    if (savedClient === undefined) delete process.env.KEYCLOAK_CLIENT;
    else process.env.KEYCLOAK_CLIENT = savedClient;
  });
  beforeEach(() => {
    jest.resetAllMocks();
    for (const route of Object.keys(clean) as Route[])
      services[route].mockImplementation(async () => clean[route]());
  });

  const send = (route: Route, actor: Actor = doctor, at = origin) =>
    fetch(`${at}${paths[route]}`, {
      method: methods[route],
      headers: {
        ...(actor.user ? { 'x-test-user': actor.user } : {}),
        ...(actor.roles ? { 'x-test-roles': actor.roles } : {}),
        ...(actor.client ? { 'x-test-client': actor.client } : {}),
        ...(actor.dashboard ? { 'x-test-dashboard': actor.dashboard } : {}),
        ...(actor.untrusted ? { 'x-test-untrusted': actor.untrusted } : {}),
        ...(bodies[route] === undefined
          ? {}
          : { 'content-type': 'application/json' }),
      },
      body:
        bodies[route] === undefined ? undefined : JSON.stringify(bodies[route]),
    });
  const expectPrivate = (response: Response) => {
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('vary')).toBe('Authorization');
  };
  const routes = Object.keys(clean) as Route[];

  it.each(routes)(
    '%s: sends exactly the own-data allow-list, privately',
    async (route) => {
      for (const actor of [doctor, principle, clientDoctor]) {
        const response = await send(route, actor);
        expect(response.status).toBe(successStatus[route]);
        expectPrivate(response);
        expect(await response.json()).toEqual(clean[route]());
      }
      expect(logger.error).not.toHaveBeenCalled();
    }
  );

  /** Each taint adds one non-allow-listed field (or a non-own value) to a clean body. */
  type Taint = [string, (body: Json) => void];
  const peerVotes = [
    {
      reviewerId: 'sub-b',
      reviewerName: PEER,
      vote: Vote.NORMAL,
      comment: PEER,
    },
  ];
  const taints: Record<Route, Taint[]> = {
    patients: [
      ['peer aggregate on a patient', (b) => (b[0].abnormalVotes = PEER)],
      ['conflict counter on a patient', (b) => (b[0].conflictedCount = PEER)],
    ],
    patient: [['peer progress on the patient', (b) => (b.reviewers = [PEER])]],
    studies: [
      ['aggregate review state on a study', (b) => (b[0].reviewState = PEER)],
      ['resolution on a study', (b) => (b[0].resolvedCount = PEER)],
    ],
    series: [
      ['peer votes on a Series summary', (b) => (b[0].votes = peerVotes)],
      [
        'peer completion on a Series summary',
        (b) => (b[0].completedBy = [PEER]),
      ],
      ['peer-derived voted count', (b) => (b[0].votedCount = PEER)],
    ],
    detail: [
      ['peer votes at the top level', (b) => (b.votes = peerVotes)],
      [
        'aggregate state on the nested Series',
        (b) => (b.series.reviewState = PEER),
      ],
      ['conflict flag on an image', (b) => (b.images[0].conflicted = PEER)],
      ['peer votes on an image', (b) => (b.images[1].votes = peerVotes)],
      [
        'peer implicit Normals on an image',
        (b) => (b.images[0].implicitNormals = [PEER]),
      ],
      ['resolution on an image', (b) => (b.images[0].resolutionLabel = PEER)],
      [
        'identity on the own vote',
        (b) => (b.images[0].ownVote.reviewerName = PEER),
      ],
      [
        'peer completion inside the own completion',
        (b) => (b.ownCompletion.reviewerId = PEER),
      ],
      ['non-own vote value', (b) => (b.images[0].ownVote.vote = PEER)],
      [
        'peer comment in place of a vote object',
        (b) => (b.images[1].ownVote = { comment: PEER }),
      ],
      [
        'peer completions list',
        (b) => (b.completions = [{ reviewerName: PEER }]),
      ],
    ],
    create: [
      ['identity on the created vote', (b) => (b.reviewerName = PEER)],
      ['peer votes beside the created vote', (b) => (b.peerVotes = peerVotes)],
    ],
    patch: [
      ['aggregate beside the changed vote', (b) => (b.reviewState = PEER)],
    ],
    bulk: [
      ['conflicts of others in a bulk result', (b) => (b.conflicted = PEER)],
    ],
    complete: [
      ['peer completion count', (b) => (b.otherCompletions = PEER)],
      ['peer implicit Normals', (b) => (b.peerImplicitNormal = PEER)],
    ],
  };
  const cases = routes.flatMap((route) =>
    taints[route].map(([name, taint]) => [route, name, taint] as const)
  );

  it.each(cases)(
    '%s: refuses a body with %s (generic 500, nothing disclosed)',
    async (route, _name, taint) => {
      services[route].mockImplementation(async () => {
        const body = clean[route]();
        taint(body);
        return body;
      });
      const response = await send(route);
      expect(response.status).toBe(500);
      expectPrivate(response);
      const text = await response.text();
      expect(text).not.toContain(PEER);
      expect(text).not.toContain('sub-b');
      expect(JSON.parse(text)).toEqual({
        message: 'Internal Server Error',
        code: 'RESPONSE_CONTRACT_VIOLATION',
      });
      // The log carries static diagnostics only, never a value or a path.
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify((logger.error as jest.Mock).mock.calls)
      ).not.toContain(PEER);
    }
  );

  /**
   * QA-85.2-03: sensitive synthetic markers both as property names and as
   * values, planted in every object of every body. Neither the response nor
   * the log may carry them: the log holds only the code, the fixed TypeBox
   * error kinds and a bounded count.
   */
  const SENSITIVE_KEY = 'Synthetic-Patient-MRN-85-sub-peer-85';
  const SENSITIVE_VALUE = 'PEER-COMMENT-85 Synthetic-Patient-Name-85';
  const SENSITIVE = /MRN-85|sub-peer-85|PEER-COMMENT-85|Patient-Name-85/;
  const plant = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(plant);
    else if (value && typeof value === 'object') {
      Object.values(value).forEach(plant);
      (value as Record<string, unknown>)[SENSITIVE_KEY] = SENSITIVE_VALUE;
    }
  };

  it.each(routes)(
    '%s: neither the response nor the log discloses sensitive property names or values',
    async (route) => {
      services[route].mockImplementation(async () => {
        const body = clean[route]();
        plant(body);
        return body;
      });
      const response = await send(route);
      expect(response.status).toBe(500);
      expectPrivate(response);
      const text = await response.text();
      expect(text).not.toMatch(SENSITIVE);
      expect(JSON.parse(text)).toEqual({
        message: 'Internal Server Error',
        code: 'RESPONSE_CONTRACT_VIOLATION',
      });
      const calls = (logger.error as jest.Mock).mock.calls;
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls)).not.toMatch(SENSITIVE);
      const [[fields, message]] = calls;
      expect(message).toBe(
        'Project clinical response refused: contract violation'
      );
      expect(Object.keys(fields).sort()).toEqual([
        'code',
        'errorCount',
        'errorCountCapped',
        'errorTypes',
      ]);
      expect(fields.code).toBe('RESPONSE_CONTRACT_VIOLATION');
      expect(fields.errorTypes).toContain('ObjectAdditionalProperties');
      expect(fields.errorCount).toBeGreaterThan(0);
      expect(fields.errorCount).toBeLessThanOrEqual(100);
    }
  );

  it('passes the caller as the only reviewer, and no reviewer to non-clinical readers', async () => {
    const readers: [Actor, string | null][] = [
      [doctor, 'sub-a'],
      [principle, 'sub-p'],
      [clientDoctor, 'sub-c'],
      [{ user: 'u', roles: 'user' }, null],
      [{ user: 't', roles: 'user', dashboard: 'admin' }, null],
      [{ user: 'm', roles: 'doctor', dashboard: 'admin' }, null],
      [{ user: 'w', roles: 'user', untrusted: 'doctor' }, null],
    ];
    for (const [actor, reviewerId] of readers) {
      jest.clearAllMocks();
      expect((await send('series', actor)).status).toBe(200);
      expect(reads.series).toHaveBeenCalledWith(
        PROJECT,
        PATIENT,
        STUDY,
        reviewerId,
        {}
      );
      expect((await send('detail', actor)).status).toBe(200);
      expect(reads.detail).toHaveBeenCalledWith(
        PROJECT,
        PATIENT,
        SERIES,
        reviewerId,
        {}
      );
    }
    // Physical reads take no reviewer at all.
    expect(reads.patients).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^sub-/),
      expect.anything()
    );
  });

  it('refuses callers without any ChildBEx role before any read service call', async () => {
    // user, doctor, principle and dashboard admins may read the physical
    // archive (existing #99 boundary); these may not read anything.
    const readRefused: [Actor, number][] = [
      [{ user: null }, 401],
      [{ user: 'r', roles: 'admin' }, 403],
      [{ user: 'n', roles: 'offline_access' }, 403],
      [
        {
          user: 'w',
          roles: 'offline_access',
          untrusted: 'doctor,principle,user',
        },
        403,
      ],
    ];
    for (const route of [
      'patients',
      'patient',
      'studies',
      'series',
      'detail',
    ] as Route[]) {
      for (const [actor, status] of readRefused)
        expect((await send(route, actor)).status).toBe(status);
      expect(services[route]).not.toHaveBeenCalled();
    }
  });

  it.each(['create', 'patch', 'bulk', 'complete'] as Route[])(
    '%s: refuses every non-clinical, mixed and wrong-client caller with no service call',
    async (route) => {
      for (const [name, actor, status] of refused) {
        const response = await send(route, actor);
        expect({ name, status: response.status }).toEqual({ name, status });
      }
      expect(services[route]).not.toHaveBeenCalled();
      for (const actor of [doctor, principle, clientDoctor]) {
        expect((await send(route, actor)).status).toBe(successStatus[route]);
      }
      expect(services[route]).toHaveBeenCalledTimes(3);
      // The reviewer is the authenticated caller, from the token only.
      expect(
        services[route].mock.calls.map(
          ([ctx]) => requireProjectClinicalReviewer(ctx as Ctx).id
        )
      ).toEqual(['sub-a', 'sub-p', 'sub-c']);
    }
  );

  it('maps clinical write errors to {message, code} only, privately cached nowhere', async () => {
    const errors: [Route, ReviewError, number][] = [
      [
        'create',
        new ReviewError('VOTE_CONFLICT', 'Your vote changed elsewhere.'),
        409,
      ],
      ['patch', new ReviewError('VOTE_NOT_FOUND', 'Not found.'), 404],
      [
        'bulk',
        new ReviewError('VOTE_CONFLICT', 'Your vote changed elsewhere.'),
        409,
      ],
      [
        'complete',
        new ReviewError(
          'SERIES_CHANGED',
          'The presented image set changed; reload the Series.'
        ),
        409,
      ],
      ['complete', new ReviewError('REVIEW_FROZEN', 'Review is frozen.'), 409],
      ['create', new ReviewError('REVIEW_LOCKED', 'Review is locked.'), 409],
    ];
    for (const [route, error, status] of errors) {
      services[route].mockRejectedValueOnce(error);
      const response = await send(route);
      expect(response.status).toBe(status);
      expect(Object.keys(await response.json()).sort()).toEqual([
        'code',
        'message',
      ]);
    }
    // A missing precondition is refused before the service.
    writes.create.mockClear();
    const response = await fetch(`${origin}${paths.create}`, {
      method: 'POST',
      headers: {
        'x-test-user': 'a',
        'x-test-roles': 'doctor',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ vote: Vote.NORMAL }),
    });
    expect(response.status).toBe(428);
    expect(writes.create).not.toHaveBeenCalled();
  });

  it('retires every project clinical route in LEGACY mode before any service call', async () => {
    const legacy = await start('LEGACY');
    try {
      for (const route of routes) {
        const response = await send(route, doctor, legacy.origin);
        expect(response.status).toBe(410);
        expect(await response.json()).toEqual(
          expect.objectContaining({ code: 'API_MODE_RETIRED' })
        );
      }
      for (const route of routes)
        expect(services[route]).not.toHaveBeenCalled();
    } finally {
      await stop(legacy.server);
    }
  });
});
