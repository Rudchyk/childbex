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
import { ownResponse } from '../lib/own-response';
import { Tags } from '../lib/tags.service';
import {
  createProject,
  getManagedProject,
  listActiveProjects,
  listArchivedProjects,
  projectActor,
  projectImageSource,
  requireActiveProject,
  requireProjectAdmin,
  requireProjectClinicalReviewer,
  setProjectArchived,
  updateProject,
  withProjectRead,
} from '../../../services/project-access.service';
import {
  projectPatient,
  projectPatients,
  projectSeriesDetail,
  projectStudies,
  projectStudySeries,
} from '../../../services/project-read.service';
import { openUploadFile } from '../../../services/patient-image-file.service';
import './project-review.api.routes';
import './project-annotations.api.routes';

const tags = [Tags.PATIENTS];
const security = getKeycloakSecurity();
const adminSecurity = getKeycloakSecurity(['dashboard:admin']);
const responses = { ...unauthorizedResponse, ...defaultResponses };
const privateJson = <T>(value: T) =>
  Response.json(value, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' },
  });
const viewer = (ctx: Ctx) => {
  const actor = projectActor(ctx);
  // Technical administrators and ordinary users receive no clinical evidence.
  return actor.clinical && !actor.admin
    ? requireProjectClinicalReviewer(ctx).id
    : null;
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
    ...adminSecurity,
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
    path: apiRoutes.archivedProjects,
    tags,
    ...adminSecurity,
    schemas: { responses: { 200: ResearchProjectListSchema, ...responses } },
    async handler(_request, ctx) {
      requireProjectAdmin(ctx as Ctx);
      return privateJson(
        (await listArchivedProjects()).map((project) => project.toJSON())
      );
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
    ...adminSecurity,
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
    ...adminSecurity,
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
    ...adminSecurity,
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
      return ownResponse(
        ProjectPatientsSchema,
        await withProjectRead((transaction) =>
          projectPatients(request.params.projectId, transaction)
        )
      );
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
      const patient = await withProjectRead((transaction) =>
        projectPatient(
          request.params.projectId,
          request.params.patientId,
          transaction
        )
      );
      if (!patient) throw getNotFoundError('patient');
      return ownResponse(ProjectPatientsSchema.items, patient);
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
      const studies = await withProjectRead((transaction) =>
        projectStudies(
          request.params.projectId,
          request.params.patientId,
          transaction
        )
      );
      if (!studies) throw getNotFoundError('patient');
      return ownResponse(ProjectStudiesSchema, studies);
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
      const series = await withProjectRead((transaction) =>
        projectStudySeries(
          request.params.projectId,
          request.params.patientId,
          request.params.studyId,
          reviewerId,
          transaction
        )
      );
      if (!series) throw getNotFoundError('study');
      return ownResponse(ProjectSeriesListSchema, series);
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
      return ownResponse(
        ProjectSeriesDetailSchema,
        await withProjectRead((transaction) =>
          projectSeriesDetail(
            request.params.projectId,
            request.params.patientId,
            request.params.seriesId,
            reviewerId,
            transaction
          )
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
      const source = await withProjectRead((transaction) =>
        projectImageSource(projectId, patientId, seriesId, imageId, transaction)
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
