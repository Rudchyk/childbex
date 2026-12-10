import { Response } from 'fets';
import { apiRoutes } from '@libs/constants';
import {
  BulkReviewVoteResponseSchema,
  CompleteSeriesReviewResponseSchema,
  ProjectBulkVoteBodySchema,
  ProjectCompleteBodySchema,
  ProjectImageWriteParamsSchema,
  ProjectSeriesWriteParamsSchema,
  ProjectVoteCreateBodySchema,
  ProjectVotePatchBodySchema,
  ProjectVoteResponseSchema,
  ProjectVoteWriteParamsSchema,
  Value,
} from '@libs/schemas';
import { router } from '../apiRouter';
import { defaultResponses, unauthorizedResponse } from '../schemas/schemas';
import { getKeycloakSecurity } from '../lib/security.service';
import { getInvalidRequestError, readJsonBody } from '../lib/helpers';
import {
  requireVotePrecondition,
  runReviewAction,
} from '../lib/review.helpers';
import type { Ctx } from '../lib/types';
import { Tags } from '../lib/tags.service';
import { requireProjectClinicalReviewer } from '../../../services/project-access.service';
import {
  bulkProjectVotes,
  completeProjectSeries,
  createProjectVote,
  patchProjectVote,
} from '../../../services/project-review.service';

const tags = [Tags.PATIENTS];
const security = getKeycloakSecurity();
const responses = { ...unauthorizedResponse, ...defaultResponses };
const ownJson = <T>(value: T) =>
  Response.json(value, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' },
  });
const createdJson = <T>(value: T) =>
  Response.json(value, {
    status: 201,
    headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' },
  });

router
  .route({
    method: 'POST',
    path: apiRoutes.projectVoteCreate,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectImageWriteParamsSchema,
        json: ProjectVoteCreateBodySchema,
      },
      responses: { 201: ProjectVoteResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const body = await readJsonBody(request);
      requireVotePrecondition(body);
      if (!Value.Check(ProjectVoteCreateBodySchema, body))
        throw getInvalidRequestError();
      const { imageId, ...context } = request.params;
      return createdJson(
        await runReviewAction(() =>
          createProjectVote(ctx as Ctx, context, imageId, body)
        )
      );
    },
  })
  .route({
    method: 'PATCH',
    path: apiRoutes.projectVotePatch,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectVoteWriteParamsSchema,
        json: ProjectVotePatchBodySchema,
      },
      responses: { 200: ProjectVoteResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const body = await readJsonBody(request);
      requireVotePrecondition(body);
      if (!Value.Check(ProjectVotePatchBodySchema, body))
        throw getInvalidRequestError();
      const { imageId, voteId, ...context } = request.params;
      return ownJson(
        await runReviewAction(() =>
          patchProjectVote(ctx as Ctx, context, imageId, voteId, body)
        )
      );
    },
  })
  .route({
    method: 'POST',
    path: apiRoutes.projectBulkVotes,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectSeriesWriteParamsSchema,
        json: ProjectBulkVoteBodySchema,
      },
      responses: { 200: BulkReviewVoteResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const body = await readJsonBody(request);
      requireVotePrecondition(body);
      if (!Value.Check(ProjectBulkVoteBodySchema, body))
        throw getInvalidRequestError();
      return ownJson(
        await runReviewAction(() =>
          bulkProjectVotes(ctx as Ctx, request.params, body)
        )
      );
    },
  })
  .route({
    method: 'POST',
    path: apiRoutes.projectCompleteReview,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectSeriesWriteParamsSchema,
        json: ProjectCompleteBodySchema,
      },
      responses: { 200: CompleteSeriesReviewResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const body = await readJsonBody(request);
      if (!Value.Check(ProjectCompleteBodySchema, body))
        throw getInvalidRequestError();
      return ownJson(
        await runReviewAction(() =>
          completeProjectSeries(ctx as Ctx, request.params, body)
        )
      );
    },
  });
