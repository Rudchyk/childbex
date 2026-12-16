import { HTTPError } from 'fets';
import { QueryTypes, Transaction, UniqueConstraintError } from 'sequelize';
import { ResearchProjectStatus } from '@libs/schemas';
import { ResearchProject } from '../db/models/ResearchProject.model';
import { sequelize } from '../db/sequelize';
import { getSecurityContentFromResponse } from '../api/v1/lib/security.service';
import type { Ctx } from '../api/v1/lib/types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const validProjectId = (id: string) => UUID.test(id);
const notFound = () =>
  new HTTPError(404, 'Not found', {}, { message: 'Not found.' });
const forbidden = () =>
  new HTTPError(403, 'Forbidden', {}, { message: 'Forbidden.' });

type Token = {
  sub?: unknown;
  realm_access?: { roles?: unknown };
  resource_access?: Record<string, { roles?: unknown } | undefined>;
};
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((role): role is string => typeof role === 'string')
    : [];

/** Only realm roles and the configured ChildBEx client are trusted. */
export const trustedProjectRoles = (
  token: Token,
  client = process.env.KEYCLOAK_CLIENT
) =>
  new Set([
    ...strings(token.realm_access?.roles),
    ...(client ? strings(token.resource_access?.[client]?.roles) : []),
  ]);

export const projectActor = (ctx: Ctx) => {
  const token = getSecurityContentFromResponse(ctx) as Token;
  if (typeof token.sub !== 'string' || !token.sub) throw forbidden();
  const roles = trustedProjectRoles(token);
  // Match the existing keycloak.protect('dashboard:admin') guard exactly.
  // A realm or unrelated-client `admin` role is not a technical admin.
  const admin = strings(token.resource_access?.dashboard?.roles).includes(
    'admin'
  );
  if (
    !admin &&
    !['user', 'doctor', 'principle'].some((role) => roles.has(role))
  ) {
    throw forbidden();
  }
  return {
    id: token.sub,
    admin,
    clinical: roles.has('doctor') || roles.has('principle'),
  };
};

export const requireProjectAdmin = (ctx: Ctx) => {
  const actor = projectActor(ctx);
  if (!actor.admin) throw forbidden();
  return actor;
};

/** A technical administrator never inherits a clinical reviewer capability. */
export const requireProjectClinicalReviewer = (ctx: Ctx) => {
  const actor = projectActor(ctx);
  if (!actor.clinical || actor.admin) throw forbidden();
  const token = getSecurityContentFromResponse(ctx) as Token & {
    name?: unknown;
    preferred_username?: unknown;
  };
  return {
    id: actor.id,
    name:
      (typeof token.name === 'string' && token.name) ||
      (typeof token.preferred_username === 'string' &&
        token.preferred_username) ||
      actor.id,
  };
};

/** One MVCC view for authorization, membership and all clinical evidence. */
export const withProjectRead = <T>(
  read: (transaction: Transaction) => Promise<T>
) =>
  sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
    async (transaction) => {
      await sequelize.query('SET TRANSACTION READ ONLY', { transaction });
      return read(transaction);
    }
  );

