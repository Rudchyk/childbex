import type { Options, Sequelize } from 'sequelize';

/** Types of scripts/issue81-scratch-target.js (Issue #81 Phase 81.2d). */
export interface ScratchTarget {
  admin: Sequelize;
  schemas: string[];
  createSchema(): Promise<string>;
  pin(sequelize: Sequelize, schema: string): void;
  resetSql(schema: string): string;
  connect(schema: string, options?: Options): Sequelize;
  assertPinned(sequelize: Sequelize, schema: string): Promise<void>;
  dropSchema(schema: string): Promise<void>;
  close(): Promise<void>;
}

export const SCRATCH: RegExp;
export const IDENTITY_SQL: string;
export function enabled(env?: NodeJS.ProcessEnv): boolean;
export function checkEnvironment(env?: NodeJS.ProcessEnv): string[];
export function newSchemaName(): string;
export function resetSql(schema: string): string;
export function pin(sequelize: Sequelize, schema: string): void;
export function createTarget(env?: NodeJS.ProcessEnv): Promise<ScratchTarget>;
