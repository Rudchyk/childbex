import { generatePath } from 'react-router-dom';
import { apiRoutes } from '@libs/constants';
import {
  ProjectPatientSchema,
  ProjectPatientsSchema,
  ProjectSeriesDetailSchema,
  ProjectSeriesListSchema,
  ProjectStudiesSchema,
  ProjectVoteResponseSchema,
  type BulkReviewVoteResponse,
  type CompleteSeriesReviewResponse,
  type CreateResearchProjectBody,
  type ProjectBulkVoteBody,
  type ProjectCompleteBody,
  type ProjectVoteCreateBody,
  type ProjectVotePatchBody,
  type ResearchProjectRecord,
  type UpdateResearchProjectBody,
} from '@libs/schemas';
import { apiStore, TagTypesEnum } from './apiStore';
import type { SubjectBoundArgs } from '../../../auth/reauth';

export type ProjectScope = { subject: string; sessionKey: string };
// Clinical entry keys distinguish a fresh route visit from earlier cached reads.
// They are part of RTK Query identity and are never sent to the server.
export type ProjectContext = ProjectScope & {
  projectId: string;
  entryKey?: string;
};
export type ProjectPatientContext = ProjectContext & { patientId: string };
export type ProjectStudyContext = ProjectPatientContext & { studyId: string };
export type ProjectSeriesContext = ProjectPatientContext & { seriesId: string };
export type ProjectReviewContext = ProjectSeriesContext & {
  studyId: string;
  entryKey: string;
};
export type ProjectImageReviewContext = ProjectReviewContext & {
  imageId: string;
};
export type ProjectPatient = typeof ProjectPatientSchema.static;
export type ProjectPatients = typeof ProjectPatientsSchema.static;
export type ProjectStudies = typeof ProjectStudiesSchema.static;
export type ProjectSeriesList = typeof ProjectSeriesListSchema.static;
export type ProjectSeriesDetail = typeof ProjectSeriesDetailSchema.static;
type CreateBody = CreateResearchProjectBody;
type UpdateBody = UpdateResearchProjectBody;

const projectTag = (scope: ProjectContext) => ({
  type: TagTypesEnum.PROJECT as const,
  id: `${scope.sessionKey}:${scope.projectId}`,
});
const listTag = (scope: ProjectScope) => ({
  type: TagTypesEnum.PROJECTS as const,
  id: scope.sessionKey,
});

