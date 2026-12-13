import { generatePath } from 'react-router-dom';
import { apiRoutes } from '@libs/constants';
import {
  type CreateResearchProjectBody,
  type ResearchProjectRecord,
  type UpdateResearchProjectBody,
} from '@libs/schemas';
import { apiStore, TagTypesEnum } from './apiStore';
import type { SubjectBoundArgs } from '../../../auth/reauth';

export type ProjectScope = { subject: string; sessionKey: string };
export type ProjectContext = ProjectScope & { projectId: string };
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
  useCreateProjectMutation,
  useUpdateProjectMutation,
  useArchiveProjectMutation,
  useRestoreProjectMutation,
} = projectApi;
