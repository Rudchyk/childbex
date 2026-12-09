import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../sequelize';

/** Immutable sidecar for a finalized historical snapshot. */
export class LegacyDatasetSnapshotAttribution extends Model {
  declare snapshotId: string;
  declare projectId: string | null;
  declare disposition: 'ATTRIBUTED' | 'UNATTRIBUTED_LEGACY';
  declare reason:
    | 'PROVEN_SERIES'
    | 'EMPTY_SNAPSHOT'
    | 'UNPROVEN_SERIES'
    | 'INCONSISTENT_SERIES';
  declare evidenceSha256: string;
  declare assessedAt: Date;
}

LegacyDatasetSnapshotAttribution.init(
  {
    snapshotId: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.UUID, allowNull: true },
    disposition: { type: DataTypes.STRING(32), allowNull: false },
    reason: { type: DataTypes.STRING(32), allowNull: false },
    evidenceSha256: { type: DataTypes.CHAR(64), allowNull: false },
    assessedAt: { type: DataTypes.DATE, allowNull: false },
  },
  {
    sequelize,
    tableName: 'legacy_dataset_snapshot_attributions',
    timestamps: false,
  }
);