export const projectApi = apiStore.injectEndpoints({
  endpoints: (builder) => ({
    listProjects: builder.query<ResearchProjectRecord[], ProjectScope>({
      query: ({ subject, sessionKey }): SubjectBoundArgs => ({
        url: apiRoutes.projects,
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [listTag(scope)],
    }),
    listArchivedProjects: builder.query<ResearchProjectRecord[], ProjectScope>({
      query: ({ subject, sessionKey }): SubjectBoundArgs => ({
        url: apiRoutes.archivedProjects,
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [listTag(scope)],
    }),
    getProject: builder.query<ResearchProjectRecord, ProjectContext>({
      query: ({ projectId, subject, sessionKey }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.project, { projectId }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    getProjectPatients: builder.query<ProjectPatients, ProjectContext>({
      query: ({ projectId, subject, sessionKey }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectPatients, { projectId }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    getProjectPatient: builder.query<ProjectPatient, ProjectPatientContext>({
      query: ({
        projectId,
        patientId,
        subject,
        sessionKey,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectPatient, { projectId, patientId }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    getProjectPatientStudies: builder.query<
      ProjectStudies,
      ProjectPatientContext
    >({
      query: ({
        projectId,
        patientId,
        subject,
        sessionKey,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectPatientStudies, {
          projectId,
          patientId,
        }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    getProjectStudySeries: builder.query<
      ProjectSeriesList,
      ProjectStudyContext
    >({
      query: ({
        projectId,
        patientId,
        studyId,
        subject,
        sessionKey,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectStudySeries, {
          projectId,
          patientId,
          studyId,
        }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    getProjectSeriesDetail: builder.query<
      ProjectSeriesDetail,
      ProjectSeriesContext
    >({
      query: ({
        projectId,
        patientId,
        seriesId,
        subject,
        sessionKey,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectSeries, {
          projectId,
          patientId,
          seriesId,
        }),
        subject,
        sessionKey,
      }),
      providesTags: (_result, _error, scope) => [projectTag(scope)],
    }),
    createProjectVote: builder.mutation<
      typeof ProjectVoteResponseSchema.static,
      ProjectImageReviewContext & { body: ProjectVoteCreateBody }
    >({
      query: ({
        projectId,
        patientId,
        studyId,
        seriesId,
        imageId,
        subject,
        sessionKey,
        entryKey,
        body,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectVoteCreate, {
          projectId,
          patientId,
          studyId,
          seriesId,
          imageId,
        }),
        method: 'POST',
        body,
        subject,
        sessionKey,
        clinicalEntryKey: entryKey,
      }),
      invalidatesTags: (result, _error, scope) =>
        result ? [projectTag(scope)] : [],
    }),
    patchProjectVote: builder.mutation<
      typeof ProjectVoteResponseSchema.static,
      ProjectImageReviewContext & { voteId: string; body: ProjectVotePatchBody }
    >({
      query: ({
        projectId,
        patientId,
        studyId,
        seriesId,
        imageId,
        voteId,
        subject,
        sessionKey,
        entryKey,
        body,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectVotePatch, {
          projectId,
          patientId,
          studyId,
          seriesId,
          imageId,
          voteId,
        }),
        method: 'PATCH',
        body,
        subject,
        sessionKey,
        clinicalEntryKey: entryKey,
      }),
      invalidatesTags: (result, _error, scope) =>
        result ? [projectTag(scope)] : [],
    }),
    bulkProjectVotes: builder.mutation<
      BulkReviewVoteResponse,
      ProjectReviewContext & { body: ProjectBulkVoteBody }
    >({
      query: ({
        projectId,
        patientId,
        studyId,
        seriesId,
        subject,
        sessionKey,
        entryKey,
        body,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectBulkVotes, {
          projectId,
          patientId,
          studyId,
          seriesId,
        }),
        method: 'POST',
        body,
        subject,
        sessionKey,
        clinicalEntryKey: entryKey,
      }),
      invalidatesTags: (result, _error, scope) =>
        result ? [projectTag(scope)] : [],
    }),
    completeProjectReview: builder.mutation<
      CompleteSeriesReviewResponse,
      ProjectReviewContext & { body: ProjectCompleteBody }
    >({
      query: ({
        projectId,
        patientId,
        studyId,
        seriesId,
        subject,
        sessionKey,
        entryKey,
        body,
      }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectCompleteReview, {
          projectId,
          patientId,
          studyId,
          seriesId,
        }),
        method: 'POST',
        body,
        subject,
        sessionKey,
        clinicalEntryKey: entryKey,
      }),
      invalidatesTags: (result, _error, scope) =>
        result ? [projectTag(scope)] : [],
    }),
    createProject: builder.mutation<
      ResearchProjectRecord,
      ProjectScope & { body: CreateBody }
    >({
      query: ({ subject, sessionKey, body }): SubjectBoundArgs => ({
        url: apiRoutes.projects,
        method: 'POST',
        body,
        subject,
        sessionKey,
      }),
      invalidatesTags: (_result, _error, scope) => [listTag(scope)],
    }),
    updateProject: builder.mutation<
      ResearchProjectRecord,
      ProjectContext & { body: UpdateBody }
    >({
      query: ({ projectId, subject, sessionKey, body }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.project, { projectId }),
        method: 'PATCH',
        body,
        subject,
        sessionKey,
      }),
      invalidatesTags: (_result, _error, scope) => [
        projectTag(scope),
        listTag(scope),
      ],
    }),
    archiveProject: builder.mutation<ResearchProjectRecord, ProjectContext>({
      query: ({ projectId, subject, sessionKey }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectArchive, { projectId }),
        method: 'POST',
        subject,
        sessionKey,
      }),
      invalidatesTags: (_result, _error, scope) => [
        projectTag(scope),
        listTag(scope),
      ],
    }),
    restoreProject: builder.mutation<ResearchProjectRecord, ProjectContext>({
      query: ({ projectId, subject, sessionKey }): SubjectBoundArgs => ({
        url: generatePath(apiRoutes.projectRestore, { projectId }),
        method: 'POST',
        subject,
        sessionKey,
      }),
      invalidatesTags: (_result, _error, scope) => [
        projectTag(scope),
        listTag(scope),
      ],
    }),
  }),
});

export const {
  useListProjectsQuery,
  useListArchivedProjectsQuery,
  useGetProjectQuery,
  useGetProjectPatientsQuery,
  useGetProjectPatientQuery,
  useGetProjectPatientStudiesQuery,
  useGetProjectStudySeriesQuery,
  useGetProjectSeriesDetailQuery,
  useCreateProjectVoteMutation,
  usePatchProjectVoteMutation,
  useBulkProjectVotesMutation,
  useCompleteProjectReviewMutation,
  useCreateProjectMutation,
  useUpdateProjectMutation,
  useArchiveProjectMutation,
  useRestoreProjectMutation,
} = projectApi;
