/** Project clinical writes. Lock order: freeze -> project -> patient -> study
 * -> physical Series -> image ids ascending. #101 must use the same physical
 * Series/image order; FOR UPDATE on Series blocks FK-backed image inserts. */
import { QueryTypes, type Transaction } from 'sequelize';
import {
  PatientImageReviewVoteTypes,
  ProjectBulkVoteResponseSchema,
  ProjectCompleteResponseSchema,
  ProjectVoteResponseSchema,
  ResearchProjectStatus,
  type ProjectBulkVoteBody,
  type ProjectCompleteBody,
  type ProjectVoteCreateBody,
  type ProjectVotePatchBody,
} from '@libs/schemas';
import { sequelize } from '../db/sequelize';
import { ResearchProject } from '../db/models/ResearchProject.model';
import {
  ProjectImageReviewCompletion,
  ProjectImageReviewResolution,
  ProjectImageReviewState,
  ProjectImageReviewVote,
  ProjectImageReviewVoteEvent,
  ProjectSeriesReviewCompletion,
} from '../db/models/ProjectReview.model';
import type { Ctx } from '../api/v1/lib/types';
import {
  requireProjectClinicalReviewer,
  validProjectId,
} from './project-access.service';
import {
  checkPrecondition,
  isExpected,
  MAX_BULK_VOTE_IMAGES,
  ReviewError,
  voteConflict,
  withReviewFreezeGuard,
  type VotePrecondition,
} from './review.service';
import { deriveReviewCaches } from './review-state';
import { assertResponseContract } from './response-contract';
import {
  stackImageColumns,
  toStackImage,
  type StackImageRow,
} from './hierarchy.service';
import { isSimpleStack, orderSeriesImages } from './series-stack';
import { imageSetRevision } from './series-review';

export interface ProjectWriteContext {
  projectId: string;
  patientId: string;
  studyId: string;
  seriesId: string;
}
type Reviewer = ReturnType<typeof requireProjectClinicalReviewer>;
type LockedImage = StackImageRow;
const missingSeries = () => new ReviewError('SERIES_NOT_FOUND', 'Not found.');
const missingImage = () => new ReviewError('IMAGE_NOT_FOUND', 'Not found.');
const ownVote = (row: ProjectImageReviewVote) => ({
  id: row.id,
  vote: row.vote,
  comment: row.comment,
  revision: row.revision,
});
const batches = <T>(rows: readonly T[], size = 500) =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_, index) =>
    rows.slice(index * size, (index + 1) * size)
  );

const one = async (
  sql: string,
  replacements: Record<string, unknown>,
  transaction: Transaction
) =>
  (
    await sequelize.query<{ id: string }>(sql, {
      replacements,
      type: QueryTypes.SELECT,
      transaction,
    })
  )[0];

/** Reused by project-scoped writers (#81 annotations): the one #99 scope,
 * role, freeze and lock-order resolver for clinical mutations. */
export const withProjectMutation = <T>(
  ctx: Ctx,
  context: ProjectWriteContext,
  action: (transaction: Transaction, reviewer: Reviewer) => Promise<T>
) =>
  withReviewFreezeGuard(async (transaction) => {
    const reviewer = requireProjectClinicalReviewer(ctx);
    if (!Object.values(context).every(validProjectId)) throw missingSeries();
    const project = await ResearchProject.findByPk(context.projectId, {
      // SHARE permits concurrent clinical writes, but conflicts with an
      // archive/restore status UPDATE (which takes an exclusive row lock).
      lock: transaction.LOCK.SHARE,
      transaction,
    });
    if (project?.status !== ResearchProjectStatus.ACTIVE) throw missingSeries();
    const { patientId, studyId, seriesId, projectId } = context;
    if (
      !(await one(
        'SELECT id FROM patients WHERE id = :patientId AND "deletedAt" IS NULL FOR SHARE',
        { patientId },
        transaction
      )) ||
      !(await one(
        'SELECT id FROM studies WHERE id = :studyId AND "patientId" = :patientId FOR SHARE',
        { studyId, patientId },
        transaction
      )) ||
      !(await one(
        'SELECT id FROM series WHERE id = :seriesId AND "studyId" = :studyId FOR UPDATE',
        { seriesId, studyId },
        transaction
      )) ||
      !(await one(
        'SELECT "seriesId" AS id FROM project_series WHERE "projectId" = :projectId AND "seriesId" = :seriesId',
        { projectId, seriesId },
        transaction
      ))
    )
      throw missingSeries();
    return action(transaction, reviewer);
  });

