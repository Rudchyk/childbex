import { Response } from 'fets';
import { apiRoutes } from '@libs/constants';
import {
  CreateResearchProjectBodySchema,
  ProjectIdParamsSchema,
  ProjectImageFileParamsSchema,
  ProjectPatientParamsSchema,
  ProjectPatientsSchema,
  ProjectSeriesDetailSchema,
  ProjectSeriesListSchema,
  ProjectSeriesParamsSchema,
  ProjectStudiesSchema,
  ProjectStudyParamsSchema,
  ResearchProjectListSchema,
  ResearchProjectSchema,
  UpdateResearchProjectBodySchema,
  Value,
} from '@libs/schemas';
import { router } from '../apiRouter';
import { defaultResponses, unauthorizedResponse } from '../schemas/schemas';
import { getKeycloakSecurity } from '../lib/security.service';
import {
  getInvalidRequestError,
  getNotFoundError,
  readJsonBody,
} from '../lib/helpers';
import type { Ctx } from '../lib/types';
import { Tags } from '../lib/tags.service';
import {
  createProject,
  getManagedProject,
  listActiveProjects,
  projectActor,
  projectImageSource,
  requireActiveProject,
  requireProjectAdmin,
  setProjectArchived,
  updateProject,
} from '../../../services/project-access.service';
import {
  projectPatient,
  projectPatients,
  projectSeriesDetail,
  projectStudies,
  projectStudySeries,
} from '../../../services/project-read.service';
import { openUploadFile } from '../../../services/patient-image-file.service';

const tags = [Tags.PATIENTS];
const security = getKeycloakSecurity();
const responses = { ...unauthorizedResponse, ...defaultResponses };
const privateJson = <T>(value: T) =>
  Response.json(value, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' },
  });
const viewer = (ctx: Ctx) => {
  const actor = projectActor(ctx);
  // Technical administrators and ordinary users receive no clinical evidence.
  return actor.clinical && !actor.admin ? actor.id : null;
};

router
  .route({
    method: 'GET',
    path: apiRoutes.projects,
    tags,
    ...security,
    schemas: { responses: { 200: ResearchProjectListSchema, ...responses } },
    async handler(_request, ctx) {
      projectActor(ctx as Ctx);
      return privateJson(
        (await listActiveProjects()).map((project) => project.toJSON())
      );
    },
  })
  .route({
    method: 'POST',
    path: apiRoutes.projects,
    tags,
    ...security,
    schemas: {
      request: { json: CreateResearchProjectBodySchema },
      responses: { 201: ResearchProjectSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectAdmin(ctx as Ctx);
      const body = await readJsonBody(request);
      if (!Value.Check(CreateResearchProjectBodySchema, body))
        throw getInvalidRequestError();
      return Response.json((await createProject(body)).toJSON(), {
        status: 201,
        headers: {
          'Cache-Control': 'private, no-store',
          Vary: 'Authorization',
        },
      });
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.project,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectIdParamsSchema },
      responses: { 200: ResearchProjectSchema, ...responses },
    },
    async handler(request, ctx) {
      const actor = projectActor(ctx as Ctx);
      return privateJson(
        (actor.admin
          ? await getManagedProject(request.params.projectId)
          : await requireActiveProject(request.params.projectId)
        ).toJSON()
      );
    },
  })
  .route({
    method: 'PATCH',
    path: apiRoutes.project,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectIdParamsSchema,
        json: UpdateResearchProjectBodySchema,
      },
      responses: { 200: ResearchProjectSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectAdmin(ctx as Ctx);
      const body = await readJsonBody(request);
      if (!Value.Check(UpdateResearchProjectBodySchema, body))
        throw getInvalidRequestError();
      return privateJson(
        (await updateProject(request.params.projectId, body)).toJSON()
      );
    },
  })
  .route({
    method: 'POST',
    path: apiRoutes.projectArchive,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectIdParamsSchema },
      responses: { 200: ResearchProjectSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectAdmin(ctx as Ctx);
      return privateJson(
        (await setProjectArchived(request.params.projectId, true)).toJSON()
      );
    },
  })
  .route({
    method: 'POST',
    path: apiRoutes.projectRestore,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectIdParamsSchema },
      responses: { 200: ResearchProjectSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectAdmin(ctx as Ctx);
      return privateJson(
        (await setProjectArchived(request.params.projectId, false)).toJSON()
      );
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectPatients,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectIdParamsSchema },
      responses: { 200: ProjectPatientsSchema, ...responses },
    },
    async handler(request, ctx) {
      projectActor(ctx as Ctx);
      return privateJson(await projectPatients(request.params.projectId));
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectPatient,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectPatientParamsSchema },
      responses: { 200: ProjectPatientsSchema.items, ...responses },
    },
    async handler(request, ctx) {
      projectActor(ctx as Ctx);
      const patient = await projectPatient(
        request.params.projectId,
        request.params.patientId
      );
      if (!patient) throw getNotFoundError('patient');
      return privateJson(patient);
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectPatientStudies,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectPatientParamsSchema },
      responses: { 200: ProjectStudiesSchema, ...responses },
    },
    async handler(request, ctx) {
      projectActor(ctx as Ctx);
      const studies = await projectStudies(
        request.params.projectId,
        request.params.patientId
      );
      if (!studies) throw getNotFoundError('patient');
      return privateJson(studies);
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectStudySeries,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectStudyParamsSchema },
      responses: { 200: ProjectSeriesListSchema, ...responses },
    },
    async handler(request, ctx) {
      const reviewerId = viewer(ctx as Ctx);
      const series = await projectStudySeries(
        request.params.projectId,
        request.params.patientId,
        request.params.studyId,
        reviewerId
      );
      if (!series) throw getNotFoundError('study');
      return privateJson(series);
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectSeries,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectSeriesParamsSchema },
      responses: { 200: ProjectSeriesDetailSchema, ...responses },
    },
    async handler(request, ctx) {
      const reviewerId = viewer(ctx as Ctx);
      return privateJson(
        await projectSeriesDetail(
          request.params.projectId,
          request.params.patientId,
          request.params.seriesId,
          reviewerId
        )
      );
    },
  })
  .route({
    method: 'GET',
    path: apiRoutes.projectImageFile,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectImageFileParamsSchema },
      responses: {
        200: { description: 'DICOM file (application/dicom)' },
        ...responses,
      },
    },
    async handler(request, ctx) {
      projectActor(ctx as Ctx);
      const { projectId, patientId, seriesId, imageId } = request.params;
      const source = await projectImageSource(
        projectId,
        patientId,
        seriesId,
        imageId
      );
      const file = await openUploadFile(source);
      if (!file.ok) throw getNotFoundError('patient image');
      return new Response(file.stream, {
        status: 200,
        headers: {
          'Content-Type': 'application/dicom',
          'Content-Length': String(file.size),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
          Vary: 'Authorization',
        },
      });
    },
  });
