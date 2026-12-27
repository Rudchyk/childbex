/**
 * Review semantics against PostgreSQL: effective state, vote history,
 * resolutions, per-reviewer Series "Complete review" (implicit NORMAL),
 * bulk votes, multi-reviewer conflicts, the review freeze and lock
 * (including races with mutations in flight) and the HTTP API with a fake
 * Keycloak.
 *
 * Runs only with the guarded childbex_test connection and an operation-owned
 * scratch schema. The suite resets only that verified schema between tests.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { QueryTypes, Sequelize, Transaction } from 'sequelize';
import { openLegacyScratch, type LegacyScratch } from '../db/test/legacy-scratch-schema';
import {
  PatientImageReviewVoteTypes as Vote,
  ReviewResolutionLabel,
} from '@libs/schemas';
import type * as MigratorModule from '../db/migrator';
import type * as ReviewModule from './review.service';
import type * as ApiModule from '../api/v1/api';
import { JSON_BODY_LIMIT } from '../constants/defaults';

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  fatal: jest.fn(),
};
jest.mock('./logger.service', () => ({ logger: mockLogger }));

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
if (!databaseUrl) {
  console.info('Skipping PostgreSQL review tests: TEST_DATABASE_URL is not set.');
}

jest.setTimeout(60_000);

const PATIENT = '11111111-1111-4111-8111-111111111111';
const OTHER_PATIENT = '11111111-1111-4111-8111-111111111112';
const STUDY = '44444444-4444-4444-8444-444444444441';
const OTHER_STUDY = '44444444-4444-4444-8444-444444444442';
const SERIES = '22222222-2222-4222-8222-222222222222';
const OTHER_SERIES = '22222222-2222-4222-8222-222222222223';
/** A series of another patient. */
const FOREIGN_SERIES = '22222222-2222-4222-8222-222222222224';
const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const reviewer = (name: string) => ({ id: `sub-${name}`, name: `Reviewer ${name}` });
const ADMIN = { id: 'sub-admin', name: 'Admin' };

/** Settles within `ms`? (to show that a call is blocked on a lock). */
const settlesWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(
      () => true,
      () => true
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
};

