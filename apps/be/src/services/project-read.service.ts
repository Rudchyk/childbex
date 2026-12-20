import { QueryTypes, type Transaction } from 'sequelize';
import { HTTPError } from 'fets';
import type { ProjectSeriesDetail } from '@libs/schemas';
import { apiRoute, apiRoutes } from '@libs/constants';
import { sequelize } from '../db/sequelize';
import {
  ProjectImageReviewVote,
  ProjectSeriesReviewCompletion,
} from '../db/models/ProjectReview.model';
import { isSimpleStack, orderSeriesImages } from './series-stack';
import { imageSetRevision } from './series-review';
import {
  stackImageColumns,
  toStackImage,
  type StackImageRow,
} from './hierarchy.service';
import {
  projectSeriesChain,
  requireActiveProject,
  validProjectId,
} from './project-access.service';

const patientScope = `FROM patients p
  JOIN studies s ON s."patientId" = p.id
  JOIN series se ON se."studyId" = s.id
  JOIN project_series ps ON ps."seriesId" = se.id AND ps."projectId" = :projectId
  JOIN research_projects rp ON rp.id = ps."projectId" AND rp.status = 'ACTIVE'`;

/*
 * Issue #85 (Blind Review, Phase 85.2): every response object below is built
 * by an explicit allow-list projection, never by spreading a database row.
 * A column added to a query therefore cannot reach a response by accident;
 * the route also checks each body against its closed schema (own-response.ts).
 * Physical fields are the same for every caller; review fields are the
 * caller's own only (reviewerId null: none at all).
 */
type PatientRow = {
  id: string;
  slug: string;
  name: string;
  studyCount: number;
  seriesCount: number;
  imageCount: number;
};
const toPatient = (row: PatientRow): PatientRow => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  studyCount: row.studyCount,
  seriesCount: row.seriesCount,
  imageCount: row.imageCount,
});
type StudyRow = {
  id: string;
  studyDate: string | null;
  studyTime: string | null;
  seriesCount: number;
  imageCount: number;
};
const toStudy = (row: StudyRow): StudyRow => ({
  id: row.id,
  studyDate: row.studyDate,
  studyTime: row.studyTime,
  seriesCount: row.seriesCount,
  imageCount: row.imageCount,
});

