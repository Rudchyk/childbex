import { Type, type Static } from '@sinclair/typebox';
import { IDSchema } from './ID.schema.js';
import { ResearchProjectSchema } from './ResearchProject.schema.js';
import { PatientImageReviewVoteTypes } from './PatientImageReviewVote.schema.js';

export const ProjectIdParamsSchema = Type.Object({ projectId: IDSchema });
export const ProjectPatientParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
});
export const ProjectStudyParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  studyId: IDSchema,
});
export const ProjectSeriesParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  seriesId: IDSchema,
});
export const ProjectImageFileParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  seriesId: IDSchema,
  imageId: IDSchema,
});

export const CreateResearchProjectBodySchema = Type.Object(
  {
    slug: Type.String({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 120 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: false }
);
export const UpdateResearchProjectBodySchema = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: false, minProperties: 1 }
);
export type CreateResearchProjectBody = Static<
  typeof CreateResearchProjectBodySchema
>;
export type UpdateResearchProjectBody = Static<
  typeof UpdateResearchProjectBodySchema
>;
export const ResearchProjectListSchema = Type.Array(ResearchProjectSchema);

/**
 * Issue #85 (Blind Review, Phase 85.2): every project clinical response object,
 * nested ones included, is closed. The backend checks each response against
 * these schemas before sending it (apps/be/src/api/v1/lib/own-response.ts), so
 * a field that is not listed here (a peer vote, identity, comment, aggregate,
 * conflict flag or resolution) is refused instead of disclosed.
 */
const closed = { additionalProperties: false } as const;

export const ProjectPatientSchema = Type.Object(
  {
    id: IDSchema,
    slug: Type.String(),
    name: Type.String(),
    studyCount: Type.Integer(),
    seriesCount: Type.Integer(),
    imageCount: Type.Integer(),
  },
  closed
);
export const ProjectPatientsSchema = Type.Array(ProjectPatientSchema);
export const ProjectStudySchema = Type.Object(
  {
    id: IDSchema,
    studyDate: Type.Union([Type.String(), Type.Null()]),
    studyTime: Type.Union([Type.String(), Type.Null()]),
    seriesCount: Type.Integer(),
    imageCount: Type.Integer(),
  },
  closed
);
export const ProjectStudiesSchema = Type.Array(ProjectStudySchema);
export const ProjectSeriesSummarySchema = Type.Object(
  {
    id: IDSchema,
    studyId: IDSchema,
    seriesNumber: Type.Union([Type.Integer(), Type.Null()]),
    seriesDescription: Type.Union([Type.String(), Type.Null()]),
    modality: Type.Union([Type.String(), Type.Null()]),
    imageType: Type.Union([Type.Array(Type.String()), Type.Null()]),
    convolutionKernel: Type.Union([Type.String(), Type.Null()]),
    sliceThickness: Type.Union([Type.Number(), Type.Null()]),
    imageCount: Type.Integer(),
    brokenCount: Type.Integer(),
    orientationCount: Type.Integer(),
    multiFrameImageCount: Type.Integer(),
    geometryCount: Type.Integer(),
    geometryIncompleteCount: Type.Integer(),
    reviewable: Type.Boolean(),
    currentImageSetRevision: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    ownVotedCount: Type.Integer(),
    ownCompletionCurrent: Type.Boolean(),
  },
  closed
);
export const ProjectSeriesListSchema = Type.Array(ProjectSeriesSummarySchema);
export const ProjectOwnVoteSchema = Type.Object(
  {
    id: IDSchema,
    vote: Type.Enum(PatientImageReviewVoteTypes),
    comment: Type.Union([Type.String(), Type.Null()]),
    revision: Type.Integer({ minimum: 1 }),
  },
  closed
);
export const ProjectSeriesImageSchema = Type.Object(
  {
    id: IDSchema,
    fileUrl: Type.String(),
    instanceNumber: Type.Union([Type.Integer(), Type.Null()]),
    orientationGroup: Type.Union([Type.Integer(), Type.Null()]),
    isBroken: Type.Boolean(),
    brokenReason: Type.Union([Type.String(), Type.Null()]),
    ownVote: Type.Union([ProjectOwnVoteSchema, Type.Null()]),
    ownImplicitNormal: Type.Boolean(),
  },
  closed
);
export const ProjectSeriesDetailSchema = Type.Object(
  {
    projectId: IDSchema,
    patientId: IDSchema,
    studyId: IDSchema,
    series: ProjectSeriesSummarySchema,
    currentImageSetRevision: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    images: Type.Array(ProjectSeriesImageSchema),
    ownCompletion: Type.Union([
      Type.Object(
        {
          id: IDSchema,
          completedAt: Type.String({ format: 'date-time' }),
          imageSetRevision: Type.String(),
          current: Type.Boolean(),
        },
        closed
      ),
      Type.Null(),
    ]),
  },
  closed
);
export type ProjectSeriesDetail = Static<typeof ProjectSeriesDetailSchema>;