describeWithDatabase('review semantics (PostgreSQL)', () => {
  let sequelize: Sequelize;
  let scratch: LegacyScratch;
  let migrator: typeof MigratorModule;
  let review: typeof ReviewModule;
  let tmp: string;

  beforeAll(async () => {
    scratch = await openLegacyScratch(databaseUrl as string, 'review');

    tmp = await mkdtemp(path.join(os.tmpdir(), 'childbex-review-'));
    process.env.UPLOAD_ROOT = path.join(tmp, 'uploads');
    process.env.UPLOAD_SESSIONS_DIR = path.join(tmp, 'sessions');

    // patients.service first: it and the models import each other.
    require('./patients.service');
    ({ sequelize } = require('../db/sequelize'));
    await scratch.verifyWorker(sequelize);
    migrator = require('../db/migrator');
    review = require('./review.service');
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await scratch.reset(sequelize);
    // The two historical down/up tests need the vote-revision migration to
    // be latest. Later irreversible project migrations are irrelevant there.
    const historicalMigrationTest = /migration 2026(10050000|11300000)-/.test(
      expect.getState().currentTestName ?? ''
    );
    await migrator.migrateUp(
      sequelize,
      undefined,
      historicalMigrationTest
        ? { to: '202611300000-review-vote-revision' }
        : undefined
    );
    for (const [patient, slug] of [[PATIENT, 'synthetic'], [OTHER_PATIENT, 'other']]) {
      await sequelize.query(
        `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
         VALUES ($1, 'Synthetic', $2, 'u', 'U', now(), now())`,
        { bind: [patient, slug] }
      );
    }
    for (const [study, patient] of [[STUDY, PATIENT], [OTHER_STUDY, OTHER_PATIENT]]) {
      await sequelize.query(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, now(), now())`,
        { bind: [study, patient, `2.25.4${study.slice(-1)}`] }
      );
    }
    for (const [series, study] of [[SERIES, STUDY], [OTHER_SERIES, STUDY], [FOREIGN_SERIES, OTHER_STUDY]]) {
      await sequelize.query(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, now(), now())`,
        { bind: [series, study, `2.25.2${series.slice(-1)}`] }
      );
    }
  });

  afterAll(async () => {
    try {
      await sequelize?.close();
    } finally {
      try {
        await scratch?.close();
      } finally {
        if (tmp) await rm(tmp, { recursive: true, force: true });
      }
    }
  });

  // --- Helpers -----------------------------------------------------------------

  /** An axial slice (complete geometry) of a series, or a broken image. */
  const addImage = async (
    n: number,
    { series = SERIES, broken = false } = {}
  ) => {
    await sequelize.query(
      `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status,
         "imageOrientationPatient", "imagePositionPatient", rows, columns, "pixelSpacing",
         "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, '{1,0,0,0,1,0}', $6, 4, 4, '{0.5,0.5}', now(), now())`,
      {
        bind: [
          id(n),
          `/uploads/p/s/IM${n}`,
          series,
          broken,
          broken ? 'broken' : 'not_reviewed',
          `{0,0,${n}}`,
        ],
      }
    );
    return id(n);
  };
  /** Axial slices `from`..`to` of a series in one statement (large Series). */
  const addImages = async (from: number, to: number) => {
    await sequelize.query(
      `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status,
         "imageOrientationPatient", "imagePositionPatient", rows, columns, "pixelSpacing",
         "createdAt", "updatedAt")
       SELECT ('33333333-3333-4333-8333-' || lpad(n::text, 12, '0'))::uuid, '/uploads/p/s/IM' || n,
              $1, false, 'not_reviewed', '{1,0,0,0,1,0}', ARRAY[0, 0, n]::double precision[], 4, 4,
              '{0.5,0.5}', now(), now()
       FROM generate_series($2::int, $3::int) AS n`,
      { bind: [SERIES, from, to] }
    );
    return Array.from({ length: to - from + 1 }, (_, i) => id(from + i));
  };
  /** The non-broken images of a series (what the viewer presents). */
  const presentedOf = async (series: string) =>
    (
      await rows(
        `SELECT id FROM patients_images WHERE "seriesId" = $1 AND NOT "isBrocken"`,
        [series]
      )
    ).map(({ id: imageId }) => imageId as string);
  const completeSeries = async (series = SERIES, who = 'f') =>
    review.completeSeriesReview(PATIENT, series, reviewer(who), await presentedOf(series));

  const stateOf = async (imageId: string) =>
    (
      await sequelize.query<Record<string, unknown>>(
        `SELECT "reviewState", "reviewStateSource", status::text AS status,
                "isAbnormal", "votesCount", "normalVotes", "abnormalVotes",
                "uncertainVotes", "adminResolutionId", "adminResolutionName",
                "resolutionComment", "resolvedAt"
         FROM patients_images WHERE id = $1`,
        { bind: [imageId], type: QueryTypes.SELECT }
      )
    )[0];

  const rows = (sql: string, bind: unknown[] = []) =>
    sequelize.query<Record<string, unknown>>(sql, { bind, type: QueryTypes.SELECT });

  // Votes as a client that has just read the Series: every write names the
  // reviewer's own vote as stored now (optimistic concurrency, issue #76).
  const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const seenOwnVote = async (imageId: string, reviewerId: string) => {
    const [own] = UUID_PATTERN.test(imageId)
      ? await sequelize.query<{ id: string; revision: number }>(
          `SELECT id, revision FROM patient_image_review_votes
           WHERE "patientImageId" = $1 AND "reviewerId" = $2`,
          { bind: [imageId, reviewerId], type: QueryTypes.SELECT }
        )
      : [];
    return own ? { voteId: own.id, revision: own.revision } : { voteId: null, revision: null };
  };
  const seenOwnVotes = (imageIds: readonly string[], reviewerId: string) =>
    Promise.all(
      [...new Set(imageIds)].map(async (imageId) => ({
        imageId,
        ...(await seenOwnVote(imageId, reviewerId)),
      }))
    );
  const castVote = async (
    imageId: string,
    who: { id: string; name: string },
    input: { vote: Vote; comment?: string | null }
  ) => review.castVote(imageId, who, { ...input, expected: await seenOwnVote(imageId, who.id) });
  const castBulkVote = async (
    patientId: string,
    seriesId: string,
    who: { id: string; name: string },
    imageIds: string[],
    value: Vote
  ) =>
    review.castBulkVote(patientId, seriesId, who, imageIds, value, await seenOwnVotes(imageIds, who.id));
  const vote = (imageId: string, who: string, value: Vote, comment: string | null = null) =>
    castVote(imageId, reviewer(who), { vote: value, comment });

  // --- Effective state -----------------------------------------------------------

  describe('effective state', () => {
    it('zero votes -> NOT_REVIEWED (never NORMAL by default)', async () => {
      const image = await addImage(1);
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'NOT_REVIEWED',
        reviewStateSource: 'NONE',
        status: 'not_reviewed',
        isAbnormal: false,
        votesCount: 0,
      });
    });

    it('uncertain-only -> UNCERTAIN (not CONFLICTED)', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.UNCERTAIN);
      await vote(image, 'b', Vote.UNCERTAIN);
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'UNCERTAIN',
        reviewStateSource: 'VOTES',
        status: 'uncertain',
        isAbnormal: false,
        votesCount: 2,
        uncertainVotes: 2,
      });
    });

    it('disagreement -> CONFLICTED regardless of the majority', async () => {
      const image = await addImage(1);
      for (const who of ['a', 'b', 'c', 'd']) await vote(image, who, Vote.NORMAL);
      await vote(image, 'e', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'CONFLICTED',
        reviewStateSource: 'VOTES',
        status: 'conflicted',
        isAbnormal: false,
        votesCount: 5,
        normalVotes: 4,
        abnormalVotes: 1,
      });
    });

    it('unanimous ABNORMAL -> ABNORMAL, the only state with isAbnormal', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.ABNORMAL);
      await vote(image, 'b', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'ABNORMAL',
        status: 'abnormal',
        isAbnormal: true,
      });
    });
  });

  // --- Votes ---------------------------------------------------------------------

  describe('votes', () => {
    it('POST is create-or-change: one vote per reviewer, every change in the history', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL, 'fine');
      await vote(image, 'a', Vote.ABNORMAL, 'lesion?');
      await vote(image, 'a', Vote.ABNORMAL, 'lesion?'); // no change, no event

      expect(await rows('SELECT vote::text AS vote, comment FROM patient_image_review_votes')).toEqual([
        { vote: 'abnormal', comment: 'lesion?' },
      ]);
      expect(
        await rows(
          `SELECT action, "previousVote", "newVote", "previousComment", "newComment", "reviewerId"
           FROM patient_image_review_vote_events ORDER BY "createdAt"`
        )
      ).toEqual([
        { action: 'cast', previousVote: null, newVote: 'normal', previousComment: null, newComment: 'fine', reviewerId: 'sub-a' },
        { action: 'changed', previousVote: 'normal', newVote: 'abnormal', previousComment: 'fine', newComment: 'lesion?', reviewerId: 'sub-a' },
      ]);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', votesCount: 1 });
    });

    it('concurrent POSTs of one reviewer, all from "no vote yet": exactly one wins, the rest are conflicts (never the unique index)', async () => {
      const image = await addImage(1);
      const none = { voteId: null, revision: null };
      const results = await Promise.allSettled(
        [Vote.NORMAL, Vote.ABNORMAL, Vote.NORMAL, Vote.UNCERTAIN, Vote.NORMAL].map((value) =>
          review.castVote(image, reviewer('a'), { vote: value, expected: none })
        )
      );
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      for (const result of results.filter(({ status }) => status === 'rejected')) {
        expect((result as PromiseRejectedResult).reason).toMatchObject({ code: 'VOTE_CONFLICT', status: 409 });
      }
      const votes = await rows('SELECT vote::text AS vote, revision FROM patient_image_review_votes');
      expect(votes).toHaveLength(1);
      expect(votes[0].revision).toBe(1);
      expect(await rows('SELECT action FROM patient_image_review_vote_events')).toEqual([{ action: 'cast' }]);
      expect(await stateOf(image)).toMatchObject({ votesCount: 1 });
    });

    it('concurrent votes of many reviewers: no lost counter updates', async () => {
      const image = await addImage(1);
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => vote(image, `r${i}`, i < 7 ? Vote.NORMAL : Vote.ABNORMAL))
      );
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'CONFLICTED',
        votesCount: 10,
        normalVotes: 7,
        abnormalVotes: 3,
      });
    });

    it("PATCH cannot modify another reviewer's vote (or a vote of another image)", async () => {
      const image = await addImage(1);
      const other = await addImage(2);
      const theirs = await vote(image, 'a', Vote.NORMAL, 'mine');
      // As seen in the Series (any reviewer's vote is visible there).
      const seen = { voteId: theirs.id, revision: 1 };

      await expect(
        review.changeOwnVote(image, theirs.id, reviewer('b'), { vote: Vote.ABNORMAL, comment: null, expected: seen })
      ).rejects.toMatchObject({ code: 'VOTE_NOT_FOUND', status: 404 });
      await expect(
        review.changeOwnVote(other, theirs.id, reviewer('a'), { vote: Vote.ABNORMAL, comment: null, expected: seen })
      ).rejects.toMatchObject({ code: 'VOTE_NOT_FOUND', status: 404 });

      expect(await rows('SELECT vote::text AS vote, comment FROM patient_image_review_votes')).toEqual([
        { vote: 'normal', comment: 'mine' },
      ]);
      expect(await rows('SELECT action FROM patient_image_review_vote_events')).toEqual([{ action: 'cast' }]);

      // The owner can change it.
      await review.changeOwnVote(image, theirs.id, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'mine', expected: seen });
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL' });
    });
  });

  // --- Optimistic concurrency (issue #76) ------------------------------------------

  describe('optimistic concurrency of votes (issue #76)', () => {
    const NONE = { voteId: null, revision: null };
    const ownVote = async (imageId: string, who: string) =>
      (
        await rows(
          `SELECT id, vote::text AS vote, comment, revision FROM patient_image_review_votes
           WHERE "patientImageId" = $1 AND "reviewerId" = $2`,
          [imageId, `sub-${who}`]
        )
      )[0];
    const seenVote = async (imageId: string, who: string) => {
      const own = await ownVote(imageId, who);
      return own ? { voteId: own.id as string, revision: own.revision as number } : NONE;
    };
    /** Everything a vote may change: votes, history, cached state. */
    const reviewData = async (imageIds: string[]) => ({
      votes: await rows(
        `SELECT id, "patientImageId", "reviewerId", vote::text AS vote, comment, revision, "updatedAt"
         FROM patient_image_review_votes ORDER BY "patientImageId", "reviewerId"`
      ),
      events: await rows(
        `SELECT id, "patientImageId", "reviewerId", action, "newVote", "newComment"
         FROM patient_image_review_vote_events ORDER BY "createdAt", id`
      ),
      states: await Promise.all(imageIds.map(stateOf)),
    });
    const conflict = { code: 'VOTE_CONFLICT', status: 409 };

    /**
     * Holds the row locks of `imageIds` in another transaction (as a vote in
     * progress does) until released.
     */
    const holdImageLocks = async (imageIds: string[]) => {
      const transaction = await sequelize.transaction();
      await sequelize.query(
        'SELECT id FROM patients_images WHERE id IN (:ids) ORDER BY id FOR NO KEY UPDATE',
        { replacements: { ids: imageIds }, transaction }
      );
      return () => transaction.commit();
    };
    /** Deterministic barrier: until `n` sessions of this database wait on a lock. */
    const lockWaiters = async (n: number) => {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        const [{ waiting }] = await rows(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting as number) >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Expected ${n} sessions waiting on a lock.`);
    };
    /**
     * Runs `writers` truly concurrently: all of them start while the images
     * are locked and wait on the lock (same precondition, same moment), then
     * the lock is released. Returns their outcomes, in order.
     */
    const race = async (imageIds: string[], writers: (() => Promise<unknown>)[]) => {
      const release = await holdImageLocks(imageIds);
      const running = writers.map((write) => write());
      try {
        await lockWaiters(writers.length);
      } finally {
        await release();
      }
      return Promise.allSettled(running);
    };
    const outcomes = (results: PromiseSettledResult<unknown>[]) =>
      results.map((result) =>
        result.status === 'fulfilled' ? 'ok' : (result.reason as { code?: string }).code ?? String(result.reason)
      );

    it('every vote has a revision: 1 when cast, +1 on every change of its value or comment, unchanged by a no-op', async () => {
      const image = await addImage(1);
      await review.castVote(image, reviewer('a'), { vote: Vote.NORMAL, expected: NONE });
      expect(await ownVote(image, 'a')).toMatchObject({ vote: 'normal', comment: null, revision: 1 });
      await review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: await seenVote(image, 'a') });
      expect(await ownVote(image, 'a')).toMatchObject({ vote: 'abnormal', revision: 2 });
      // Comment only.
      await review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'nodule', expected: await seenVote(image, 'a') });
      expect(await ownVote(image, 'a')).toMatchObject({ comment: 'nodule', revision: 3 });
      // The same value and comment again: no change, no history, same revision.
      await review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'nodule', expected: await seenVote(image, 'a') });
      expect(await ownVote(image, 'a')).toMatchObject({ revision: 3 });
      expect(await rows('SELECT action FROM patient_image_review_vote_events ORDER BY "createdAt"')).toHaveLength(3);
      // PATCH: a no-op is refused as before (nothing to update), revision kept.
      const own = await seenVote(image, 'a');
      await expect(
        review.changeOwnVote(image, own.voteId as string, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'nodule', expected: own })
      ).rejects.toMatchObject({ code: 'NOTHING_TO_UPDATE', status: 400 });
      // Bulk: a changed value is a new revision; the same value is not.
      await castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.UNCERTAIN);
      expect(await ownVote(image, 'a')).toMatchObject({ vote: 'uncertain', comment: 'nodule', revision: 4 });
      await castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.UNCERTAIN);
      expect(await ownVote(image, 'a')).toMatchObject({ revision: 4 });
    });

    it('create/create: two "no vote yet" writes at the same time -> exactly one is cast, the other is a conflict', async () => {
      const image = await addImage(1);
      const before = await reviewData([image]);
      const results = await race([image], [
        () => review.castVote(image, reviewer('a'), { vote: Vote.NORMAL, comment: 'one', expected: NONE }),
        () => review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'two', expected: NONE }),
      ]);
      expect(outcomes(results).sort()).toEqual(['VOTE_CONFLICT', 'ok']);
      const winner = results.findIndex(({ status }) => status === 'fulfilled');
      const after = await reviewData([image]);
      expect(after.votes).toHaveLength(1);
      expect(after.votes[0]).toMatchObject({ vote: winner === 0 ? 'normal' : 'abnormal', revision: 1 });
      expect(after.events).toHaveLength(before.events.length + 1);
      expect(after.states[0]).toMatchObject({ votesCount: 1, reviewState: winner === 0 ? 'NORMAL' : 'ABNORMAL' });
    });

    it('update/update: two changes of the same revision -> exactly one wins (revision 2), one history event', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL, 'first');
      const seen = await seenVote(image, 'a');
      const results = await race([image], [
        () => review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'first', expected: seen }),
        () =>
          review.changeOwnVote(image, seen.voteId as string, reviewer('a'), {
            vote: Vote.UNCERTAIN,
            comment: 'first',
            expected: seen,
          }),
      ]);
      expect(outcomes(results).sort()).toEqual(['VOTE_CONFLICT', 'ok']);
      expect(await ownVote(image, 'a')).toMatchObject({ revision: 2 });
      expect(await rows('SELECT action FROM patient_image_review_vote_events ORDER BY "createdAt"')).toEqual([
        { action: 'cast' },
        { action: 'changed' },
      ]);
    });

    it('comment-only changes: a stale comment never overwrites a newer one', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.ABNORMAL, 'draft');
      const stale = await seenVote(image, 'a');
      // Session 2 changes only the comment.
      await review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'final', expected: stale });
      const before = await reviewData([image]);
      // Session 1 still has the first version: refused, nothing changes.
      await expect(
        review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, comment: 'older text', expected: stale })
      ).rejects.toMatchObject(conflict);
      await expect(
        review.changeOwnVote(image, stale.voteId as string, reviewer('a'), {
          vote: Vote.ABNORMAL,
          comment: 'older text',
          expected: stale,
        })
      ).rejects.toMatchObject(conflict);
      expect(await reviewData([image])).toEqual(before);
      expect(await ownVote(image, 'a')).toMatchObject({ comment: 'final', revision: 2 });
    });

    it('ABA: changed and changed back -> a request based on the first version is still a conflict', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL, null);
      const first = await seenVote(image, 'a'); // NORMAL, revision 1
      await vote(image, 'a', Vote.ABNORMAL, null); // revision 2
      await vote(image, 'a', Vote.NORMAL, null); // NORMAL again, revision 3
      const before = await reviewData([image]);
      // The value seen equals the stored value, but it is another version.
      await expect(
        review.castVote(image, reviewer('a'), { vote: Vote.UNCERTAIN, expected: first })
      ).rejects.toMatchObject(conflict);
      // Even a no-op based on it is refused (never a silent "success").
      await expect(
        review.castVote(image, reviewer('a'), { vote: Vote.NORMAL, expected: first })
      ).rejects.toMatchObject(conflict);
      expect(await reviewData([image])).toEqual(before);
      expect(await ownVote(image, 'a')).toMatchObject({ vote: 'normal', revision: 3 });
    });

    it('stale revision, unexpected own vote, wrong vote id: 409 VOTE_CONFLICT (PATCH of another reviewer\'s vote: 404), nothing changes', async () => {
      const image = await addImage(1);
      const theirs = await vote(image, 'b', Vote.NORMAL, 'theirs');
      await vote(image, 'a', Vote.NORMAL, 'mine');
      const mine = await seenVote(image, 'a');
      await vote(image, 'a', Vote.ABNORMAL, 'mine'); // revision 2
      const before = await reviewData([image]);
      const attempts: [Promise<unknown>, object][] = [
        // Stale revision.
        [review.castVote(image, reviewer('a'), { vote: Vote.UNCERTAIN, expected: mine }), conflict],
        [
          review.changeOwnVote(image, mine.voteId as string, reviewer('a'), { vote: Vote.UNCERTAIN, expected: mine }),
          conflict,
        ],
        // "No vote yet", but there is one.
        [review.castVote(image, reviewer('a'), { vote: Vote.UNCERTAIN, expected: NONE }), conflict],
        // Another reviewer's vote named as the own one.
        [
          review.castVote(image, reviewer('a'), { vote: Vote.UNCERTAIN, expected: { voteId: theirs.id, revision: 1 } }),
          conflict,
        ],
        // A vote id that does not exist.
        [
          review.castVote(image, reviewer('a'), {
            vote: Vote.UNCERTAIN,
            expected: { voteId: '00000000-0000-4000-8000-000000000000', revision: 2 },
          }),
          conflict,
        ],
        // PATCH of another reviewer's vote: not found (as before).
        [
          review.changeOwnVote(image, theirs.id, reviewer('a'), {
            vote: Vote.UNCERTAIN,
            expected: { voteId: theirs.id, revision: 1 },
          }),
          { code: 'VOTE_NOT_FOUND', status: 404 },
        ],
      ];
      for (const [attempt, error] of attempts) await expect(attempt).rejects.toMatchObject(error);
      expect(await reviewData([image])).toEqual(before);
    });

    it('missing or malformed preconditions fail closed: 428 / 400, nothing changes (service and bulk)', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL);
      const own = await seenVote(image, 'a');
      const before = await reviewData([image]);
      const required = { code: 'VOTE_PRECONDITION_REQUIRED', status: 428 };
      const invalid = { code: 'INVALID_VOTE_PRECONDITION', status: 400 };
      const cases: [Promise<unknown>, object][] = [
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL }), required],
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: null }), required],
        [review.changeOwnVote(image, own.voteId as string, reviewer('a'), { vote: Vote.ABNORMAL }), required],
        [review.castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.ABNORMAL), required],
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: { voteId: own.voteId, revision: null } }), invalid],
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: { voteId: null, revision: 1 } }), invalid],
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: { voteId: own.voteId, revision: 0 } }), invalid],
        [review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: { voteId: 'not-a-uuid', revision: 1 } }), invalid],
        // PATCH naming another vote than the one of the URL.
        [review.changeOwnVote(image, own.voteId as string, reviewer('a'), { vote: Vote.ABNORMAL, expected: NONE }), invalid],
        // Bulk: each selected image exactly once.
        [review.castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.ABNORMAL, []), invalid],
        [
          review.castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.ABNORMAL, [
            { imageId: image, ...own },
            { imageId: image, ...own },
          ]),
          invalid,
        ],
        [
          review.castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.ABNORMAL, [
            { imageId: id(99), ...NONE },
          ]),
          invalid,
        ],
      ];
      for (const [attempt, error] of cases) await expect(attempt).rejects.toMatchObject(error);
      expect(await reviewData([image])).toEqual(before);
    });

    it('independent reviewers never conflict: concurrent writes of two reviewers on one image both succeed', async () => {
      const image = await addImage(1);
      const results = await race([image], [
        () => review.castVote(image, reviewer('a'), { vote: Vote.NORMAL, expected: NONE }),
        () => review.castVote(image, reviewer('b'), { vote: Vote.ABNORMAL, expected: NONE }),
      ]);
      expect(outcomes(results)).toEqual(['ok', 'ok']);
      expect(await stateOf(image)).toMatchObject({ votesCount: 2, reviewState: 'CONFLICTED' });
    });

    it('a stale bulk vote is refused as a whole: no image, vote, history or cached state changes', async () => {
      const ids = await addImages(1, 4);
      await vote(ids[1], 'a', Vote.NORMAL, 'keep me');
      const seen = await seenOwnVotes(ids, 'sub-a');
      // Another session changes one of them meanwhile.
      await vote(ids[1], 'a', Vote.UNCERTAIN, 'keep me');
      const before = await reviewData(ids);
      await expect(
        review.castBulkVote(PATIENT, SERIES, reviewer('a'), ids, Vote.ABNORMAL, seen)
      ).rejects.toMatchObject({ ...conflict, message: expect.stringContaining('changed since you saw it') });
      expect(await reviewData(ids)).toEqual(before);
      // With the current versions it goes through, keeping the comment.
      await castBulkVote(PATIENT, SERIES, reviewer('a'), ids, Vote.ABNORMAL);
      expect(await ownVote(ids[1], 'a')).toMatchObject({ vote: 'abnormal', comment: 'keep me', revision: 3 });
    });

    it('single vs bulk at the same time: exactly one wins; a lost bulk vote changes no image at all', async () => {
      const ids = await addImages(1, 3);
      await vote(ids[0], 'a', Vote.NORMAL, 'note');
      const single = await seenVote(ids[0], 'a');
      const bulkSeen = await seenOwnVotes(ids, 'sub-a');
      const results = await race(ids, [
        () => review.castBulkVote(PATIENT, SERIES, reviewer('a'), ids, Vote.ABNORMAL, bulkSeen),
        () =>
          review.changeOwnVote(ids[0], single.voteId as string, reviewer('a'), {
            vote: Vote.UNCERTAIN,
            comment: 'note',
            expected: single,
          }),
      ]);
      const [bulkOutcome, singleOutcome] = outcomes(results);
      expect([bulkOutcome, singleOutcome].sort()).toEqual(['VOTE_CONFLICT', 'ok']);
      const own = await Promise.all(ids.map((image) => ownVote(image, 'a')));
      if (bulkOutcome === 'ok') {
        expect(own.map((row) => row?.vote)).toEqual(['abnormal', 'abnormal', 'abnormal']);
        expect(own[0]).toMatchObject({ comment: 'note', revision: 2 });
      } else {
        // The single change won: the bulk vote created or changed nothing.
        expect(own[0]).toMatchObject({ vote: 'uncertain', revision: 2 });
        expect(own.slice(1)).toEqual([undefined, undefined]);
      }
    });

    it('bulk vs bulk at the same time on overlapping images: exactly one wins, the other changes nothing', async () => {
      const ids = await addImages(1, 3);
      const left = [ids[0], ids[1]];
      const right = [ids[1], ids[2]];
      const leftSeen = await seenOwnVotes(left, 'sub-a');
      const rightSeen = await seenOwnVotes(right, 'sub-a');
      const results = await race(ids, [
        () => review.castBulkVote(PATIENT, SERIES, reviewer('a'), left, Vote.NORMAL, leftSeen),
        () => review.castBulkVote(PATIENT, SERIES, reviewer('a'), right, Vote.ABNORMAL, rightSeen),
      ]);
      const [leftOutcome, rightOutcome] = outcomes(results);
      expect([leftOutcome, rightOutcome].sort()).toEqual(['VOTE_CONFLICT', 'ok']);
      const own = await Promise.all(ids.map((image) => ownVote(image, 'a')));
      expect(own.map((row) => row?.vote)).toEqual(
        leftOutcome === 'ok' ? ['normal', 'normal', undefined] : [undefined, 'abnormal', 'abnormal']
      );
      expect(await rows('SELECT 1 FROM patient_image_review_vote_events')).toHaveLength(2);
    });

    it('freeze comes first: a frozen review refuses with REVIEW_FROZEN (not VOTE_CONFLICT), current or stale', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL);
      const seen = await seenVote(image, 'a');
      await review.freezeReview(ADMIN, 'dataset export');
      const before = await reviewData([image]);
      const frozen = { code: 'REVIEW_FROZEN', status: 409 };
      await expect(review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: seen })).rejects.toMatchObject(frozen);
      await expect(review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: NONE })).rejects.toMatchObject(frozen);
      await expect(
        review.castBulkVote(PATIENT, SERIES, reviewer('a'), [image], Vote.ABNORMAL, [{ imageId: image, ...seen }])
      ).rejects.toMatchObject(frozen);
      expect(await reviewData([image])).toEqual(before);
      await review.unfreezeReview(ADMIN);
      await review.castVote(image, reviewer('a'), { vote: Vote.ABNORMAL, expected: seen });
      expect(await ownVote(image, 'a')).toMatchObject({ vote: 'abnormal', revision: 2 });
    });

    it('Complete review keeps its semantics: it writes no vote and changes no revision', async () => {
      const image = await addImage(1);
      const other = await addImage(2);
      await vote(image, 'f', Vote.ABNORMAL);
      await completeSeries(SERIES, 'f');
      expect(await ownVote(image, 'f')).toMatchObject({ vote: 'abnormal', revision: 1 });
      expect(await ownVote(other, 'f')).toBeUndefined();
      expect(await stateOf(other)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });
    });
  });

  // --- Resolutions -----------------------------------------------------------------

  describe('resolutions', () => {
    it('take precedence over votes, keep history, and removal lets the votes decide again', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL);
      await vote(image, 'b', Vote.ABNORMAL);

      await review.setResolution(image, ADMIN, { label: ReviewResolutionLabel.ABNORMAL, comment: 'checked' });
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'ABNORMAL',
        reviewStateSource: 'RESOLUTION',
        status: 'admin_resolved',
        isAbnormal: true,
        adminResolutionId: 'sub-admin',
        adminResolutionName: 'Admin',
        resolutionComment: 'checked',
      });

      await review.setResolution(image, ADMIN, { label: ReviewResolutionLabel.UNCERTAIN });
      const history = await rows(
        `SELECT label, origin, "supersededAt" IS NOT NULL AS superseded, "supersededById"
         FROM patient_image_review_resolutions ORDER BY "createdAt"`
      );
      expect(history).toEqual([
        { label: 'ABNORMAL', origin: 'admin', superseded: true, supersededById: 'sub-admin' },
        { label: 'UNCERTAIN', origin: 'admin', superseded: false, supersededById: null },
      ]);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'UNCERTAIN', isAbnormal: false });

      await review.removeResolution(image, ADMIN);
      expect(await stateOf(image)).toMatchObject({
        reviewState: 'CONFLICTED',
        reviewStateSource: 'VOTES',
        status: 'conflicted',
        adminResolutionId: null,
        adminResolutionName: null,
        resolutionComment: null,
        resolvedAt: null,
      });
      expect(await rows('SELECT 1 FROM patient_image_review_resolutions')).toHaveLength(2);
      await expect(review.removeResolution(image, ADMIN)).rejects.toMatchObject({
        code: 'NO_ACTIVE_RESOLUTION',
      });
    });
  });

  describe('database constraints', () => {
    const insertResolution = (imageId: string, values: string) =>
      sequelize.query(
        `INSERT INTO patient_image_review_resolutions
           (id, "patientImageId", label, origin, "resolverId", "resolverName", "confirmedByName", "supersededAt", "createdAt")
         VALUES (gen_random_uuid(), '${imageId}', ${values}, now())`
      );

    it('at most one active resolution and one active freeze', async () => {
      const image = await addImage(1);
      await insertResolution(image, `'NORMAL', 'admin', 'a', 'A', NULL, NULL`);
      await expect(
        insertResolution(image, `'ABNORMAL', 'admin', 'a', 'A', NULL, NULL`)
      ).rejects.toMatchObject({
        parent: { code: '23505', constraint: 'patient_image_review_resolutions_one_active' },
      });
      await review.freezeReview(ADMIN, 'one');
      await expect(
        sequelize.query(
          `INSERT INTO review_freezes (id, reason, "frozenById", "frozenByName", "frozenAt")
           VALUES (gen_random_uuid(), 'two', 'a', 'A', now())`
        )
      ).rejects.toMatchObject({ parent: { code: '23505', constraint: 'review_freezes_one_active' } });
    });

    it.each([
      ['an unknown label', `'MAYBE', 'admin', 'a', 'A', NULL, NULL`, 'patient_image_review_resolutions_label'],
      ['an admin resolution without a label', `NULL, 'admin', 'a', 'A', NULL, NULL`, 'patient_image_review_resolutions_labelled'],
      ['an admin resolution without a resolver', `'NORMAL', 'admin', NULL, NULL, NULL, NULL`, 'patient_image_review_resolutions_admin_resolver'],
      ['an active set-aside legacy resolution', `NULL, 'legacy_unlabeled', NULL, NULL, 'Op', NULL`, 'patient_image_review_resolutions_unlabeled_inactive'],
      ['a legacy resolution without the operator', `'NORMAL', 'legacy_confirmed', NULL, NULL, NULL, NULL`, 'patient_image_review_resolutions_confirmed'],
    ])('rejects %s', async (_, values, constraint) => {
      const image = await addImage(1);
      await expect(insertResolution(image, values)).rejects.toMatchObject({
        parent: { code: '23514', constraint },
      });
    });
  });

  // --- Complete review (per reviewer, implicit NORMAL) ------------------------------

  describe('complete review', () => {
    it.each([
      ['different patients', OTHER_PATIENT, FOREIGN_SERIES],
      ['independent Series of one patient', PATIENT, OTHER_SERIES],
    ] as const)('allows parallel completions for %s under shared import locks', async (_label, secondPatient, secondSeries) => {
      const firstImage = await addImage(1);
      const secondImage = await addImage(2, { series: secondSeries });
      const queryHost = sequelize as unknown as { query: (...args: unknown[]) => Promise<unknown> };
      const original = queryHost.query;
      const release = gate();
      let acquired = 0;
      const holderPids = new Set<number>();
      queryHost.query = async (...args) => {
        const result = await original.apply(sequelize, args);
        const sql = typeof args[0] === 'string' ? args[0] : '';
        const key = (args[1] as { replacements?: { key?: number } } | undefined)?.replacements?.key;
        if (/pg_try_advisory_xact_lock(?:_shared)?/i.test(sql) && key === 4_352_001) {
          const transaction = (
            args[1] as { transaction?: Transaction } | undefined
          )?.transaction;
          const [binding] = (await original.call(
            sequelize,
            'SELECT pg_backend_pid()::int AS pid, current_database() AS db',
            { transaction, type: QueryTypes.SELECT }
          )) as { pid: number; db: string }[];
          expect(binding.db).toBe('childbex_test');
          holderPids.add(binding.pid);
          acquired++;
          await release.opened;
        }
        return result;
      };
      const first = review.completeSeriesReview(PATIENT, SERIES, reviewer('parallel-a'), [firstImage]);
      first.catch(() => undefined);
      let second: Promise<unknown> | undefined;
      try {
        const deadline = Date.now() + 2000;
        while (acquired < 1 && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(acquired).toBe(1);
        second = review.completeSeriesReview(secondPatient, secondSeries, reviewer('parallel-b'), [secondImage]);
        second.catch(() => undefined);
        let holders = 0;
        while (Date.now() < deadline) {
          const [row] = (await original.call(
            sequelize,
            `SELECT count(*)::int AS holders FROM pg_locks
             WHERE locktype='advisory' AND classid=0 AND objid=4352001
               AND objsubid=1 AND granted AND mode='ShareLock'
               AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
               AND pid=ANY($1::int[])`,
            { bind: [[...holderPids]], type: QueryTypes.SELECT }
          )) as { holders: number }[];
          holders = row.holders;
          if (acquired === 2 && holders >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (acquired !== 2 || holderPids.size !== 2 || holders !== 2)
          throw Error('E42_PARALLEL_SHARED_HOLDERS_MISSING');
        expect({ acquired, distinctPids: holderPids.size, holders }).toEqual({
          acquired: 2,
          distinctPids: 2,
          holders: 2,
        });
      } finally {
        release.open();
        await Promise.allSettled([first, second]);
        queryHost.query = original;
      }
      expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(2);
    });

    it('serializes two completions of the same Series on its Image row', async () => {
      const image = await addImage(1);
      const queryHost = sequelize as unknown as { query: (...args: unknown[]) => Promise<unknown> };
      const original = queryHost.query;
      const release = gate();
      let entered!: (pid: number) => void;
      const locked = new Promise<number>((resolve) => (entered = resolve));
      let paused = false;
      queryHost.query = async (...args) => {
        const result = await original.apply(sequelize, args);
        const sql = typeof args[0] === 'string' ? args[0] : '';
        if (!paused && /patients_images/i.test(sql) && /FOR NO KEY UPDATE/i.test(sql)) {
          paused = true;
          const transaction = (args[1] as { transaction?: Transaction } | undefined)?.transaction;
          const [row] = await original.call(sequelize, 'SELECT pg_backend_pid() AS pid', {
            transaction, type: QueryTypes.SELECT,
          }) as { pid: number }[];
          entered(row.pid);
          await release.opened;
        }
        return result;
      };
      const first = review.completeSeriesReview(PATIENT, SERIES, reviewer('same-a'), [image]);
      first.catch(() => undefined);
      let second: Promise<unknown> | undefined;
      try {
        const holderPid = await locked;
        second = review.completeSeriesReview(PATIENT, SERIES, reviewer('same-b'), [image]);
        second.catch(() => undefined);
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [state] = await original.call(sequelize,
            `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
             WHERE a.application_name=$1 AND a.pid<>$2
               AND $2=ANY(pg_blocking_pids(a.pid))) AS blocked`,
            { bind: [scratch.schema, holderPid], type: QueryTypes.SELECT }
          ) as { blocked: boolean }[];
          if (state.blocked) { blocked = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
      } finally {
        release.open();
        await Promise.allSettled([first, second]);
        queryHost.query = original;
      }
      expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(2);
    });

    it('fails promptly behind an exclusive import writer, releases freeze, and permits manual retry', async () => {
      const image = await addImage(1);
      const before = await stateOf(image);
      const writer = await sequelize.transaction();
      try {
        await sequelize.query('SELECT pg_advisory_xact_lock($1::bigint)', {
          bind: [4_352_001], transaction: writer,
        });
        const completion = completeSeries();
        expect(await settlesWithin(completion, 1000)).toBe(true);
        await expect(completion).rejects.toMatchObject({
          code: 'DICOM_PERSISTENCE_BUSY', status: 409,
        });
        expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(0);
        expect(await stateOf(image)).toEqual(before);
        await expect(review.freezeReview(ADMIN, 'synthetic release check'))
          .resolves.toMatchObject({ frozen: true });
        await review.unfreezeReview(ADMIN);
      } finally {
        await writer.rollback();
      }
      expect((await completeSeries()).imageCount).toBe(1);
      expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(1);
    });

    it.each([
      [
        'Series reparent',
        'UPDATE series SET "studyId"=$2 WHERE id=$1',
        [SERIES, OTHER_STUDY],
      ],
      [
        'Study reparent',
        'UPDATE studies SET "patientId"=$2 WHERE id=$1',
        [STUDY, OTHER_PATIENT],
      ],
      [
        'Patient identity change',
        'UPDATE patients SET id=$2 WHERE id=$1',
        [PATIENT, '11111111-1111-4111-8111-111111111113'],
      ],
      [
        'Patient trash',
        'UPDATE patients SET "deletedAt"=now() WHERE id=$1',
        [PATIENT],
      ],
      ['Patient deletion', 'DELETE FROM patients WHERE id=$1', [PATIENT]],
    ] as const)(
      'keeps ownership valid when completion precedes %s',
      async (_label, mutation, bind) => {
        const imageId = await addImage(1);
        const queryHost = sequelize as unknown as {
          query: (...args: unknown[]) => Promise<unknown>;
        };
        const original = queryHost.query;
        let resume!: () => void;
        const pause = new Promise<void>((resolve) => {
          resume = resolve;
        });
        let entered!: (pid: number) => void;
        const seriesLocked = new Promise<number>((resolve) => {
          entered = resolve;
        });
        let paused = false;
        queryHost.query = async (...args) => {
          const result = await original.apply(sequelize, args);
          const sql =
            typeof args[0] === 'string'
              ? args[0]
              : (args[0] as { query?: string } | undefined)?.query ?? '';
          if (!paused && /FROM series WHERE id.*FOR SHARE/i.test(sql)) {
            paused = true;
            const transaction = (
              args[1] as
                | { transaction?: import('sequelize').Transaction }
                | undefined
            )?.transaction;
            const pids = (await original.call(
              sequelize,
              'SELECT pg_backend_pid() AS pid',
              {
                transaction,
                type: QueryTypes.SELECT,
              }
            )) as { pid: number }[];
            entered(pids[0].pid);
            await pause;
          }
          return result;
        };
        const completion = review.completeSeriesReview(
          PATIENT,
          SERIES,
          reviewer('ownership'),
          [imageId]
        );
        completion.catch(() => undefined);
        let writer: import('sequelize').Transaction | undefined;
        try {
          const completionPid = await seriesLocked;
          writer = await sequelize.transaction();
          const [identity] = await sequelize.query<{ pid: number }>(
            'SELECT pg_backend_pid() AS pid',
            { transaction: writer, type: QueryTypes.SELECT }
          );
          expect(identity.pid).not.toBe(completionPid);
          let outcome: 'updated' | string | undefined;
          const reparent = sequelize
            .query(mutation, {
              bind: [...bind],
              transaction: writer,
            })
            .then(
              () => {
                outcome = 'updated';
              },
              (error: { parent?: { code?: string } }) => {
                outcome = error.parent?.code ?? 'unknown-error';
              }
            );
          let blocked = false;
          for (let attempt = 0; attempt < 100 && !outcome; attempt++) {
            const [state] = (await original.call(
              sequelize,
              'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked',
              { bind: [completionPid, identity.pid], type: QueryTypes.SELECT }
            )) as { blocked: boolean }[];
            if (state.blocked) {
              blocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          if (_label === 'Patient trash' && !blocked)
            throw Error('E42_PATIENT_SHARE_BLOCK_MISSING');
          if (_label === 'Patient trash' || _label === 'Patient deletion')
            expect(blocked).toBe(true);
          if (blocked) {
            resume();
            const result = await completion;
            expect(result.imageCount).toBe(1);
            await reparent;
            expect(outcome).toBe('updated');
            await writer.commit();
            expect(
              await rows('SELECT id FROM series_review_completions')
            ).toHaveLength(_label === 'Patient deletion' ? 0 : 1);
          } else {
            await reparent;
            if (outcome === 'updated') await writer.commit();
            else await writer.rollback();
            resume();
            const result = await completion.then(
              () => 'completed',
              (error: { code?: string }) => error.code ?? 'unknown-error'
            );
            // E.3C obtains the import key before a physical Series update.
            // Completion already holds it, so this writer must fail fast.
            expect(outcome).toBe('55P03');
            expect(result).toBe('completed');
            expect(
              await rows('SELECT id FROM series_review_completions')
            ).toHaveLength(1);
            expect(
              await rows('SELECT "studyId" FROM series WHERE id=$1', [SERIES])
            ).toEqual([{ studyId: STUDY }]);
          }
        } finally {
          resume();
          queryHost.query = original;
          if (
            writer &&
            !(writer as typeof writer & { finished?: string }).finished
          )
            await writer.rollback();
        }
      }
    );

    it.each([
      [
        'Series reparent',
        'UPDATE series SET "studyId"=$2 WHERE id=$1',
        [SERIES, OTHER_STUDY],
      ],
      [
        'Study reparent',
        'UPDATE studies SET "patientId"=$2 WHERE id=$1',
        [STUDY, OTHER_PATIENT],
      ],
      [
        'Patient trash',
        'UPDATE patients SET "deletedAt"=now() WHERE id=$1',
        [PATIENT],
      ],
      [
        'Patient identity change',
        'UPDATE patients SET id=$2 WHERE id=$1',
        [PATIENT, '11111111-1111-4111-8111-111111111113'],
      ],
      ['Patient deletion', 'DELETE FROM patients WHERE id=$1', [PATIENT]],
    ] as const)(
      'revalidates %s committed before legacy completion obtains ownership locks',
      async (_label, mutation, bind) => {
        const imageId = await addImage(1);
        const writer = await sequelize.transaction();
        let committed = false;
        try {
          const [identity] = await sequelize.query<{ pid: number }>(
            'SELECT pg_backend_pid() AS pid',
            { transaction: writer, type: QueryTypes.SELECT }
          );
          if (_label === 'Series reparent') {
            // A mixed writer may hold an Image review row before it requests
            // the import key for a physical Series mutation.
            await sequelize.query(
              'UPDATE patients_images SET notes=$2 WHERE id=$1',
              {
                bind: [imageId, 'synthetic mixed writer'],
                transaction: writer,
              }
            );
          }
          await sequelize.query(mutation, {
            bind: [...bind],
            transaction: writer,
          });
          const completion = review.completeSeriesReview(
            PATIENT,
            SERIES,
            reviewer('ownership-first'),
            [imageId]
          );
          completion.catch(() => undefined);
          if (_label !== 'Patient trash') {
            // These physical writes hold the exclusive import key. Completion
            // fails at its shared try-lock; retry rechecks changed ownership.
            await expect(completion).rejects.toMatchObject({
              code: 'DICOM_PERSISTENCE_BUSY',
              status: 409,
            });
            expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(0);
            await writer.commit();
            committed = true;
            await expect(
              review.completeSeriesReview(PATIENT, SERIES, reviewer('ownership-retry'), [imageId])
            ).rejects.toMatchObject({ code: 'SERIES_NOT_FOUND' });
            return;
          }
          let blocked = false;
          for (let attempt = 0; attempt < 200; attempt++) {
            const [state] = await sequelize.query<{ blocked: boolean }>(
              `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
               WHERE a.application_name=$1 AND a.pid<>$2
                 AND $2=ANY(pg_blocking_pids(a.pid))) AS blocked`,
              {
                bind: [scratch.schema, identity.pid],
                type: QueryTypes.SELECT,
              }
            );
            if (state.blocked) {
              blocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(blocked).toBe(true);
          await writer.commit();
          committed = true;
          await expect(completion).rejects.toMatchObject({
            code: 'SERIES_NOT_FOUND',
          });
          expect(
            await rows('SELECT id FROM series_review_completions')
          ).toHaveLength(0);
        } finally {
          if (!committed) await writer.rollback();
        }
      }
    );

    it('fails a mixed Image-first physical writer before it can invert Series and Image locks', async () => {
      const imageId = await addImage(1);
      const writer = await sequelize.transaction();
      const queryHost = sequelize as unknown as {
        query: (...args: unknown[]) => Promise<unknown>;
      };
      const original = queryHost.query;
      let release!: () => void;
      const pause = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const seriesLocked = new Promise<void>((resolve) => (entered = resolve));
      let paused = false;
      let completion: ReturnType<typeof review.completeSeriesReview> | undefined;
      try {
        await sequelize.query(
          'UPDATE patients_images SET notes=$2 WHERE id=$1',
          {
            bind: [imageId, 'synthetic uncommitted note'],
            transaction: writer,
          }
        );
        queryHost.query = async (...args) => {
          const result = await original.apply(sequelize, args);
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (!paused && /FROM series WHERE id.*FOR SHARE/i.test(sql)) {
            paused = true;
            entered();
            await pause;
          }
          return result;
        };
        completion = review.completeSeriesReview(
          PATIENT,
          SERIES,
          reviewer('mixed-writer'),
          [imageId]
        );
        completion.catch(() => undefined);
        await seriesLocked;
        await sequelize.query("SET LOCAL lock_timeout = '1s'", {
          transaction: writer,
        });
        let physicalError:
          | { parent?: { code?: string; constraint?: string } }
          | undefined;
        try {
          await sequelize.query('UPDATE series SET "studyId"=$2 WHERE id=$1', {
            bind: [SERIES, OTHER_STUDY],
            transaction: writer,
          });
        } catch (error) {
          physicalError = error as typeof physicalError;
        }
        if (
          physicalError?.parent?.code !== '55P03' ||
          physicalError.parent.constraint !== 'project_physical_write_serial'
        )
          throw Error('E42_MIXED_PHYSICAL_GUARD_MISSING');
        expect(physicalError).toMatchObject({
          parent: { code: '55P03', constraint: 'project_physical_write_serial' },
        });
        await writer.rollback();
        release();
        expect((await completion).imageCount).toBe(1);
        expect(
          await rows('SELECT id FROM series_review_completions')
        ).toHaveLength(1);
        expect(
          await rows('SELECT notes FROM patients_images WHERE id=$1', [imageId])
        ).toEqual([{ notes: null }]);
        expect(
          await rows('SELECT "studyId" FROM series WHERE id=$1', [SERIES])
        ).toEqual([{ studyId: STUDY }]);
      } finally {
        if (!(writer as typeof writer & { finished?: string }).finished)
          await writer.rollback();
        release();
        await Promise.allSettled([completion]);
        queryHost.query = original;
      }
    });

    it.each([
      Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
      Transaction.ISOLATION_LEVELS.SERIALIZABLE,
    ])(
      'rejects a stale %s ownership snapshot after Study reparenting',
      async (isolationLevel) => {
        const transaction = await sequelize.transaction({ isolationLevel });
        try {
          const [{ studyId }] = await sequelize.query<{ studyId: string }>(
            'SELECT "studyId" FROM series WHERE id=$1',
            { bind: [SERIES], transaction, type: QueryTypes.SELECT }
          );
          expect(studyId).toBe(STUDY);
          await sequelize.query(
            'UPDATE studies SET "patientId"=$2 WHERE id=$1',
            {
              bind: [STUDY, OTHER_PATIENT],
            }
          );
          const { findOwnedSeries } =
            require('./hierarchy.service') as typeof import('./hierarchy.service');
          await expect(
            findOwnedSeries(PATIENT, SERIES, transaction, {
              lockHierarchy: true,
            })
          ).rejects.toMatchObject({ parent: { code: '40001' } });
        } finally {
          await transaction.rollback();
        }
        expect(
          await rows('SELECT id FROM series_review_completions')
        ).toHaveLength(0);
      }
    );

    it('serializes membership creation and keeps a linked hierarchy immutable', async () => {
      const imageId = await addImage(1);
      const projectId = '55555555-5555-4555-8555-555555555551';
      await sequelize.query(
        `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
         VALUES ($1, 'synthetic-membership', 'Synthetic Membership', now(), now())`,
        { bind: [projectId] }
      );
      const queryHost = sequelize as unknown as {
        query: (...args: unknown[]) => Promise<unknown>;
      };
      const original = queryHost.query;
      let release!: () => void;
      const pause = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const seriesLocked = new Promise<void>((resolve) => (entered = resolve));
      let paused = false;
      queryHost.query = async (...args) => {
        const result = await original.apply(sequelize, args);
        const sql = typeof args[0] === 'string' ? args[0] : '';
        if (!paused && /FROM series WHERE id.*FOR SHARE/i.test(sql)) {
          paused = true;
          entered();
          await pause;
        }
        return result;
      };
      const completion = review.completeSeriesReview(
        PATIENT,
        SERIES,
        reviewer('membership'),
        [imageId]
      );
      completion.catch(() => undefined);
      const addMembership = () =>
        sequelize.query(
          `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
           VALUES ($1, $2, 'synthetic', 'Synthetic', now(), 'archive_add')`,
          { bind: [projectId, SERIES] }
        );
      try {
        await seriesLocked;
        await expect(addMembership()).rejects.toMatchObject({
          parent: { code: '55P03' },
        });
        expect(await rows('SELECT * FROM project_series')).toHaveLength(0);
      } finally {
        release();
        queryHost.query = original;
      }
      expect((await completion).imageCount).toBe(1);
      await addMembership();
      expect(await rows('SELECT * FROM project_series')).toHaveLength(1);
      await expect(
        sequelize.query('UPDATE series SET "studyId"=$2 WHERE id=$1', {
          bind: [SERIES, OTHER_STUDY],
        })
      ).rejects.toMatchObject({ parent: { code: '23514' } });
      await expect(
        sequelize.query('UPDATE studies SET "patientId"=$2 WHERE id=$1', {
          bind: [STUDY, OTHER_PATIENT],
        })
      ).rejects.toMatchObject({ parent: { code: '23514' } });
      await expect(
        sequelize.query('UPDATE patients SET "deletedAt"=now() WHERE id=$1', {
          bind: [PATIENT],
        })
      ).rejects.toMatchObject({ parent: { code: '23514' } });
      expect(
        await rows('SELECT id FROM series_review_completions')
      ).toHaveLength(1);
    });

    it('gives the reviewer an implicit NORMAL on every unvoted image, without vote rows', async () => {
      const untouched = await addImage(1);
      const ownAbnormal = await addImage(2);
      const ownUncertain = await addImage(3);
      const broken = await addImage(4, { broken: true });
      const elsewhere = await addImage(5, { series: OTHER_SERIES });
      await vote(ownAbnormal, 'f', Vote.ABNORMAL);
      await vote(ownUncertain, 'f', Vote.UNCERTAIN);

      const result = await completeSeries();

      expect(result).toEqual({
        completionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        completedAt: expect.any(String),
        imageSetRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
        imageCount: 3,
        explicitAbnormal: 1,
        explicitUncertain: 1,
        explicitNormal: 0,
        implicitNormal: 1,
        skippedBroken: 1,
      });
      expect(
        await rows(
          `SELECT "seriesId", "reviewerId", "reviewerName", "imageIds", "imageCount", "imageSetHash",
                  "completedAt" IS NOT NULL AS "hasCompletedAt"
           FROM series_review_completions`
        )
      ).toEqual([
        {
          seriesId: SERIES,
          reviewerId: 'sub-f',
          reviewerName: 'Reviewer f',
          imageIds: [untouched, ownAbnormal, ownUncertain].sort(),
          imageCount: 3,
          imageSetHash: result.imageSetRevision,
          hasCompletedAt: true,
        },
      ]);
      // No redundant explicit NORMAL rows, no per-image completion rows.
      expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(2);
      expect(await rows('SELECT 1 FROM patient_image_review_vote_events')).toHaveLength(2);
      expect(await rows('SELECT 1 FROM patient_image_review_completions')).toHaveLength(0);

      expect(await stateOf(untouched)).toMatchObject({
        reviewState: 'NORMAL',
        reviewStateSource: 'FINISH_REVIEW',
        status: 'normal',
        isAbnormal: false,
        votesCount: 0,
        normalVotes: 0,
      });
      expect(await stateOf(ownAbnormal)).toMatchObject({ reviewState: 'ABNORMAL', reviewStateSource: 'VOTES' });
      expect(await stateOf(ownUncertain)).toMatchObject({ reviewState: 'UNCERTAIN', reviewStateSource: 'VOTES' });
      expect(await stateOf(broken)).toMatchObject({ reviewState: 'NOT_REVIEWED', status: 'broken' });
      expect(await stateOf(elsewhere)).toMatchObject({ reviewState: 'NOT_REVIEWED' });
    });

    it('radiologist example: 300 images, 2 Abnormal + 1 Not sure, then Complete -> 297 implicit Normal, 3 vote rows', async () => {
      const ids: string[] = [];
      ids.push(...(await addImages(1, 300)));
      await vote(id(87), 'a', Vote.ABNORMAL);
      await vote(id(88), 'a', Vote.ABNORMAL);
      await vote(id(154), 'a', Vote.UNCERTAIN);

      const result = await completeSeries(SERIES, 'a');

      expect(result).toMatchObject({
        imageCount: 300,
        explicitAbnormal: 2,
        explicitUncertain: 1,
        explicitNormal: 0,
        implicitNormal: 297,
      });
      // No explicit Normal rows were created.
      expect(await rows(`SELECT vote::text AS vote, count(*)::int AS n FROM patient_image_review_votes GROUP BY vote ORDER BY vote`)).toEqual([
        { vote: 'abnormal', n: 2 },
        { vote: 'uncertain', n: 1 },
      ]);
      expect(await rows('SELECT 1 FROM patient_image_review_vote_events')).toHaveLength(3);
      expect(await rows(`SELECT "reviewState", "reviewStateSource", count(*)::int AS n FROM patients_images GROUP BY 1, 2 ORDER BY 1`)).toEqual([
        { reviewState: 'ABNORMAL', reviewStateSource: 'VOTES', n: 2 },
        { reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW', n: 297 },
        { reviewState: 'UNCERTAIN', reviewStateSource: 'VOTES', n: 1 },
      ]);
      // The Series read tells explicit from implicit opinions.
      const { getPatientSeries } = require('./hierarchy.service');
      const series = await getPatientSeries(PATIENT, SERIES);
      const byId = new Map(series.images.map((image: { id: string }) => [image.id, image]));
      expect(byId.get(id(87))).toMatchObject({ votes: [expect.objectContaining({ reviewerId: 'sub-a', vote: 'abnormal' })], implicitNormals: [] });
      expect(byId.get(id(154))).toMatchObject({ votes: [expect.objectContaining({ vote: 'uncertain' })], implicitNormals: [] });
      expect(byId.get(id(1))).toMatchObject({ votes: [], implicitNormals: [expect.objectContaining({ reviewerId: 'sub-a' })] });
      expect(series.review.completions).toEqual([expect.objectContaining({ reviewerId: 'sub-a', imageCount: 300, current: true })]);
    });

    it('does not lock the review: the reviewer changes any decision later, without reopening', async () => {
      const image = await addImage(1);
      const other = await addImage(2);
      await vote(other, 'f', Vote.ABNORMAL);
      await completeSeries();
      expect(await stateOf(image)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });

      // implicit Normal -> Abnormal -> Not sure -> Normal (explicit) -> Abnormal
      for (const [value, expected] of [
        [Vote.ABNORMAL, 'ABNORMAL'],
        [Vote.UNCERTAIN, 'UNCERTAIN'],
        [Vote.NORMAL, 'NORMAL'],
        [Vote.ABNORMAL, 'ABNORMAL'],
        [Vote.UNCERTAIN, 'UNCERTAIN'],
        [Vote.ABNORMAL, 'ABNORMAL'],
      ] as const) {
        await vote(image, 'f', value);
        expect(await stateOf(image)).toMatchObject({ reviewState: expected, reviewStateSource: 'VOTES', votesCount: 1 });
      }
      // Abnormal -> Normal and Not sure -> Normal on the other image.
      await vote(other, 'f', Vote.NORMAL);
      expect(await stateOf(other)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'VOTES' });
      await vote(other, 'f', Vote.UNCERTAIN);
      await vote(other, 'f', Vote.NORMAL);
      expect(await stateOf(other)).toMatchObject({ reviewState: 'NORMAL', normalVotes: 1 });
      // The completion record is unchanged history.
      expect(await rows('SELECT 1 FROM series_review_completions')).toHaveLength(1);
    });

    it('implicit Normal -> Not sure directly, and completing again keeps every explicit vote', async () => {
      const [one, two] = [await addImage(1), await addImage(2)];
      await completeSeries();
      await vote(one, 'f', Vote.UNCERTAIN);
      expect(await stateOf(one)).toMatchObject({ reviewState: 'UNCERTAIN', votesCount: 1 });
      await completeSeries();
      expect(await stateOf(one)).toMatchObject({ reviewState: 'UNCERTAIN' });
      expect(await stateOf(two)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });
      expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(1);
    });

    it('distinguishes the completed image set from a changed one; completing again covers it', async () => {
      const first = await addImage(1);
      const firstResult = await completeSeries();
      const added = await addImage(2); // imported after the completion

      expect(await stateOf(first)).toMatchObject({ reviewState: 'NORMAL' });
      // Not reviewed by f: never implicitly NORMAL.
      expect(await stateOf(added)).toMatchObject({ reviewState: 'NOT_REVIEWED', reviewStateSource: 'NONE' });
      const { getPatientSeries } = require('./hierarchy.service');
      const series = await getPatientSeries(PATIENT, SERIES);
      expect(series.review.imageSetRevision).not.toBe(firstResult.imageSetRevision);
      expect(series.review.completions).toEqual([
        expect.objectContaining({
          reviewerId: 'sub-f',
          imageSetRevision: firstResult.imageSetRevision,
          imageCount: 1,
          current: false,
          uncoveredImageCount: 1,
        }),
      ]);
      // A stale presented set is refused.
      await expect(
        review.completeSeriesReview(PATIENT, SERIES, reviewer('f'), [first])
      ).rejects.toMatchObject({ code: 'SERIES_CHANGED', status: 409 });

      const second = await completeSeries();
      expect(second.imageSetRevision).toBe(
        (await getPatientSeries(PATIENT, SERIES)).review.imageSetRevision
      );
      expect(await stateOf(added)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });
      // Append-only history: both completions are kept, the latest counts.
      expect(await rows('SELECT 1 FROM series_review_completions')).toHaveLength(2);
      expect((await getPatientSeries(PATIENT, SERIES)).review.completions).toEqual([
        expect.objectContaining({ current: true, uncoveredImageCount: 0, imageCount: 2 }),
      ]);
    });

    it('rejects an unknown series and a series of another patient alike', async () => {
      for (const series of ['99999999-9999-4999-8999-999999999999', FOREIGN_SERIES]) {
        await expect(
          review.completeSeriesReview(PATIENT, series, reviewer('f'), [])
        ).rejects.toMatchObject({ code: 'SERIES_NOT_FOUND', status: 404 });
      }
    });

    it('legacy per-image completions keep their meaning (lowest precedence)', async () => {
      const image = await addImage(1);
      await sequelize.query(
        `INSERT INTO patient_image_review_completions (id, "patientImageId", "runId", "scopeSeriesId",
           "completedById", "completedByName", "createdAt")
         VALUES (gen_random_uuid(), $1, gen_random_uuid(), $2, 'sub-old', 'Old', now())`,
        { bind: [image, SERIES] }
      );
      await sequelize.transaction((transaction) =>
        review.recomputeReviewCaches([image], transaction)
      );
      expect(await stateOf(image)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });
      // Any vote takes precedence over a legacy completion (as before).
      await vote(image, 'b', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', reviewStateSource: 'VOTES' });
    });
  });

  describe('migration 202610050000-series-review-completions', () => {
    it('reverts only while no reviewer opinion would be lost; re-applies cleanly', async () => {
      await addImage(1);
      await completeSeries();
      // The later migration (vote revisions) is reverted first.
      expect((await migrator.migrateDown(sequelize)).map(({ name }) => name)).toEqual([
        '202611300000-review-vote-revision',
      ]);
      await expect(migrator.migrateDown(sequelize)).rejects.toThrow(/revert/i);
      expect(await rows('SELECT 1 FROM series_review_completions')).toHaveLength(1);

      await sequelize.query('DELETE FROM series_review_completions');
      const reverted = await migrator.migrateDown(sequelize);
      expect(reverted.map(({ name }) => name)).toEqual(['202610050000-series-review-completions']);
      expect(
        await rows(`SELECT to_regclass('series_review_completions') IS NULL AS dropped`)
      ).toEqual([{ dropped: true }]);

      expect((await migrator.migrateUp(sequelize, undefined, { to: '202611300000-review-vote-revision' })).map(({ name }) => name)).toEqual([
        '202610050000-series-review-completions',
        '202611300000-review-vote-revision',
      ]);
      await completeSeries();
      expect(await rows('SELECT 1 FROM series_review_completions')).toHaveLength(1);
    });
  });

  describe('migration 202611300000-review-vote-revision', () => {
    const REVISION = '202611300000-review-vote-revision';
    /** Votes and history exactly as stored (the revision column aside). */
    const stored = async () => ({
      votes: await rows(
        `SELECT id, "patientImageId", "reviewerId", "reviewerName", vote::text AS vote, comment,
                "createdAt", "updatedAt"
         FROM patient_image_review_votes ORDER BY id`
      ),
      events: await rows('SELECT * FROM patient_image_review_vote_events ORDER BY id'),
      images: await rows('SELECT * FROM patients_images ORDER BY id'),
    });

    it('gives existing votes revision 1 and changes nothing else; reverts without losing a vote; re-applies', async () => {
      // Votes written before the migration (schema without the column).
      expect((await migrator.migrateDown(sequelize)).map(({ name }) => name)).toEqual([REVISION]);
      expect(
        await rows(`SELECT column_name FROM information_schema.columns
                    WHERE table_name = 'patient_image_review_votes' AND column_name = 'revision'`)
      ).toEqual([]);
      const image = await addImage(1);
      await sequelize.query(
        `INSERT INTO patient_image_review_votes (id, "patientImageId", "reviewerId", "reviewerName", vote, comment, "createdAt", "updatedAt")
         VALUES ('55555555-5555-4555-8555-000000000001', $1, 'sub-a', 'A', 'abnormal', 'old note', now() - interval '1 day', now() - interval '1 day'),
                ('55555555-5555-4555-8555-000000000002', $1, 'sub-b', 'B', 'normal', null, now(), now())`,
        { bind: [image] }
      );
      await sequelize.query(
        `INSERT INTO patient_image_review_vote_events (id, "patientImageId", "reviewerId", "reviewerName", action, "previousVote", "newVote", "previousComment", "newComment", "createdAt")
         VALUES ('66666666-6666-4666-8666-000000000001', $1, 'sub-a', 'A', 'cast', null, 'abnormal', null, 'old note', now())`,
        { bind: [image] }
      );
      const before = await stored();

      expect((await migrator.migrateUp(sequelize, undefined, { to: REVISION })).map(({ name }) => name)).toEqual([REVISION]);
      expect(await stored()).toEqual(before);
      expect(
        await rows('SELECT "reviewerId", revision FROM patient_image_review_votes ORDER BY "reviewerId"')
      ).toEqual([
        { reviewerId: 'sub-a', revision: 1 },
        { reviewerId: 'sub-b', revision: 1 },
      ]);
      // Revisions are positive.
      await expect(
        sequelize.query(`UPDATE patient_image_review_votes SET revision = 0 WHERE "reviewerId" = 'sub-a'`)
      ).rejects.toMatchObject({ parent: { code: '23514' } });
      // A backfilled vote is changed with the version clients read.
      await review.castVote(image, reviewer('a'), {
        vote: Vote.NORMAL,
        comment: 'old note',
        expected: { voteId: '55555555-5555-4555-8555-000000000001', revision: 1 },
      });
      expect(await rows(`SELECT revision FROM patient_image_review_votes WHERE "reviewerId" = 'sub-a'`)).toEqual([
        { revision: 2 },
      ]);

      // Reverting drops only the counter: votes, comments and history stay.
      const changed = await stored();
      expect((await migrator.migrateDown(sequelize)).map(({ name }) => name)).toEqual([REVISION]);
      expect(await stored()).toEqual(changed);
      expect((await migrator.migrateUp(sequelize, undefined, { to: REVISION })).map(({ name }) => name)).toEqual([REVISION]);
      expect(await rows('SELECT DISTINCT revision FROM patient_image_review_votes')).toEqual([{ revision: 1 }]);
    });
  });

  // --- Multiple reviewers -----------------------------------------------------------

  describe('multiple reviewers', () => {
    it('explicit NORMAL of one doctor against ABNORMAL of another: both kept, CONFLICTED', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.ABNORMAL, 'lesion?');
      await vote(image, 'b', Vote.NORMAL);
      expect(await rows(`SELECT "reviewerId", vote::text AS vote, comment FROM patient_image_review_votes ORDER BY "reviewerId"`)).toEqual([
        { reviewerId: 'sub-a', vote: 'abnormal', comment: 'lesion?' },
        { reviewerId: 'sub-b', vote: 'normal', comment: null },
      ]);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED', isAbnormal: false, normalVotes: 1, abnormalVotes: 1 });
    });

    it('NOT SURE of one doctor and ABNORMAL / NORMAL of others stay separate opinions', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.UNCERTAIN);
      await vote(image, 'b', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED', uncertainVotes: 1, abnormalVotes: 1 });
      await vote(image, 'b', Vote.NORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED', uncertainVotes: 1, normalVotes: 1 });
    });

    it("one doctor's completed implicit NORMAL against another's explicit ABNORMAL: CONFLICTED", async () => {
      const image = await addImage(1);
      const quiet = await addImage(2);
      await completeSeries(SERIES, 'a');
      await vote(image, 'b', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED', reviewStateSource: 'VOTES', isAbnormal: false });
      // B completes too: B's explicit vote stays; the other image is NORMAL for both.
      await completeSeries(SERIES, 'b');
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED' });
      expect(await stateOf(quiet)).toMatchObject({ reviewState: 'NORMAL', reviewStateSource: 'FINISH_REVIEW' });
      // A agrees later with an explicit vote: unanimous ABNORMAL.
      await vote(image, 'a', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', isAbnormal: true, abnormalVotes: 2 });
      const { getPatientSeries } = require('./hierarchy.service');
      const series = await getPatientSeries(PATIENT, SERIES);
      expect(series.images.find(({ id }: { id: string }) => id === quiet).implicitNormals.map(
        ({ reviewerId }: { reviewerId: string }) => reviewerId
      )).toEqual(['sub-a', 'sub-b']);
      expect(series.images.find(({ id }: { id: string }) => id === image).implicitNormals).toEqual([]);
    });
  });

  // --- Bulk votes ------------------------------------------------------------------------

  describe('bulk votes', () => {
    const bulk = (ids: string[], value: Vote, who = 'a', series = SERIES, patient = PATIENT) =>
      castBulkVote(patient, series, reviewer(who), ids, value);

    it.each([
      [Vote.NORMAL, 'NORMAL'],
      [Vote.ABNORMAL, 'ABNORMAL'],
      [Vote.UNCERTAIN, 'UNCERTAIN'],
    ])('sets %s on every selected image with history, only for the reviewer', async (value, expected) => {
      const ids = [await addImage(1), await addImage(2), await addImage(3)];
      const result = await bulk(ids.slice(0, 2), value);
      expect(result).toEqual({ requested: 2, created: 2, changed: 0, unchanged: 0 });
      for (const id of ids.slice(0, 2)) {
        expect(await stateOf(id)).toMatchObject({ reviewState: expected, reviewStateSource: 'VOTES', votesCount: 1 });
      }
      expect(await stateOf(ids[2])).toMatchObject({ reviewState: 'NOT_REVIEWED' });
      expect(await rows(`SELECT action, "newVote" FROM patient_image_review_vote_events`)).toEqual([
        { action: 'cast', newVote: value },
        { action: 'cast', newVote: value },
      ]);
    });

    it('is idempotent and changes existing own votes, keeping their comments', async () => {
      const [one, two] = [await addImage(1), await addImage(2)];
      await vote(one, 'a', Vote.ABNORMAL, 'nodule');
      expect(await bulk([one, two], Vote.NORMAL)).toEqual({ requested: 2, created: 1, changed: 1, unchanged: 0 });
      expect(await bulk([one, two, one], Vote.NORMAL)).toEqual({ requested: 2, created: 0, changed: 0, unchanged: 2 });
      expect(await rows(`SELECT vote::text AS vote, comment FROM patient_image_review_votes ORDER BY "patientImageId"`)).toEqual([
        { vote: 'normal', comment: 'nodule' },
        { vote: 'normal', comment: null },
      ]);
      expect(
        await rows(`SELECT action, "previousVote", "newVote", "previousComment", "newComment" FROM patient_image_review_vote_events WHERE "patientImageId" = $1 ORDER BY "createdAt", action`, [one])
      ).toEqual([
        { action: 'cast', previousVote: null, newVote: 'abnormal', previousComment: null, newComment: 'nodule' },
        { action: 'changed', previousVote: 'abnormal', newVote: 'normal', previousComment: 'nodule', newComment: 'nodule' },
      ]);
    });

    it("never touches another reviewer's votes", async () => {
      const [one, two] = [await addImage(1), await addImage(2)];
      await vote(one, 'b', Vote.ABNORMAL, 'theirs');
      await bulk([one, two], Vote.NORMAL, 'a');
      expect(await rows(`SELECT "reviewerId", vote::text AS vote, comment FROM patient_image_review_votes WHERE "patientImageId" = $1 ORDER BY "reviewerId"`, [one])).toEqual([
        { reviewerId: 'sub-a', vote: 'normal', comment: null },
        { reviewerId: 'sub-b', vote: 'abnormal', comment: 'theirs' },
      ]);
      expect(await stateOf(one)).toMatchObject({ reviewState: 'CONFLICTED' });
    });

    it('is atomic: one image of another series, another patient, broken or unknown refuses all', async () => {
      const mine = [await addImage(1), await addImage(2)];
      const otherSeries = await addImage(3, { series: OTHER_SERIES });
      const foreign = await addImage(4, { series: FOREIGN_SERIES });
      const broken = await addImage(5, { broken: true });
      for (const [ids, code, status] of [
        [[...mine, otherSeries], 'IMAGES_NOT_IN_SERIES', 400],
        [[...mine, foreign], 'IMAGES_NOT_IN_SERIES', 400],
        [[...mine, '99999999-9999-4999-8999-999999999999'], 'IMAGES_NOT_IN_SERIES', 400],
        [[...mine, broken], 'IMAGES_NOT_REVIEWABLE', 400],
        [[...mine, 'not-a-uuid'], 'INVALID_IMAGE_IDS', 400],
        [[], 'INVALID_IMAGE_IDS', 400],
      ] as const) {
        await expect(bulk([...ids], Vote.ABNORMAL)).rejects.toMatchObject({ code, status });
      }
      // A series of another patient through this patient: not found.
      await expect(bulk([foreign], Vote.ABNORMAL, 'a', FOREIGN_SERIES)).rejects.toMatchObject({
        code: 'SERIES_NOT_FOUND',
        status: 404,
      });
      expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(0);
      expect(await rows('SELECT 1 FROM patient_image_review_vote_events')).toHaveLength(0);
      for (const id of mine) expect(await stateOf(id)).toMatchObject({ reviewState: 'NOT_REVIEWED' });
    });

    it('rolls back everything when the transaction fails midway', async () => {
      const ids = [await addImage(1), await addImage(2)];
      const { PatientImageReviewVoteEvent } = require('../db/models/PatientImageReviewVoteEvent.model');
      const spy = jest.spyOn(PatientImageReviewVoteEvent, 'bulkCreate').mockRejectedValueOnce(new Error('boom'));
      await expect(bulk(ids, Vote.ABNORMAL)).rejects.toThrow('boom');
      spy.mockRestore();
      expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(0);
      for (const id of ids) expect(await stateOf(id)).toMatchObject({ reviewState: 'NOT_REVIEWED' });
    });

    it('handles a large Series in one request', async () => {
      const ids: string[] = [];
      ids.push(...(await addImages(1, 400)));
      expect(await bulk(ids, Vote.ABNORMAL)).toMatchObject({ requested: 400, created: 400 });
      expect(await rows(`SELECT count(*)::int AS n FROM patients_images WHERE "reviewState" = 'ABNORMAL'`)).toEqual([{ n: 400 }]);
    });
  });

  // --- Freeze ------------------------------------------------------------------------

  describe('review freeze', () => {
    it('refuses every review mutation while frozen, without changes', async () => {
      const image = await addImage(1);
      await vote(image, 'a', Vote.NORMAL);
      const before = await stateOf(image);

      expect(await review.freezeReview(ADMIN, 'dataset export')).toMatchObject({
        frozen: true,
        reason: 'dataset export',
        frozenByName: 'Admin',
      });
      const frozen = { code: 'REVIEW_FROZEN', status: 409 };
      await expect(vote(image, 'a', Vote.ABNORMAL)).rejects.toMatchObject(frozen);
      await expect(vote(image, 'b', Vote.ABNORMAL)).rejects.toMatchObject(frozen);
      await expect(
        review.setResolution(image, ADMIN, { label: ReviewResolutionLabel.ABNORMAL })
      ).rejects.toMatchObject(frozen);
      await expect(review.removeResolution(image, ADMIN)).rejects.toMatchObject(frozen);
      await expect(completeSeries()).rejects.toMatchObject(frozen);
      await expect(review.freezeReview(ADMIN, 'again')).rejects.toMatchObject({
        code: 'REVIEW_ALREADY_FROZEN',
      });

      expect(await stateOf(image)).toEqual(before);
      expect(await rows('SELECT 1 FROM patient_image_review_vote_events')).toHaveLength(1);

      expect(await review.unfreezeReview(ADMIN)).toMatchObject({ frozen: false });
      await vote(image, 'b', Vote.ABNORMAL);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'CONFLICTED' });
      await expect(review.unfreezeReview(ADMIN)).rejects.toMatchObject({ code: 'REVIEW_NOT_FROZEN' });
      // The freeze is kept as history.
      expect(
        await rows(`SELECT "unfrozenById", "unfrozenAt" IS NOT NULL AS unfrozen FROM review_freezes`)
      ).toEqual([{ unfrozenById: 'sub-admin', unfrozen: true }]);
    });

    it('race: a freeze waits for a mutation in flight, and later mutations are refused', async () => {
      const image = await addImage(1);
      const release = gate();
      const locked = gate();
      // A review mutation in flight (holds the shared lock until it commits).
      const inFlight = sequelize.transaction(async (transaction) => {
        await review.acquireReviewMutationLock(transaction);
        await sequelize.query(
          `INSERT INTO patient_image_review_votes (id, "patientImageId", "reviewerId", "reviewerName", vote, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1, 'sub-x', 'X', 'abnormal', now(), now())`,
          { bind: [image], transaction }
        );
        await review.recomputeReviewCaches([image], transaction);
        locked.open();
        await release.opened;
      });
      await locked.opened;

      const freezing = review.freezeReview(ADMIN, 'export');
      expect(await settlesWithin(freezing, 500)).toBe(false); // blocked by the mutation

      release.open();
      await inFlight;
      await expect(freezing).resolves.toMatchObject({ frozen: true });
      // The mutation committed before the freeze: it is in the frozen data.
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', votesCount: 1 });
      await expect(vote(image, 'y', Vote.NORMAL)).rejects.toMatchObject({ code: 'REVIEW_FROZEN' });
      expect(await stateOf(image)).toMatchObject({ votesCount: 1 });
    });

    it('race: a mutation during a freeze in flight is refused at once (REVIEW_LOCKED), never queued', async () => {
      const image = await addImage(1);
      const release = gate();
      const locked = gate();
      // A freeze in flight (exclusive lock taken, row not committed yet).
      const freezing = sequelize.transaction(async (transaction) => {
        await sequelize.query('SELECT pg_advisory_xact_lock($1)', {
          bind: [review.REVIEW_FREEZE_LOCK_KEY],
          transaction,
        });
        await sequelize.query(
          `INSERT INTO review_freezes (id, reason, "frozenById", "frozenByName", "frozenAt")
           VALUES (gen_random_uuid(), 'export', 'sub-admin', 'Admin', now())`,
          { transaction }
        );
        locked.open();
        await release.opened;
      });
      await locked.opened;

      const voting = vote(image, 'a', Vote.ABNORMAL);
      expect(await settlesWithin(voting, 2000)).toBe(true); // does not wait
      await expect(voting).rejects.toMatchObject({ code: 'REVIEW_LOCKED', status: 409 });

      release.open();
      await freezing;
      await expect(vote(image, 'a', Vote.ABNORMAL)).rejects.toMatchObject({ code: 'REVIEW_FROZEN' });
      expect(await stateOf(image)).toMatchObject({ reviewState: 'NOT_REVIEWED', votesCount: 0 });
      expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(0);
    });
  });

  // --- HTTP API ------------------------------------------------------------------------

  describe('HTTP API', () => {
    let server: Server;
    let baseUrl: string;

    /** Keycloak stand-in: user from `x-test-user`, roles from `x-test-roles`. */
    const fakeKeycloak = {
      protect:
        (...roles: string[]) =>
        (req: express.Request, res: express.Response, next: express.NextFunction) => {
          const user = req.header('x-test-user');
          if (!user) return void res.status(401).end();
          const granted = (req.header('x-test-roles') ?? '').split(',');
          if (roles.length && !roles.some((role) => granted.includes(role))) {
            return void res.status(403).end();
          }
          (req as unknown as { kauth: unknown }).kauth = {
            // Token roles as Keycloak puts them: realm roles, and client
            // roles (`client:role` in the header) under resource_access.
            grant: {
              access_token: {
                content: {
                  sub: `sub-${user}`,
                  name: `User ${user}`,
                  realm_access: { roles: granted.filter((role) => !role.includes(':')) },
                  resource_access: Object.fromEntries(
                    granted
                      .filter((role) => role.includes(':'))
                      .map((role) => [role.split(':')[0], { roles: [role.split(':')[1]] }])
                  ),
                },
              },
            },
          };
          next();
        },
    };

    beforeAll(async () => {
      const { setupAPIRoutes } = require('../api/v1/api') as typeof ApiModule;
      const app = express();
      app.use(express.json({ limit: JSON_BODY_LIMIT }));
      setupAPIRoutes(app, fakeKeycloak as never);
      server = app.listen(0);
      await new Promise((resolve) => server.once('listening', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    /**
     * The precondition a client that has just read the Series sends with a
     * vote write: its own vote on each image (single and bulk), or, for a
     * PATCH, the vote of the URL at its current revision.
     */
    const seenFor = async (method: string, url: string, body: Record<string, unknown>, reviewerId: string) => {
      const bulkUrl = /\/review\/votes$/.test(url);
      if (bulkUrl) {
        return seenOwnVotes(Array.isArray(body.imageIds) ? (body.imageIds as string[]) : [], reviewerId);
      }
      const [, imageId, voteId] = url.match(/\/patients\/images\/([^/]+)\/review-votes(?:\/([^/]+))?$/) ?? [];
      if (method === 'PATCH') {
        const [row] = UUID_PATTERN.test(voteId ?? '')
          ? await rows('SELECT revision FROM patient_image_review_votes WHERE id = $1', [voteId])
          : [];
        // A malformed id in the URL: any well-formed vote id (404 anyway).
        return {
          voteId: UUID_PATTERN.test(voteId ?? '') ? voteId : '00000000-0000-4000-8000-000000000000',
          revision: (row?.revision as number | undefined) ?? 1,
        };
      }
      return seenOwnVote(imageId ?? '', reviewerId);
    };
    const isVoteWrite = (method: string, url: string) =>
      (method === 'POST' || method === 'PATCH') &&
      /\/review-votes(\/[^/]+)?$|\/review\/votes$/.test(url);

    const call = async (
      method: string,
      url: string,
      {
        user = 'a',
        roles = 'doctor',
        body,
        seen = true,
      }: { user?: string; roles?: string; body?: unknown; seen?: boolean } = {}
    ) => {
      const payload =
        seen &&
        isVoteWrite(method, url) &&
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        !('expected' in body)
          ? { ...body, expected: await seenFor(method, url, body as Record<string, unknown>, `sub-${user}`) }
          : body;
      return fetch(`${baseUrl}${url}`, {
        method,
        headers: {
          'x-test-user': user,
          'x-test-roles': roles,
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    };

    it('POST twice is create-or-change (204, never 500)', async () => {
      const image = await addImage(1);
      const first = await call('POST', `/patients/images/${image}/review-votes`, {
        body: { vote: 'normal', comment: null },
      });
      const second = await call('POST', `/patients/images/${image}/review-votes`, {
        body: { vote: 'abnormal', comment: null },
      });
      expect([first.status, second.status]).toEqual([204, 204]);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', votesCount: 1 });
    });

    it('optimistic concurrency over HTTP: the Series exposes revisions; stale 409 VOTE_CONFLICT, missing 428, malformed 400', async () => {
      const image = await addImage(1);
      const other = await addImage(2);
      await vote(image, 'b', Vote.ABNORMAL, "b's private note");
      const created = await call('POST', `/patients/images/${image}/review-votes`, {
        body: { vote: 'normal', comment: 'mine', expected: { voteId: null, revision: null } },
      });
      expect(created.status).toBe(204);
      const series = await (await call('GET', `/patients/${PATIENT}/series/${SERIES}`)).json();
      const mine = series.images
        .find(({ id: imageId }: { id: string }) => imageId === image)
        .votes.find(({ reviewerId }: { reviewerId: string }) => reviewerId === 'sub-a');
      expect(mine).toMatchObject({ vote: 'normal', comment: 'mine', revision: 1 });
      const seen = { voteId: mine.id, revision: 1 };

      // Another session of mine changes it.
      expect(
        (await call('PATCH', `/patients/images/${image}/review-votes/${mine.id}`, {
          body: { vote: 'abnormal', comment: 'mine', expected: seen },
        })).status
      ).toBe(204);
      const before = await rows(
        'SELECT vote::text AS vote, comment, revision, "reviewerId" FROM patient_image_review_votes ORDER BY "reviewerId"'
      );
      const eventsBefore = await rows('SELECT id FROM patient_image_review_vote_events');
      const stateBefore = await stateOf(image);

      const stale = [
        await call('POST', `/patients/images/${image}/review-votes`, {
          body: { vote: 'uncertain', comment: 'stale', expected: seen },
        }),
        await call('PATCH', `/patients/images/${image}/review-votes/${mine.id}`, {
          body: { vote: 'uncertain', comment: 'stale', expected: seen },
        }),
        await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/votes`, {
          body: {
            imageIds: [image, other],
            vote: 'uncertain',
            expected: [
              { imageId: image, ...seen },
              { imageId: other, voteId: null, revision: null },
            ],
          },
        }),
      ];
      for (const response of stale) {
        expect(response.status).toBe(409);
        const body = await response.json();
        expect(body).toEqual({ message: expect.stringContaining('changed since you saw it'), code: 'VOTE_CONFLICT' });
        // Nothing of another reviewer, nor of the stored vote, is disclosed.
        expect(JSON.stringify(body)).not.toMatch(/private note|sub-b|abnormal/);
      }

      const missing = [
        await call('POST', `/patients/images/${image}/review-votes`, { seen: false, body: { vote: 'uncertain', comment: null } }),
        await call('PATCH', `/patients/images/${image}/review-votes/${mine.id}`, { seen: false, body: { vote: 'uncertain', comment: null } }),
        await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/votes`, {
          seen: false,
          body: { imageIds: [image], vote: 'uncertain' },
        }),
      ];
      for (const response of missing) {
        expect(response.status).toBe(428);
        expect(await response.json()).toMatchObject({ code: 'VOTE_PRECONDITION_REQUIRED' });
      }

      const malformed = [
        { voteId: mine.id, revision: null },
        { voteId: null, revision: 2 },
        { voteId: mine.id, revision: 0 },
        { voteId: mine.id, revision: '2' },
        { voteId: 'not-a-uuid', revision: 2 },
        { voteId: mine.id, revision: 2, extra: true },
        null,
      ];
      for (const expected of malformed) {
        const response = await call('POST', `/patients/images/${image}/review-votes`, {
          body: { vote: 'uncertain', comment: null, expected },
        });
        expect([expected, response.status]).toEqual([expected, expected === null ? 428 : 400]);
      }

      expect(
        await rows('SELECT vote::text AS vote, comment, revision, "reviewerId" FROM patient_image_review_votes ORDER BY "reviewerId"')
      ).toEqual(before);
      expect(await rows('SELECT id FROM patient_image_review_vote_events')).toEqual(eventsBefore);
      expect(await stateOf(image)).toEqual(stateBefore);
      expect(before).toEqual([
        { vote: 'abnormal', comment: 'mine', revision: 2, reviewerId: 'sub-a' },
        { vote: 'abnormal', comment: "b's private note", revision: 1, reviewerId: 'sub-b' },
      ]);
    });

    it("PATCH of another reviewer's vote is 404 and changes nothing", async () => {
      const image = await addImage(1);
      const theirs = await vote(image, 'a', Vote.NORMAL);

      const response = await call('PATCH', `/patients/images/${image}/review-votes/${theirs.id}`, {
        user: 'b',
        body: { vote: 'abnormal', comment: 'overwrite' },
      });
      expect(response.status).toBe(404);
      expect(await rows('SELECT vote::text AS vote, comment, "reviewerId" FROM patient_image_review_votes')).toEqual([
        { vote: 'normal', comment: null, reviewerId: 'sub-a' },
      ]);
      expect(
        (await call('PATCH', `/patients/images/${image}/review-votes/not-a-uuid`, {
          body: { vote: 'abnormal', comment: null },
        })).status
      ).toBe(404);
      expect(
        (await call('PATCH', `/patients/images/${image}/review-votes/${theirs.id}`, {
          user: 'a',
          body: { vote: 'abnormal', comment: null },
        })).status
      ).toBe(204);
    });

    it('resolution routes require the admin role; the series exposes the review state', async () => {
      const image = await addImage(1);
      const path = `/patients/images/${image}/review/resolution`;
      expect((await call('PUT', path, { body: { label: 'ABNORMAL' } })).status).toBe(403);
      expect(
        (await call('PUT', path, { roles: 'dashboard:admin', body: { label: 'MAYBE' } })).status
      ).toBe(400);
      expect(
        (await call('PUT', path, { roles: 'dashboard:admin', body: { label: 'ABNORMAL', comment: 'ok' } })).status
      ).toBe(204);

      const series = await (await call('GET', `/patients/${PATIENT}/series/${SERIES}`)).json();
      expect(series.images).toEqual([
        expect.objectContaining({
          id: image,
          reviewState: 'ABNORMAL',
          reviewStateSource: 'RESOLUTION',
          status: 'admin_resolved',
        }),
      ]);

      expect((await call('DELETE', path, { roles: 'dashboard:admin' })).status).toBe(204);
      expect((await call('DELETE', path, { roles: 'dashboard:admin' })).status).toBe(404);
    });

    describe('destructive operations under the review freeze', () => {
      const uploadRoot = () => process.env.UPLOAD_ROOT as string;
      const seriesFile = (patient = PATIENT, series = SERIES) =>
        path.join(uploadRoot(), patient, series, 'IM1.dcm');
      /** Everything a deletion could remove (rows and the stored files). */
      const snapshot = async () => ({
        patients: await rows('SELECT id, "deletedAt" FROM patients ORDER BY id'),
        studies: await rows('SELECT id FROM studies ORDER BY id'),
        series: await rows('SELECT id FROM series ORDER BY id'),
        images: await rows('SELECT id, "reviewState", "reviewStateSource" FROM patients_images ORDER BY id'),
        votes: await rows('SELECT id FROM patient_image_review_votes ORDER BY id'),
        voteEvents: await rows('SELECT id FROM patient_image_review_vote_events ORDER BY id'),
        resolutions: await rows('SELECT id, "supersededAt" FROM patient_image_review_resolutions ORDER BY id'),
        completions: await rows('SELECT id FROM patient_image_review_completions ORDER BY id'),
        seriesCompletions: await rows('SELECT id FROM series_review_completions ORDER BY id'),
        file: existsSync(seriesFile()),
        otherPatientFile: existsSync(seriesFile(OTHER_PATIENT, FOREIGN_SERIES)),
      });
      /** The other patient's data (never touched by deleting PATIENT). */
      const otherPatient = {
        patients: [{ id: OTHER_PATIENT, deletedAt: null }],
        studies: [{ id: OTHER_STUDY }],
        series: [{ id: FOREIGN_SERIES }],
        images: [{ id: id(20), reviewState: 'NOT_REVIEWED', reviewStateSource: 'NONE' }],
      };

      /** Reviewed data of PATIENT: a vote (+ history), a resolution, a completion, a file. */
      const reviewedSeries = async () => {
        const voted = await addImage(1);
        await addImage(2);
        await vote(voted, 'a', Vote.ABNORMAL);
        await review.setResolution(voted, ADMIN, { label: ReviewResolutionLabel.ABNORMAL });
        await completeSeries();
        await addImage(20, { series: FOREIGN_SERIES });
        for (const [patient, series] of [[PATIENT, SERIES], [OTHER_PATIENT, FOREIGN_SERIES]]) {
          await mkdir(path.dirname(seriesFile(patient, series)), { recursive: true });
          await writeFile(seriesFile(patient, series), 'synthetic');
        }
      };

      const expectFrozen = async (response: Response) => {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'REVIEW_FROZEN' });
      };
      const deletePatient = (patient = PATIENT, roles = 'dashboard:admin') =>
        call('POST', `/patients/${patient}/trash?type=delete`, { roles });

      it('returns the narrow retryable conflict for unrelated permanent deletion during completion', async () => {
        await reviewedSeries();
        const before = await snapshot();
        const queryHost = sequelize as unknown as { query: (...args: unknown[]) => Promise<unknown> };
        const original = queryHost.query;
        const release = gate();
        const locked = gate();
        let paused = false;
        queryHost.query = async (...args) => {
          const result = await original.apply(sequelize, args);
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (!paused && /FROM series WHERE id.*FOR SHARE/i.test(sql)) {
            paused = true;
            locked.open();
            await release.opened;
          }
          return result;
        };
        const completion = review.completeSeriesReview(PATIENT, SERIES, reviewer('delete-conflict'), [id(1), id(2)]);
        completion.catch(() => undefined);
        try {
          await locked.opened;
          const refused = await deletePatient(OTHER_PATIENT);
          expect(refused.status).toBe(409);
          expect(await refused.json()).toMatchObject({
            code: 'DICOM_PERSISTENCE_BUSY',
            message: 'DICOM storage is temporarily busy. Please try again.',
          });
          expect(await snapshot()).toEqual(before);
        } finally {
          release.open();
          queryHost.query = original;
        }
        expect((await completion).imageCount).toBe(2);
        expect((await deletePatient(OTHER_PATIENT)).status).toBe(200);
        expect(await snapshot()).toMatchObject({
          otherPatientFile: false,
          patients: [expect.objectContaining({ id: PATIENT })],
        });
      });

      it('does not remap unrelated SQLSTATE 55P03 deletion errors', async () => {
        await reviewedSeries();
        const before = await snapshot();
        const { Patient } = require('../db/models/Patient.model');
        const destroy = jest.spyOn(Patient.prototype, 'destroy').mockRejectedValueOnce({
          parent: { code: '55P03', constraint: 'unrelated_guard' },
        });
        try {
          const refused = await deletePatient(OTHER_PATIENT);
          expect(refused.status).toBe(500);
          expect(await refused.json()).not.toMatchObject({ code: 'DICOM_PERSISTENCE_BUSY' });
          expect(await snapshot()).toEqual(before);
        } finally {
          destroy.mockRestore();
        }
      });

      it('permanent patient deletion is refused while frozen (nothing lost) and succeeds after unfreeze', async () => {
        await reviewedSeries();
        const before = await snapshot();
        expect(before).toMatchObject({ file: true, otherPatientFile: true });
        // Authorization is unchanged: admin only.
        expect((await deletePatient(PATIENT, '')).status).toBe(403);
        await review.freezeReview(ADMIN, 'export');

        await expectFrozen(await deletePatient());
        expect(await snapshot()).toEqual(before);

        await review.unfreezeReview(ADMIN);
        expect((await deletePatient()).status).toBe(200);
        // Patient -> Studies -> Series -> images -> review records, and the
        // patient's files (after the commit); the other patient is intact.
        expect(await snapshot()).toEqual({
          ...otherPatient,
          votes: [],
          voteEvents: [],
          resolutions: [],
          completions: [],
          seriesCompletions: [],
          file: false,
          otherPatientFile: true,
        });
      });

      it('a rolled-back patient deletion removes no file', async () => {
        await reviewedSeries();
        const before = await snapshot();
        const { Patient } = require('../db/models/Patient.model');
        const patient = await Patient.findByPk(PATIENT);

        await expect(
          review.withReviewFreezeGuard(async (transaction: import('sequelize').Transaction) => {
            await patient.destroy({ force: true, transaction });
            throw new Error('fails after the delete');
          })
        ).rejects.toThrow('fails after the delete');

        // Rolled back: rows and the file are all still there.
        expect(await snapshot()).toEqual(before);
      });

      it('moving a patient into or out of the trash is refused while frozen', async () => {
        await reviewedSeries();
        const trashed = async () =>
          (await rows('SELECT "deletedAt" IS NOT NULL AS trashed FROM patients WHERE id = $1', [PATIENT]))[0].trashed;
        await review.freezeReview(ADMIN, 'export');
        await expectFrozen(await call('DELETE', `/patients/${PATIENT}`));
        expect(await trashed()).toBe(false);

        await review.unfreezeReview(ADMIN);
        expect((await call('DELETE', `/patients/${PATIENT}`)).status).toBe(200);
        expect(await trashed()).toBe(true);

        await review.freezeReview(ADMIN, 'export');
        const before = await snapshot();
        await expectFrozen(
          await call('POST', `/patients/${PATIENT}/trash?type=restore`, { roles: 'dashboard:admin' })
        );
        expect(await snapshot()).toEqual(before);

        await review.unfreezeReview(ADMIN);
        expect(
          (await call('POST', `/patients/${PATIENT}/trash?type=restore`, { roles: 'dashboard:admin' })).status
        ).toBe(200);
        expect(await trashed()).toBe(false);
      });

      it('race: a deletion in flight completes before the freeze; after it, deletions are refused', async () => {
        await reviewedSeries();
        const release = gate();
        const locked = gate();
        // Holds the patient's image rows: the deletion (already past the
        // freeze check, holding the shared lock) waits on them.
        const blocker = sequelize.transaction(async (transaction) => {
          await sequelize.query(
            `SELECT id FROM patients_images WHERE "seriesId" = $1 FOR UPDATE`,
            { bind: [SERIES], transaction }
          );
          locked.open();
          await release.opened;
        });
        await locked.opened;

        const deleting = deletePatient();
        expect(await settlesWithin(deleting, 500)).toBe(false);
        const freezing = review.freezeReview(ADMIN, 'export');
        // The freeze waits for the deletion in flight.
        expect(await settlesWithin(freezing, 500)).toBe(false);

        release.open();
        await blocker;
        expect((await deleting).status).toBe(200);
        await expect(freezing).resolves.toMatchObject({ frozen: true });
        expect((await snapshot()).patients).toEqual(otherPatient.patients);

        // After the freeze: refused, the other patient is intact.
        await expectFrozen(await deletePatient(OTHER_PATIENT));
        expect(await snapshot()).toMatchObject({ ...otherPatient, otherPatientFile: true });
      });

      it('race: a deletion during a freeze in flight is refused at once (REVIEW_LOCKED), nothing lost', async () => {
        await reviewedSeries();
        const before = await snapshot();
        const release = gate();
        const locked = gate();
        const freezing = sequelize.transaction(async (transaction) => {
          await sequelize.query('SELECT pg_advisory_xact_lock($1)', {
            bind: [review.REVIEW_FREEZE_LOCK_KEY],
            transaction,
          });
          await sequelize.query(
            `INSERT INTO review_freezes (id, reason, "frozenById", "frozenByName", "frozenAt")
             VALUES (gen_random_uuid(), 'export', 'sub-admin', 'Admin', now())`,
            { transaction }
          );
          locked.open();
          await release.opened;
        });
        await locked.opened;

        const expectLocked = async (response: Response) => {
          expect(response.status).toBe(409);
          expect(await response.json()).toMatchObject({ code: 'REVIEW_LOCKED' });
        };
        await expectLocked(await deletePatient());
        await expectLocked(await call('DELETE', `/patients/${OTHER_PATIENT}`));

        release.open();
        await freezing;
        await expectFrozen(await deletePatient());
        expect(await snapshot()).toEqual(before);
      });
    });

    it('only doctors and administrators can change review opinions (server-side, 403)', async () => {
      const image = await addImage(1);
      const theirs = await vote(image, 'u', Vote.NORMAL);
      const asUser = { user: 'u', roles: 'user' };
      const attempts = [
        call('POST', `/patients/images/${image}/review-votes`, { ...asUser, body: { vote: 'abnormal', comment: null } }),
        call('PATCH', `/patients/images/${image}/review-votes/${theirs.id}`, { ...asUser, body: { vote: 'abnormal', comment: null } }),
        call('POST', `/patients/${PATIENT}/series/${SERIES}/review/votes`, { ...asUser, body: { imageIds: [image], vote: 'abnormal' } }),
        call('POST', `/patients/${PATIENT}/series/${SERIES}/review/complete`, { ...asUser, body: { presentedImageIds: [image] } }),
        // No roles at all.
        call('POST', `/patients/images/${image}/review-votes`, { user: 'v', roles: '', body: { vote: 'abnormal', comment: null } }),
      ];
      for (const response of await Promise.all(attempts)) expect(response.status).toBe(403);
      expect(await rows('SELECT vote::text AS vote FROM patient_image_review_votes')).toEqual([{ vote: 'normal' }]);
      expect(await rows('SELECT 1 FROM series_review_completions')).toHaveLength(0);
      // Viewing stays open to every signed-in user.
      expect((await call('GET', `/patients/${PATIENT}/series/${SERIES}`, asUser)).status).toBe(200);

      // A doctor (realm role) and an administrator (dashboard client role).
      expect(
        (await call('POST', `/patients/images/${image}/review-votes`, { user: 'd', roles: 'doctor', body: { vote: 'abnormal', comment: null } })).status
      ).toBe(204);
      expect(
        (await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/votes`, { user: 'x', roles: 'dashboard:admin', body: { imageIds: [image], vote: 'uncertain' } })).status
      ).toBe(200);
      expect(await stateOf(image)).toMatchObject({ votesCount: 3, reviewState: 'CONFLICTED' });
    });

    describe('bulk votes over HTTP', () => {
      const votesUrl = (patient = PATIENT, series = SERIES) =>
        `/patients/${patient}/series/${series}/review/votes`;

      it('requires authentication; votes as the token user only, never as another', async () => {
        const [one, two] = [await addImage(1), await addImage(2)];
        const anonymous = await fetch(`${baseUrl}${votesUrl()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ imageIds: [one], vote: 'abnormal' }),
        });
        expect(anonymous.status).toBe(401);

        await vote(one, 'b', Vote.NORMAL, 'b says normal');
        const response = await call('POST', votesUrl(), {
          user: 'a',
          // Unknown properties (e.g. a forged reviewer) are refused.
          body: { imageIds: [one, two], vote: 'abnormal', reviewerId: 'sub-b' },
        });
        expect(response.status).toBe(400);

        const ok = await call('POST', votesUrl(), { user: 'a', body: { imageIds: [one, two], vote: 'abnormal' } });
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ requested: 2, created: 2, changed: 0, unchanged: 0 });
        expect(
          await rows(`SELECT "reviewerId", vote::text AS vote, comment FROM patient_image_review_votes WHERE "patientImageId" = $1 ORDER BY "reviewerId"`, [one])
        ).toEqual([
          { reviewerId: 'sub-a', vote: 'abnormal', comment: null },
          { reviewerId: 'sub-b', vote: 'normal', comment: 'b says normal' },
        ]);
      });

      it('validates the body and the patient -> series -> image chain', async () => {
        const mine = await addImage(1);
        const foreign = await addImage(2, { series: FOREIGN_SERIES });
        const post = (url: string, body: unknown) => call('POST', url, { body });
        expect((await post(votesUrl(), { imageIds: [mine], vote: 'maybe' })).status).toBe(400);
        expect((await post(votesUrl(), { imageIds: [], vote: 'normal' })).status).toBe(400);
        expect((await post(votesUrl(), { vote: 'normal' })).status).toBe(400);
        const crossSeries = await post(votesUrl(), { imageIds: [mine, foreign], vote: 'normal' });
        expect(crossSeries.status).toBe(400);
        expect(await crossSeries.json()).toMatchObject({ code: 'IMAGES_NOT_IN_SERIES' });
        // Another patient's series addressed through this patient: 404.
        expect((await post(votesUrl(PATIENT, FOREIGN_SERIES), { imageIds: [foreign], vote: 'normal' })).status).toBe(404);
        expect((await post(votesUrl('not-a-uuid', SERIES), { imageIds: [mine], vote: 'normal' })).status).toBe(404);
        expect(await rows('SELECT 1 FROM patient_image_review_votes')).toHaveLength(0);
      });

      it('bounds the request: duplicates count once, more than 5000 ids are refused as a whole', async () => {
        const [one, two] = [await addImage(1), await addImage(2)];
        const duplicated = await call('POST', votesUrl(), { body: { imageIds: [one, two, one, one], vote: 'normal' } });
        expect(duplicated.status).toBe(200);
        expect(await duplicated.json()).toEqual({ requested: 2, created: 2, changed: 0, unchanged: 0 });

        const tooMany = Array.from({ length: 5001 }, (_, i) => id(100000 + i));
        const refused = await call('POST', votesUrl(), { body: { imageIds: tooMany, vote: 'abnormal' } });
        expect(refused.status).toBe(400);
        // 5000 well-formed ids fit the body limit and reach the domain checks.
        const atLimit = await call('POST', votesUrl(), { body: { imageIds: [one, ...tooMany.slice(0, 4999)], vote: 'abnormal' } });
        expect(atLimit.status).toBe(400);
        expect(await atLimit.json()).toMatchObject({ code: 'IMAGES_NOT_IN_SERIES' });
        expect(await rows(`SELECT vote::text AS vote FROM patient_image_review_votes ORDER BY "patientImageId"`)).toEqual([
          { vote: 'normal' },
          { vote: 'normal' },
        ]);
      });

      it('select all on a 1000-slice series: one request, one transaction', async () => {
        const ids: string[] = [];
        ids.push(...(await addImages(1, 1000)));
        const response = await call('POST', votesUrl(), { body: { imageIds: ids, vote: 'abnormal' } });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ requested: 1000, created: 1000 });
        expect(await rows(`SELECT count(*)::int AS n FROM patient_image_review_votes`)).toEqual([{ n: 1000 }]);
        const complete = await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/complete`, {
          body: { presentedImageIds: ids },
        });
        expect(await complete.json()).toMatchObject({ imageCount: 1000, explicitAbnormal: 1000, implicitNormal: 0 });
      });

      it('is refused with a retryable 409 REVIEW_LOCKED while the labels are being captured', async () => {
        const image = await addImage(1);
        const release = gate();
        const locked = gate();
        const capture = sequelize.transaction(async (transaction) => {
          await sequelize.query('SELECT pg_advisory_xact_lock($1)', {
            bind: [review.REVIEW_FREEZE_LOCK_KEY],
            transaction,
          });
          locked.open();
          await release.opened;
        });
        await locked.opened;
        const refused = await call('POST', votesUrl(), { body: { imageIds: [image], vote: 'abnormal' } });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: 'REVIEW_LOCKED' });
        // Viewing is not blocked.
        expect((await call('GET', `/patients/${PATIENT}/series/${SERIES}`)).status).toBe(200);
        release.open();
        await capture;
        // Released: the retry succeeds.
        expect((await call('POST', votesUrl(), { body: { imageIds: [image], vote: 'abnormal' } })).status).toBe(200);
        expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL' });
      });
    });

    it('returns 409 DICOM_PERSISTENCE_BUSY over HTTP and succeeds on manual completion retry', async () => {
      const image = await addImage(1);
      const before = await stateOf(image);
      const writer = await sequelize.transaction();
      try {
        await sequelize.query('SELECT pg_advisory_xact_lock($1::bigint)', {
          bind: [4_352_001], transaction: writer,
        });
        const refused = await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/complete`, {
          body: { presentedImageIds: [image] },
        });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({
          code: 'DICOM_PERSISTENCE_BUSY',
          message: 'DICOM storage is temporarily busy. Please try again.',
        });
        expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(0);
        expect(await stateOf(image)).toEqual(before);
      } finally {
        await writer.rollback();
      }
      const retry = await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/complete`, {
        body: { presentedImageIds: [image] },
      });
      expect(retry.status).toBe(200);
      expect(await rows('SELECT id FROM series_review_completions')).toHaveLength(1);
    });

    it('complete review, freeze and unfreeze over HTTP (409 REVIEW_FROZEN)', async () => {
      const image = await addImage(1);
      const complete = await call('POST', `/patients/${PATIENT}/series/${SERIES}/review/complete`, {
        body: { presentedImageIds: [image] },
      });
      expect(complete.status).toBe(200);
      expect(await complete.json()).toMatchObject({ imageCount: 1, implicitNormal: 1, skippedBroken: 0 });

      expect((await call('POST', '/review/freeze', { body: { reason: 'export' } })).status).toBe(403);
      const frozen = await call('POST', '/review/freeze', {
        roles: 'dashboard:admin',
        body: { reason: 'export' },
      });
      expect(frozen.status).toBe(200);
      expect(await (await call('GET', '/review/freeze')).json()).toMatchObject({
        frozen: true,
        reason: 'export',
      });

      const refused = await call('POST', `/patients/images/${image}/review-votes`, {
        body: { vote: 'abnormal', comment: null },
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'REVIEW_FROZEN' });
      expect(await stateOf(image)).toMatchObject({ reviewStateSource: 'FINISH_REVIEW' });

      expect((await call('POST', '/review/unfreeze', { roles: 'dashboard:admin' })).status).toBe(200);
      expect(
        (await call('POST', `/patients/images/${image}/review-votes`, {
          body: { vote: 'abnormal', comment: null },
        })).status
      ).toBe(204);
      expect(await stateOf(image)).toMatchObject({ reviewState: 'ABNORMAL', reviewStateSource: 'VOTES' });
    });
  });
});