const findProjectPatients = async (
  projectId: string,
  transaction: Transaction,
  patientId?: string
) => {
  await requireActiveProject(projectId, transaction);
  const rows = await sequelize.query<PatientRow>(
    `SELECT p.id, p.slug, p.name, count(DISTINCT s.id)::int AS "studyCount",
       count(DISTINCT se.id)::int AS "seriesCount", count(i.id)::int AS "imageCount"
     ${patientScope}
     LEFT JOIN patients_images i ON i."seriesId" = se.id
     WHERE p."deletedAt" IS NULL ${patientId ? 'AND p.id = :patientId' : ''}
     GROUP BY p.id ORDER BY p.slug, p.id`,
    {
      replacements: { projectId, patientId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  return rows.map(toPatient);
};

export const projectPatients = (projectId: string, transaction: Transaction) =>
  findProjectPatients(projectId, transaction);

export const projectPatient = async (
  projectId: string,
  patientId: string,
  transaction: Transaction
) => {
  if (!validProjectId(patientId)) return null;
  const [patient] = await findProjectPatients(
    projectId,
    transaction,
    patientId
  );
  return patient ?? null;
};

export const projectStudies = async (
  projectId: string,
  patientId: string,
  transaction: Transaction
) => {
  if (!(await projectPatient(projectId, patientId, transaction))) return null;
  const rows = await sequelize.query<StudyRow>(
    `SELECT s.id, s."studyDate"::text AS "studyDate", s."studyTime",
       count(DISTINCT se.id)::int AS "seriesCount", count(i.id)::int AS "imageCount"
     ${patientScope}
     LEFT JOIN patients_images i ON i."seriesId" = se.id
     WHERE p.id = :patientId AND p."deletedAt" IS NULL
     GROUP BY s.id ORDER BY s."studyDate" NULLS LAST, s."studyTime" NULLS LAST, s.id`,
    {
      replacements: { projectId, patientId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  return rows.map(toStudy);
};

type SeriesRow = {
  id: string;
  studyId: string;
  seriesNumber: number | null;
  seriesDescription: string | null;
  modality: string | null;
  imageType: string[] | null;
  convolutionKernel: string | null;
  sliceThickness: number | null;
  imageCount: number;
  brokenCount: number;
  ownVotedCount: number;
};

const summaries = async (
  projectId: string,
  patientId: string,
  reviewerId: string | null,
  transaction: Transaction,
  studyId?: string
) => {
  const rows = await sequelize.query<SeriesRow>(
    `SELECT se.id, se."studyId", se."seriesNumber", se."seriesDescription", se.modality,
       se."imageType", se."convolutionKernel", se."sliceThickness",
       count(i.id)::int AS "imageCount",
       count(i.id) FILTER (WHERE i."isBrocken")::int AS "brokenCount",
       count(v.id)::int AS "ownVotedCount"
     ${patientScope}
     LEFT JOIN patients_images i ON i."seriesId" = se.id
     LEFT JOIN project_image_review_votes v ON v."projectId" = ps."projectId"
       AND v."seriesId" = se.id AND v."patientImageId" = i.id AND v."reviewerId" = :reviewerId
     WHERE p.id = :patientId AND p."deletedAt" IS NULL
       ${studyId ? 'AND s.id = :studyId' : ''}
     GROUP BY se.id ORDER BY se."seriesNumber" NULLS LAST, se.id`,
    {
      replacements: { projectId, patientId, reviewerId, studyId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  if (!rows.length) return [];
  const ids = rows.map(({ id }) => id);
  const images = await sequelize.query<StackImageRow & { seriesId: string }>(
    `SELECT "seriesId", ${stackImageColumns} FROM patients_images
     WHERE "seriesId" IN (:ids) ORDER BY id`,
    { replacements: { ids }, type: QueryTypes.SELECT, transaction }
  );
  const bySeries = new Map<string, StackImageRow[]>();
  for (const image of images) {
    bySeries.set(image.seriesId, [
      ...(bySeries.get(image.seriesId) ?? []),
      image,
    ]);
  }
  const completions = await ProjectSeriesReviewCompletion.findAll({
    where: { projectId, seriesId: ids, reviewerId },
    transaction,
    order: [
      sequelize.literal('"clinicalOrder" DESC NULLS LAST'),
      ['completedAt', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  const latest = new Map<string, ProjectSeriesReviewCompletion>();
  for (const completion of completions) {
    if (!latest.has(completion.seriesId))
      latest.set(completion.seriesId, completion);
  }
  return rows.map((row) => {
    const stack = orderSeriesImages(
      (bySeries.get(row.id) ?? []).map(toStackImage)
    );
    const current = imageSetRevision(
      stack.images
        .filter(({ image }) => !image.isBroken)
        .map(({ image }) => image.id)
    );
    return {
      id: row.id,
      studyId: row.studyId,
      seriesNumber: row.seriesNumber,
      seriesDescription: row.seriesDescription,
      modality: row.modality,
      imageType: row.imageType,
      convolutionKernel: row.convolutionKernel,
      sliceThickness: row.sliceThickness,
      imageCount: row.imageCount,
      brokenCount: row.brokenCount,
      orientationCount: stack.orientationCount,
      multiFrameImageCount: stack.multiFrameImageCount,
      geometryCount: stack.geometryCount,
      geometryIncompleteCount: stack.geometryIncompleteCount,
      reviewable: isSimpleStack(stack),
      currentImageSetRevision: current,
      // Own review progress only: the vote join and completions above are
      // filtered by the caller's reviewerId.
      ownVotedCount: row.ownVotedCount,
      ownCompletionCurrent: latest.get(row.id)?.imageSetHash === current,
    };
  });
};

export const projectStudySeries = async (
  projectId: string,
  patientId: string,
  studyId: string,
  reviewerId: string | null,
  transaction: Transaction
) => {
  const studies = await projectStudies(projectId, patientId, transaction);
  if (!studies?.some(({ id }) => id === studyId)) return null;
  return summaries(projectId, patientId, reviewerId, transaction, studyId);
};

export const projectSeriesDetail = async (
  projectId: string,
  patientId: string,
  seriesId: string,
  reviewerId: string | null,
  transaction: Transaction
): Promise<ProjectSeriesDetail> => {
  const { studyId } = await projectSeriesChain(
    projectId,
    patientId,
    seriesId,
    transaction
  );
  const series = (
    await summaries(projectId, patientId, reviewerId, transaction, studyId)
  ).find(({ id }) => id === seriesId);
  if (!series)
    throw new HTTPError(404, 'Not found', {}, { message: 'Not found.' });
  const rows = await sequelize.query<StackImageRow & { notes: string | null }>(
    `SELECT ${stackImageColumns}, notes FROM patients_images WHERE "seriesId" = :seriesId`,
    { replacements: { seriesId }, type: QueryTypes.SELECT, transaction }
  );
  const votes = await ProjectImageReviewVote.findAll({
    where: { projectId, seriesId, reviewerId },
    transaction,
  });
  const ownVotes = new Map(votes.map((vote) => [vote.patientImageId, vote]));
  const latest = await ProjectSeriesReviewCompletion.findOne({
    where: { projectId, seriesId, reviewerId },
    transaction,
    order: [
      sequelize.literal('"clinicalOrder" DESC NULLS LAST'),
      ['completedAt', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  const current = imageSetRevision(
    rows.filter(({ isBrocken }) => !isBrocken).map(({ id }) => id)
  );
  const covered = new Set(latest?.imageIds ?? []);
  const stack = orderSeriesImages(rows.map(toStackImage));
  await requireActiveProject(projectId, transaction);
  const filePath = apiRoutes.projectImageFile
    .replace(':projectId', projectId)
    .replace(':patientId', patientId)
    .replace(':seriesId', seriesId);
  return {
    projectId,
    patientId,
    studyId,
    series,
    currentImageSetRevision: current,
    images: stack.images.map(({ image, orientationGroup }) => {
      const vote = ownVotes.get(image.id);
      return {
        id: image.id,
        fileUrl: apiRoute + filePath.replace(':imageId', image.id),
        instanceNumber: image.instanceNumber,
        orientationGroup,
        isBroken: image.isBroken,
        brokenReason: image.isBroken ? image.notes : null,
        ownVote: vote
          ? {
              id: vote.id,
              vote: vote.vote,
              comment: vote.comment,
              revision: vote.revision,
            }
          : null,
        ownImplicitNormal: !image.isBroken && !vote && covered.has(image.id),
      };
    }),
    ownCompletion: latest
      ? {
          id: latest.id,
          completedAt: latest.completedAt.toISOString(),
          imageSetRevision: latest.imageSetHash,
          current: latest.imageSetHash === current,
        }
      : null,
  };
};