export const listActiveProjects = () =>
  ResearchProject.findAll({
    where: { status: ResearchProjectStatus.ACTIVE },
    order: [
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
  });

export const listArchivedProjects = () =>
  ResearchProject.findAll({
    where: { status: ResearchProjectStatus.ARCHIVED },
    order: [
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
  });

/** Ordinary archive reads never see archived projects, even with a known ID. */
export const requireActiveProject = async (
  projectId: string,
  transaction?: Transaction
) => {
  if (!validProjectId(projectId)) throw notFound();
  const project = await ResearchProject.findByPk(projectId, { transaction });
  if (!project || project.status !== ResearchProjectStatus.ACTIVE)
    throw notFound();
  return project;
};

/** Serialize short upload state commits with setProjectArchived's row update. */
export const withActiveProjectWrite = <T>(
  projectId: string,
  write: (transaction: Transaction) => Promise<T>
) =>
  sequelize.transaction(async (transaction) => {
    if (!validProjectId(projectId)) throw notFound();
    const project = await ResearchProject.findByPk(projectId, {
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!project || project.status !== ResearchProjectStatus.ACTIVE)
      throw notFound();
    return write(transaction);
  });

export const getManagedProject = async (projectId: string) => {
  if (!validProjectId(projectId)) throw notFound();
  const project = await ResearchProject.findByPk(projectId);
  if (!project) throw notFound();
  return project;
};

export const createProject = async (input: {
  slug: string;
  name: string;
  description?: string | null;
}) => {
  const name = input.name.trim();
  if (!name)
    throw new HTTPError(
      400,
      'Invalid request',
      {},
      { message: 'Name is required.' }
    );
  try {
    return await ResearchProject.create({
      slug: input.slug,
      name,
      description: input.description ?? null,
      status: ResearchProjectStatus.ACTIVE,
    });
  } catch (error) {
    if (error instanceof UniqueConstraintError) {
      throw new HTTPError(
        409,
        'Conflict',
        {},
        { message: 'Project slug or name exists.' }
      );
    }
    throw error;
  }
};

export const updateProject = async (
  projectId: string,
  input: { name?: string; description?: string | null }
) => {
  const project = await getManagedProject(projectId);
  if (input.name !== undefined && !input.name.trim()) {
    throw new HTTPError(
      400,
      'Invalid request',
      {},
      { message: 'Name is required.' }
    );
  }
  try {
    await project.update({
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
    });
    return project;
  } catch (error) {
    if (error instanceof UniqueConstraintError) {
      throw new HTTPError(
        409,
        'Conflict',
        {},
        { message: 'Project name exists.' }
      );
    }
    throw error;
  }
};

export const setProjectArchived = async (
  projectId: string,
  archived: boolean
) =>
  sequelize.transaction(async (transaction) => {
    if (!validProjectId(projectId)) throw notFound();
    // Clinical writes take the same project row lock after the freeze lock.
    const project = await ResearchProject.findByPk(projectId, {
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!project) throw notFound();
    await project.update(
      {
        status: archived
          ? ResearchProjectStatus.ARCHIVED
          : ResearchProjectStatus.ACTIVE,
      },
      { transaction }
    );
    return project;
  });

/** Membership and the complete active physical hierarchy in one query. */
export const projectSeriesChain = async (
  projectId: string,
  patientId: string,
  seriesId: string,
  transaction: Transaction
) => {
  if (![projectId, patientId, seriesId].every(validProjectId)) throw notFound();
  const [row] = await sequelize.query<{ studyId: string }>(
    `SELECT s.id AS "studyId" FROM project_series ps
     JOIN series se ON se.id = ps."seriesId"
     JOIN studies s ON s.id = se."studyId"
     JOIN patients p ON p.id = s."patientId" AND p."deletedAt" IS NULL
     JOIN research_projects rp ON rp.id = ps."projectId" AND rp.status = 'ACTIVE'
     WHERE ps."projectId" = :projectId AND se.id = :seriesId AND p.id = :patientId`,
    {
      replacements: { projectId, patientId, seriesId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  if (!row) throw notFound();
  return row;
};

export const projectImageSource = async (
  projectId: string,
  patientId: string,
  seriesId: string,
  imageId: string,
  transaction: Transaction
) => {
  if (![projectId, patientId, seriesId, imageId].every(validProjectId))
    throw notFound();
  const [row] = await sequelize.query<{ source: string }>(
    `SELECT i.source FROM patients_images i
     JOIN project_series ps ON ps."seriesId" = i."seriesId"
     JOIN research_projects rp ON rp.id = ps."projectId" AND rp.status = 'ACTIVE'
     JOIN series se ON se.id = ps."seriesId"
     JOIN studies s ON s.id = se."studyId"
     JOIN patients p ON p.id = s."patientId" AND p."deletedAt" IS NULL
     WHERE ps."projectId" = :projectId AND p.id = :patientId
       AND se.id = :seriesId AND i.id = :imageId`,
    {
      replacements: { projectId, patientId, seriesId, imageId },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  if (!row) throw notFound();
  return row.source;
};