const lockImages = async (
  seriesId: string,
  transaction: Transaction,
  ids?: readonly string[]
): Promise<LockedImage[]> => {
  if (
    ids &&
    (!ids.length ||
      ids.length > MAX_BULK_VOTE_IMAGES ||
      ids.length !== new Set(ids).size ||
      !ids.every(validProjectId))
  ) {
    throw new ReviewError('INVALID_IMAGE_IDS', 'Invalid image ids.');
  }
  const rows = await sequelize.query<LockedImage>(
    `SELECT ${stackImageColumns} FROM patients_images
     WHERE "seriesId" = :seriesId ${ids ? 'AND id IN (:ids)' : ''}
     ORDER BY id FOR NO KEY UPDATE`,
    {
      replacements: { seriesId, ids: ids ? [...ids] : [] },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  if (ids && rows.length !== ids.length) throw missingImage();
  return rows;
};

/** Rebuild only this project's internal projection from its own evidence. */
const recomputeProjectStates = async (
  context: ProjectWriteContext,
  imageIds: readonly string[],
  transaction: Transaction
) => {
  if (!imageIds.length) return;
  const { projectId, seriesId } = context;
  const ids = [...new Set(imageIds)];
  const images = await sequelize.query<{ id: string; isBrocken: boolean }>(
    'SELECT id, "isBrocken" FROM patients_images WHERE "seriesId" = :seriesId AND id IN (:ids) ORDER BY id',
    { replacements: { seriesId, ids }, type: QueryTypes.SELECT, transaction }
  );
  const votes = await ProjectImageReviewVote.findAll({
    where: { projectId, seriesId, patientImageId: ids },
    transaction,
  });
  const resolutions = await ProjectImageReviewResolution.findAll({
    where: { projectId, seriesId, patientImageId: ids, supersededAt: null },
    transaction,
  });
  const legacy = await ProjectImageReviewCompletion.findAll({
    where: { projectId, seriesId, patientImageId: ids },
    transaction,
  });
  const latest = await sequelize.query<{
    reviewerId: string;
    imageIds: string[];
  }>(
    `SELECT DISTINCT ON ("reviewerId") "reviewerId", "imageIds"
     FROM project_series_review_completions
     WHERE "projectId" = :projectId AND "seriesId" = :seriesId
     ORDER BY "reviewerId", "clinicalOrder" DESC NULLS LAST,
              "completedAt" DESC, id DESC`,
    {
      replacements: { projectId, seriesId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  const byImage = new Map<string, ProjectImageReviewVote[]>();
  for (const vote of votes)
    byImage.set(vote.patientImageId, [
      ...(byImage.get(vote.patientImageId) ?? []),
      vote,
    ]);
  const resolutionByImage = new Map(
    resolutions.map((row) => [row.patientImageId, row])
  );
  const completed = new Set(legacy.map((row) => row.patientImageId));
  const implicit = new Map<string, number>();
  const selected = new Set(ids);
  for (const completion of latest)
    for (const imageId of completion.imageIds)
      if (
        selected.has(imageId) &&
        !byImage
          .get(imageId)
          ?.some((vote) => vote.reviewerId === completion.reviewerId)
      )
        implicit.set(imageId, (implicit.get(imageId) ?? 0) + 1);
  const projected = images.map((image) => {
    const own = byImage.get(image.id) ?? [];
    const implicitNormals = implicit.get(image.id) ?? 0;
    const state = deriveReviewCaches(
      {
        votes: own.map(({ vote }) => vote),
        implicitNormals,
        resolution: resolutionByImage.get(image.id) ?? null,
        completed: completed.has(image.id),
      },
      image.isBrocken
    );
    return {
      projectId,
      seriesId,
      patientImageId: image.id,
      reviewState: state.reviewState,
      reviewStateSource: state.reviewStateSource,
      votesCount: state.votesCount,
      normalVotes: state.normalVotes,
      abnormalVotes: state.abnormalVotes,
      uncertainVotes: state.uncertainVotes,
      implicitNormals,
      updatedAt: new Date(),
    };
  });
  for (const batch of batches(projected))
    await ProjectImageReviewState.bulkCreate(batch, {
      updateOnDuplicate: [
        'reviewState',
        'reviewStateSource',
        'votesCount',
        'normalVotes',
        'abnormalVotes',
        'uncertainVotes',
        'implicitNormals',
        'updatedAt',
      ],
      transaction,
    });
};

const change = async (
  row: ProjectImageReviewVote,
  reviewer: Reviewer,
  vote: PatientImageReviewVoteTypes,
  comment: string | null,
  transaction: Transaction
) => {
  if (row.vote === vote && row.comment === comment) return false;
  await ProjectImageReviewVoteEvent.create(
    {
      projectId: row.projectId,
      seriesId: row.seriesId,
      patientImageId: row.patientImageId,
      reviewerId: reviewer.id,
      reviewerName: reviewer.name,
      action: 'changed',
      previousVote: row.vote,
      newVote: vote,
      previousComment: row.comment,
      newComment: comment,
      createdAt: new Date(),
    },
    { transaction }
  );
  await row.update(
    { vote, comment, reviewerName: reviewer.name, revision: row.revision + 1 },
    { transaction }
  );
  return true;
};

export const createProjectVote = (
  ctx: Ctx,
  context: ProjectWriteContext,
  imageId: string,
  body: ProjectVoteCreateBody
) =>
  withProjectMutation(ctx, context, async (transaction, reviewer) => {
    const expected = checkPrecondition(body.expected);
    if (expected.voteId !== null) throw voteConflict();
    const [image] = await lockImages(context.seriesId, transaction, [imageId]);
    if (image.isBrocken)
      throw new ReviewError(
        'IMAGES_NOT_REVIEWABLE',
        'Broken images cannot be reviewed.'
      );
    const existing = await ProjectImageReviewVote.findOne({
      where: {
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: imageId,
        reviewerId: reviewer.id,
      },
      transaction,
    });
    if (!isExpected(existing, expected)) throw voteConflict();
    const comment = body.comment ?? null;
    const row = await ProjectImageReviewVote.create(
      {
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: imageId,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        vote: body.vote,
        comment,
        revision: 1,
      },
      { transaction }
    );
    await ProjectImageReviewVoteEvent.create(
      {
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: imageId,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        action: 'cast',
        previousVote: null,
        newVote: body.vote,
        previousComment: null,
        newComment: comment,
        createdAt: new Date(),
      },
      { transaction }
    );
    await recomputeProjectStates(context, [imageId], transaction);
    return assertResponseContract(ProjectVoteResponseSchema, ownVote(row));
  });

export const patchProjectVote = (
  ctx: Ctx,
  context: ProjectWriteContext,
  imageId: string,
  voteId: string,
  body: ProjectVotePatchBody
) =>
  withProjectMutation(ctx, context, async (transaction, reviewer) => {
    if (!validProjectId(voteId))
      throw new ReviewError('VOTE_NOT_FOUND', 'Not found.');
    const expected = checkPrecondition(body.expected);
    if (expected.voteId !== voteId) throw voteConflict();
    const [image] = await lockImages(context.seriesId, transaction, [imageId]);
    if (image.isBrocken)
      throw new ReviewError(
        'IMAGES_NOT_REVIEWABLE',
        'Broken images cannot be reviewed.'
      );
    const row = await ProjectImageReviewVote.findOne({
      where: {
        id: voteId,
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: imageId,
        reviewerId: reviewer.id,
      },
      transaction,
    });
    if (!row) throw new ReviewError('VOTE_NOT_FOUND', 'Not found.');
    if (!isExpected(row, expected)) throw voteConflict();
    const vote = body.vote ?? row.vote;
    const comment = body.comment === undefined ? row.comment : body.comment;
    if (await change(row, reviewer, vote, comment, transaction))
      await recomputeProjectStates(context, [imageId], transaction);
    return assertResponseContract(ProjectVoteResponseSchema, ownVote(row));
  });

export const bulkProjectVotes = (
  ctx: Ctx,
  context: ProjectWriteContext,
  body: ProjectBulkVoteBody
) =>
  withProjectMutation(ctx, context, async (transaction, reviewer) => {
    if (
      !body.imageIds.length ||
      body.imageIds.length > MAX_BULK_VOTE_IMAGES ||
      body.imageIds.length !== new Set(body.imageIds).size
    ) {
      throw new ReviewError('INVALID_IMAGE_IDS', 'Invalid image ids.');
    }
    const expected = new Map<string, VotePrecondition>();
    for (const entry of body.expected) {
      if (expected.has(entry.imageId))
        throw new ReviewError(
          'INVALID_VOTE_PRECONDITION',
          'Invalid expected votes.'
        );
      expected.set(entry.imageId, checkPrecondition(entry));
    }
    if (
      expected.size !== body.imageIds.length ||
      body.imageIds.some((id) => !expected.has(id))
    )
      throw new ReviewError(
        'INVALID_VOTE_PRECONDITION',
        'Invalid expected votes.'
      );
    const rows = await lockImages(context.seriesId, transaction, body.imageIds);
    if (rows.some(({ isBrocken }) => isBrocken))
      throw new ReviewError(
        'IMAGES_NOT_REVIEWABLE',
        'Broken images cannot be reviewed.'
      );
    const ids = rows.map(({ id }) => id);
    const existing = await ProjectImageReviewVote.findAll({
      where: {
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: ids,
        reviewerId: reviewer.id,
      },
      transaction,
    });
    const byImage = new Map(existing.map((row) => [row.patientImageId, row]));
    const conflicts = ids.filter(
      (id) => !isExpected(byImage.get(id), expected.get(id) as VotePrecondition)
    );
    if (conflicts.length) throw voteConflict(conflicts.length);
    const toCreate = ids.filter((id) => !byImage.has(id));
    const toChange = existing.filter((row) => row.vote !== body.vote);
    const changedIds = [
      ...toCreate,
      ...toChange.map((row) => row.patientImageId),
    ];
    const createdAt = new Date();
    for (const batch of batches(toCreate))
      await ProjectImageReviewVote.bulkCreate(
        batch.map((patientImageId) => ({
          projectId: context.projectId,
          seriesId: context.seriesId,
          patientImageId,
          reviewerId: reviewer.id,
          reviewerName: reviewer.name,
          vote: body.vote,
          comment: null,
          revision: 1,
        })),
        { transaction }
      );
    if (toChange.length)
      await ProjectImageReviewVote.update(
        {
          vote: body.vote,
          reviewerName: reviewer.name,
          revision: sequelize.literal('revision + 1') as unknown as number,
        },
        { where: { id: toChange.map((row) => row.id) }, transaction }
      );
    const events = [
      ...toCreate.map((patientImageId) => ({
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        action: 'cast' as const,
        previousVote: null,
        newVote: body.vote,
        previousComment: null,
        newComment: null,
        createdAt,
      })),
      ...toChange.map((row) => ({
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: row.patientImageId,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        action: 'changed' as const,
        previousVote: row.vote,
        newVote: body.vote,
        previousComment: row.comment,
        newComment: row.comment,
        createdAt,
      })),
    ];
    for (const batch of batches(events))
      await ProjectImageReviewVoteEvent.bulkCreate(batch, { transaction });
    await recomputeProjectStates(context, changedIds, transaction);
    return assertResponseContract(ProjectBulkVoteResponseSchema, {
      requested: ids.length,
      created: toCreate.length,
      changed: toChange.length,
      unchanged: ids.length - toCreate.length - toChange.length,
    });
  });

export const completeProjectSeries = (
  ctx: Ctx,
  context: ProjectWriteContext,
  body: ProjectCompleteBody
) =>
  withProjectMutation(ctx, context, async (transaction, reviewer) => {
    const rows = await lockImages(context.seriesId, transaction);
    const stack = orderSeriesImages(rows.map(toStackImage));
    if (!isSimpleStack(stack))
      throw new ReviewError(
        'SERIES_NOT_FULLY_REVIEWABLE',
        'The Series cannot be completely reviewed.'
      );
    const ids = stack.images
      .filter(({ image }) => !image.isBroken)
      .map(({ image }) => image.id)
      .sort();
    const presented = new Set(body.presentedImageIds);
    if (
      !ids.length ||
      ids.length !== presented.size ||
      presented.size !== body.presentedImageIds.length ||
      ids.some((id) => !presented.has(id)) ||
      imageSetRevision(ids) !== body.expectedImageSetRevision
    )
      throw new ReviewError(
        'SERIES_CHANGED',
        'The presented image set changed; reload the Series.'
      );
    const previous = await ProjectSeriesReviewCompletion.findOne({
      where: {
        projectId: context.projectId,
        seriesId: context.seriesId,
        reviewerId: reviewer.id,
      },
      order: [
        sequelize.literal('"clinicalOrder" DESC NULLS LAST'),
        ['completedAt', 'DESC'],
        ['id', 'DESC'],
      ],
      transaction,
    });
    const completion = await ProjectSeriesReviewCompletion.create(
      {
        projectId: context.projectId,
        seriesId: context.seriesId,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        imageIds: ids,
        imageCount: ids.length,
        imageSetHash: imageSetRevision(ids),
        completedAt: new Date(),
      },
      { transaction }
    );
    const ownVotes = await ProjectImageReviewVote.findAll({
      where: {
        projectId: context.projectId,
        seriesId: context.seriesId,
        patientImageId: ids,
        reviewerId: reviewer.id,
      },
      transaction,
    });
    // A previous pass may have covered images now broken or otherwise absent
    // from the new set. Their implicit opinion must also be recalculated.
    await recomputeProjectStates(
      context,
      [...ids, ...(previous?.imageIds ?? [])],
      transaction
    );
    const count = (vote: PatientImageReviewVoteTypes) =>
      ownVotes.filter((row) => row.vote === vote).length;
    return assertResponseContract(ProjectCompleteResponseSchema, {
      completionId: completion.id,
      completedAt: completion.completedAt.toISOString(),
      imageSetRevision: completion.imageSetHash,
      imageCount: ids.length,
      explicitAbnormal: count(PatientImageReviewVoteTypes.ABNORMAL),
      explicitUncertain: count(PatientImageReviewVoteTypes.UNCERTAIN),
      explicitNormal: count(PatientImageReviewVoteTypes.NORMAL),
      implicitNormal: ids.length - ownVotes.length,
      skippedBroken: rows.length - ids.length,
    });
  });
