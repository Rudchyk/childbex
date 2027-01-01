import type { Sequelize } from 'sequelize';
import type { Migration } from '../apps/be/src/db/migrations';
import type { TestMigrationSelection } from '../apps/be/src/db/test/migration-registry';

export interface ScratchTarget {
  readonly admin: Sequelize;
  readonly schemas: Set<string>;
  configureApp(schema: string): () => void;
  selectMigrations(selection: TestMigrationSelection): Migration[];
  createSchema(): Promise<string>;
  connect(
    schema: string,
    options?: ConstructorParameters<typeof Sequelize>[1]
  ): Sequelize;
  bind(worker: Sequelize, schema: string): Promise<void>;
  assertPinned(worker: Sequelize, schema: string): Promise<void>;
  dropSchema(schema: string): Promise<void>;
  close(): Promise<void>;
}

export const SCRATCH: RegExp;
export function enabled(env?: NodeJS.ProcessEnv): boolean;
export function createTarget(label: string): Promise<ScratchTarget>;
