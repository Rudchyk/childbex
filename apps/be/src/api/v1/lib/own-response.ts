import { Response } from 'fets';
import { Value } from '@libs/schemas';
import {
  assertResponseContract,
  privateHeaders,
} from '../../../services/response-contract';

export {
  privateHeaders,
  RESPONSE_CONTRACT_VIOLATION,
} from '../../../services/response-contract';

type ResponseSchema = Parameters<typeof Value.Check>[0];

/**
 * Issue #85 (Blind Review, Phase 85.2): sends a project clinical body only if
 * it matches its closed schema (see assertResponseContract), with private,
 * per-reviewer cache headers.
 *
 * Reads are checked here. Clinical mutations are checked again here, but
 * their binding check runs inside the service transaction, before commit: a
 * mutation response is never refused after its change has been committed.
 */
export const ownResponse = <T, S extends 200 | 201 = 200>(
  schema: ResponseSchema,
  value: T,
  status: S = 200 as S
): Response<T, Record<string, string>, S> =>
  Response.json(assertResponseContract(schema, value), {
    status,
    headers: privateHeaders(),
  });
