import { Type, type Static } from '@sinclair/typebox';
import { IDSchema } from './ID.schema.js';

/**
 * Issue #81: persisted DICOM annotations (DESIGN-81.md §3, §6).
 * The representation itself is validated strictly by the backend
 * (`annotation-representation.ts`), not by these transport schemas.
 */
export const ProjectSeriesAnnotationsParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  seriesId: IDSchema,
});

export const ProjectAnnotationParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  studyId: IDSchema,
  seriesId: IDSchema,
  annotationId: IDSchema,
});

export const AnnotationSha256Schema = Type.String({ pattern: '^[0-9a-f]{64}$' });
export const AnnotationFingerprintSchema = Type.String({
  pattern: '^v1:[0-9a-f]{64}$',
});
export const AnnotationCalibrationBasisSchema = Type.Union([
  Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,32}$' }),
  Type.Null(),
]);

/** PUT body. `Idempotency-Key` and `If-Match: "<expected revision>"` are headers. */
export const ProjectAnnotationPutBodySchema = Type.Object(
  {
    patientImageId: IDSchema,
    imageSha256: AnnotationSha256Schema,
    imageFingerprint: AnnotationFingerprintSchema,
    calibrationBasis: Type.Optional(AnnotationCalibrationBasisSchema),
    representation: Type.Unknown(),
  },
  { additionalProperties: false }
);

export const ProjectAnnotationViewSchema = Type.Object({
  id: IDSchema,
  revision: Type.Integer({ minimum: 1 }),
  deleted: Type.Boolean(),
  purged: Type.Boolean(),
  patientImageId: IDSchema,
  imageSha256: AnnotationSha256Schema,
  imageFingerprint: AnnotationFingerprintSchema,
  calibrationBasis: AnnotationCalibrationBasisSchema,
  representation: Type.Unknown(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});

export const ProjectAnnotationListResponseSchema = Type.Object({
  items: Type.Array(
    Type.Object({
      ...ProjectAnnotationViewSchema.properties,
      imageChanged: Type.Boolean(),
    })
  ),
});

/** 2xx write body (F2): what THIS request applied, and the row now. */
export const ProjectAnnotationWriteResponseSchema = Type.Object({
  id: IDSchema,
  revision: Type.Integer({ minimum: 1 }),
  deleted: Type.Boolean(),
  action: Type.Union([
    Type.Literal('created'),
    Type.Literal('updated'),
    Type.Literal('deleted'),
    Type.Literal('restored'),
    Type.Literal('unchanged'),
  ]),
  replayed: Type.Boolean(),
  current: ProjectAnnotationViewSchema,
});

export type ProjectAnnotationPutBody = Static<typeof ProjectAnnotationPutBodySchema>;
export type ProjectAnnotationView = Static<typeof ProjectAnnotationViewSchema>;
export type ProjectAnnotationWriteResponse = Static<
  typeof ProjectAnnotationWriteResponseSchema
>;
