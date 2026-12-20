import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../sequelize';

export type ProjectImportState =
  | 'PENDING'
  | 'HASH_BOUND'
  | 'COMMITTED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'REJECTED';
export type ProjectImportTargetKind = 'NEW' | 'EXISTING';
export type ProjectImportDisposition =
  | 'CREATED'
  | 'REUSED_ALREADY_MEMBER'
  | 'REUSED_MEMBERSHIP_ADDED';

export interface ProjectImportAttributes {
  uploadId: string;
  sessionVersion: 3;
  storageId: string;
  projectId: string;
  actorId: string;
  actorName: string;
  targetKind: ProjectImportTargetKind;
  patientId: string;
  newPatientName: string | null;
  newPatientSlug: string | null;
  newPatientNotes: string | null;
  declaredSize: number;
  archiveExtension: string;
  archiveSha256: string | null;
  state: ProjectImportState;
  receiptImportedImages: number | null;
  receiptReusedImages: number | null;
  receiptSeriesCount: number | null;
  receiptBrokenImages: number | null;
  receiptSkippedFiles: number | null;
  archiveStorageKey: string | null;
  createdAt: Date;
  expiresAt: Date;
  hashBoundAt: Date | null;
  committedAt: Date | null;
  closedAt: Date | null;
}

export type ProjectImportCreationAttributes = Pick<
  ProjectImportAttributes,
  | 'uploadId'
  | 'sessionVersion'
  | 'storageId'
  | 'projectId'
  | 'actorId'
  | 'actorName'
  | 'targetKind'
  | 'patientId'
  | 'newPatientName'
  | 'newPatientSlug'
  | 'newPatientNotes'
  | 'declaredSize'
  | 'archiveExtension'
  | 'state'
  | 'expiresAt'
>;

export class ProjectImport
  extends Model<ProjectImportAttributes, ProjectImportCreationAttributes>
  implements ProjectImportAttributes
{
  declare uploadId: string;
  declare sessionVersion: 3;
  declare storageId: string;
  declare projectId: string;
  declare actorId: string;
  declare actorName: string;
  declare targetKind: ProjectImportTargetKind;
  declare patientId: string;
  declare newPatientName: string | null;
  declare newPatientSlug: string | null;
  declare newPatientNotes: string | null;
  declare declaredSize: number;
  declare archiveExtension: string;
  declare archiveSha256: string | null;
  declare state: ProjectImportState;
  declare receiptImportedImages: number | null;
  declare receiptReusedImages: number | null;
  declare receiptSeriesCount: number | null;
  declare receiptBrokenImages: number | null;
  declare receiptSkippedFiles: number | null;
  declare archiveStorageKey: string | null;
  declare createdAt: Date;
  declare expiresAt: Date;
  declare hashBoundAt: Date | null;
  declare committedAt: Date | null;
  declare closedAt: Date | null;
}

ProjectImport.init(
  {
    uploadId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    sessionVersion: { type: DataTypes.SMALLINT, allowNull: false },
    storageId: { type: DataTypes.UUID, allowNull: false },
    projectId: { type: DataTypes.UUID, allowNull: false },
    actorId: { type: DataTypes.STRING, allowNull: false },
    actorName: { type: DataTypes.STRING, allowNull: false },
    targetKind: { type: DataTypes.STRING(8), allowNull: false },
    patientId: { type: DataTypes.UUID, allowNull: false },
    newPatientName: { type: DataTypes.STRING, allowNull: true },
    newPatientSlug: { type: DataTypes.STRING, allowNull: true },
    newPatientNotes: { type: DataTypes.TEXT, allowNull: true },
    declaredSize: { type: DataTypes.BIGINT, allowNull: false },
    archiveExtension: { type: DataTypes.STRING(8), allowNull: false },
    archiveSha256: { type: DataTypes.CHAR(64), allowNull: true },
    state: { type: DataTypes.STRING(16), allowNull: false },
    receiptImportedImages: { type: DataTypes.INTEGER, allowNull: true },
    receiptReusedImages: { type: DataTypes.INTEGER, allowNull: true },
    receiptSeriesCount: { type: DataTypes.INTEGER, allowNull: true },
    receiptBrokenImages: { type: DataTypes.INTEGER, allowNull: true },
    receiptSkippedFiles: { type: DataTypes.INTEGER, allowNull: true },
    archiveStorageKey: { type: DataTypes.TEXT, allowNull: true },
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    expiresAt: { type: DataTypes.DATE, allowNull: false },
    hashBoundAt: { type: DataTypes.DATE, allowNull: true },
    committedAt: { type: DataTypes.DATE, allowNull: true },
    closedAt: { type: DataTypes.DATE, allowNull: true },
  },
  { sequelize, tableName: 'project_imports', timestamps: false }
);

export interface ProjectImportSeriesAttributes {
  uploadId: string;
  seriesId: string;
  disposition: ProjectImportDisposition;
  provenance: 'initial' | 'archive_add' | null;
  createdAt: Date;
}

export type ProjectImportSeriesCreationAttributes =
  | {
      uploadId: string;
      seriesId: string;
      disposition: 'CREATED';
      provenance: 'initial';
    }
  | {
      uploadId: string;
      seriesId: string;
      disposition: 'REUSED_MEMBERSHIP_ADDED';
      provenance: 'archive_add';
    }
  | {
      uploadId: string;
      seriesId: string;
      disposition: 'REUSED_ALREADY_MEMBER';
      provenance: null;
    };

export class ProjectImportSeries
  extends Model<
    ProjectImportSeriesAttributes,
    ProjectImportSeriesCreationAttributes
  >
  implements ProjectImportSeriesAttributes
{
  declare uploadId: string;
  declare seriesId: string;
  declare disposition: ProjectImportDisposition;
  declare provenance: 'initial' | 'archive_add' | null;
  declare createdAt: Date;
}

ProjectImportSeries.init(
  {
    uploadId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    seriesId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    disposition: { type: DataTypes.STRING(32), allowNull: false },
    provenance: { type: DataTypes.STRING(32), allowNull: true },
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
  },
  { sequelize, tableName: 'project_import_series', timestamps: false }
);
