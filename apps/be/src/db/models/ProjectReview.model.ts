import { DataTypes, Model } from 'sequelize';
import {
  PatientImageReviewVoteTypes,
  ReviewResolutionLabel,
  ReviewState,
  ReviewStateSource,
} from '@libs/schemas';
import { sequelize } from '../sequelize';

/** Project-scoped clinical tables. Database composite FKs enforce project
 * membership and physical Series ownership; Sequelize cannot express them. */
const imageKey = {
  projectId: { type: DataTypes.UUID, allowNull: false },
  seriesId: { type: DataTypes.UUID, allowNull: false },
  patientImageId: { type: DataTypes.UUID, allowNull: false },
};
const uuidId = {
  type: DataTypes.UUID,
  defaultValue: DataTypes.UUIDV4,
  primaryKey: true,
  allowNull: false,
};
const reviewer = {
  reviewerId: { type: DataTypes.STRING, allowNull: false },
  reviewerName: { type: DataTypes.STRING, allowNull: false },
};

export class ProjectImageReviewVote extends Model {
  declare id: string;
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
  declare reviewerId: string;
  declare reviewerName: string;
  declare vote: PatientImageReviewVoteTypes;
  declare comment: string | null;
  declare revision: number;
  declare createdAt: Date;
  declare updatedAt: Date;
}
ProjectImageReviewVote.init(
  {
    id: uuidId,
    ...imageKey,
    ...reviewer,
    vote: { type: DataTypes.STRING(16), allowNull: false },
    comment: { type: DataTypes.TEXT, allowNull: true },
    revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  },
  { sequelize, tableName: 'project_image_review_votes' }
);

export class ProjectImageReviewVoteEvent extends Model {
  declare id: string;
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
  declare reviewerId: string;
  declare reviewerName: string;
  declare action: 'cast' | 'changed';
  declare previousVote: PatientImageReviewVoteTypes | null;
  declare newVote: PatientImageReviewVoteTypes;
  declare previousComment: string | null;
  declare newComment: string | null;
  declare createdAt: Date;
}
ProjectImageReviewVoteEvent.init(
  {
    id: uuidId,
    ...imageKey,
    ...reviewer,
    action: { type: DataTypes.STRING(16), allowNull: false },
    previousVote: { type: DataTypes.STRING(16), allowNull: true },
    newVote: { type: DataTypes.STRING(16), allowNull: false },
    previousComment: { type: DataTypes.TEXT, allowNull: true },
    newComment: { type: DataTypes.TEXT, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false },
  },
  {
    sequelize,
    tableName: 'project_image_review_vote_events',
    timestamps: false,
  }
);

export class ProjectSeriesReviewCompletion extends Model {
  declare id: string;
  declare projectId: string;
  declare seriesId: string;
  declare reviewerId: string;
  declare reviewerName: string;
  declare imageIds: string[];
  declare imageCount: number;
  declare imageSetHash: string;
  declare completedAt: Date;
  declare clinicalOrder: string | null;
}
ProjectSeriesReviewCompletion.init(
  {
    id: uuidId,
    projectId: { type: DataTypes.UUID, allowNull: false },
    seriesId: { type: DataTypes.UUID, allowNull: false },
    ...reviewer,
    imageIds: { type: DataTypes.ARRAY(DataTypes.UUID), allowNull: false },
    imageCount: { type: DataTypes.INTEGER, allowNull: false },
    imageSetHash: { type: DataTypes.CHAR(64), allowNull: false },
    completedAt: { type: DataTypes.DATE, allowNull: false },
    clinicalOrder: {
      type: DataTypes.BIGINT,
      allowNull: true,
      defaultValue: sequelize.literal(
        "nextval('project_series_review_completion_order_seq')"
      ),
    },
  },
  {
    sequelize,
    tableName: 'project_series_review_completions',
    timestamps: false,
  }
);

