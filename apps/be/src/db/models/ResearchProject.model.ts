import { DataTypes, Model } from 'sequelize';
import { ProjectSeriesProvenance, ResearchProjectStatus } from '@libs/schemas';
import { sequelize } from '../sequelize';

/** Physical archive membership and project identity. Composite FKs and
 * no-detach rule are defined in migration 202612030000, not by Sequelize. */
export class ResearchProject extends Model {
  declare id: string;
  declare slug: string;
  declare name: string;
  declare description: string | null;
  declare status: ResearchProjectStatus;
  declare createdAt: Date;
  declare updatedAt: Date;
}

ResearchProject.init(
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
      allowNull: false,
    },
    slug: { type: DataTypes.STRING(120), allowNull: false },
    name: { type: DataTypes.STRING(200), allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: true },
    status: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: ResearchProjectStatus.ACTIVE,
    },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  },
  { sequelize, tableName: 'research_projects' }
);

export class ProjectSeries extends Model {
  declare projectId: string;
  declare seriesId: string;
  declare addedById: string | null;
  declare addedByName: string | null;
  declare addedAt: Date;
  declare provenance: ProjectSeriesProvenance;
}

ProjectSeries.init(
  {
    projectId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    seriesId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    addedById: { type: DataTypes.STRING, allowNull: true },
    addedByName: { type: DataTypes.STRING, allowNull: true },
    addedAt: { type: DataTypes.DATE, allowNull: false },
    provenance: { type: DataTypes.STRING(32), allowNull: false },
  },
  { sequelize, tableName: 'project_series', timestamps: false }
);