/** One immutable FK-backed reference for each imageIds entry of a Series
 * completion. Created by the database trigger, never by clinical services. */
export class ProjectSeriesCompletionImage extends Model {
  declare completionId: string;
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
}
ProjectSeriesCompletionImage.init(
  {
    completionId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.UUID, allowNull: false },
    seriesId: { type: DataTypes.UUID, allowNull: false },
    patientImageId: {
      type: DataTypes.UUID,
      primaryKey: true,
      allowNull: false,
    },
  },
  {
    sequelize,
    tableName: 'project_series_completion_images',
    timestamps: false,
  }
);

export class ProjectImageReviewCompletion extends Model {
  declare id: string;
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
  declare runId: string;
  declare legacyScopeClusterId: string | null;
  declare scopeSeriesId: string | null;
  declare completedById: string;
  declare completedByName: string;
  declare createdAt: Date;
}
ProjectImageReviewCompletion.init(
  {
    id: uuidId,
    ...imageKey,
    runId: { type: DataTypes.UUID, allowNull: false },
    legacyScopeClusterId: { type: DataTypes.UUID, allowNull: true },
    scopeSeriesId: { type: DataTypes.UUID, allowNull: true },
    completedById: { type: DataTypes.STRING, allowNull: false },
    completedByName: { type: DataTypes.STRING, allowNull: false },
    createdAt: { type: DataTypes.DATE, allowNull: false },
  },
  {
    sequelize,
    tableName: 'project_image_review_completions',
    timestamps: false,
  }
);

export class ProjectImageReviewResolution extends Model {
  declare id: string;
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
  declare label: ReviewResolutionLabel | null;
  declare origin: 'admin' | 'legacy_confirmed' | 'legacy_unlabeled';
  declare resolverId: string | null;
  declare resolverName: string | null;
  declare comment: string | null;
  declare legacyResolvedAt: Date | null;
  declare confirmedByName: string | null;
  declare createdAt: Date;
  declare supersededAt: Date | null;
  declare supersededById: string | null;
  declare supersededByName: string | null;
}
ProjectImageReviewResolution.init(
  {
    id: uuidId,
    ...imageKey,
    label: { type: DataTypes.STRING(16), allowNull: true },
    origin: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'admin',
    },
    resolverId: { type: DataTypes.STRING, allowNull: true },
    resolverName: { type: DataTypes.STRING, allowNull: true },
    comment: { type: DataTypes.TEXT, allowNull: true },
    legacyResolvedAt: { type: DataTypes.DATE, allowNull: true },
    confirmedByName: { type: DataTypes.STRING, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    supersededAt: { type: DataTypes.DATE, allowNull: true },
    supersededById: { type: DataTypes.STRING, allowNull: true },
    supersededByName: { type: DataTypes.STRING, allowNull: true },
  },
  {
    sequelize,
    tableName: 'project_image_review_resolutions',
    timestamps: false,
  }
);

export class ProjectImageReviewState extends Model {
  declare projectId: string;
  declare seriesId: string;
  declare patientImageId: string;
  declare reviewState: ReviewState;
  declare reviewStateSource: ReviewStateSource;
  declare votesCount: number;
  declare normalVotes: number;
  declare abnormalVotes: number;
  declare uncertainVotes: number;
  declare implicitNormals: number;
  declare updatedAt: Date;
}
ProjectImageReviewState.init(
  {
    projectId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    seriesId: { type: DataTypes.UUID, allowNull: false },
    patientImageId: {
      type: DataTypes.UUID,
      primaryKey: true,
      allowNull: false,
    },
    reviewState: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: ReviewState.NOT_REVIEWED,
    },
    reviewStateSource: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: ReviewStateSource.NONE,
    },
    votesCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    normalVotes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    abnormalVotes: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    uncertainVotes: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    implicitNormals: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  },
  { sequelize, tableName: 'project_image_review_states', timestamps: false }
);
