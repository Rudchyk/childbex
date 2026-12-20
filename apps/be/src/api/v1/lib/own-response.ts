import { HTTPError, Response } from 'fets';
import { Value } from '@libs/schemas';
import { logger } from '../../../services/logger.service';

/**
 * Project clinical responses are per-reviewer: never stored by a shared cache.
 * A new object for every response: fets adds Content-Length to the headers
 * object it is given, so a shared one would leak one response's length into
 * the next.
 */
export const privateHeaders = (): Record<string, string> => ({
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
});

export const RESPONSE_CONTRACT_VIOLATION = 'RESPONSE_CONTRACT_VIOLATION';

/**
 * Issue #85 (Blind Review, Phase 85.2): the runtime disclosure boundary of the
 * project clinical routes. fets does not check responses, so a schema alone
 * would protect nothing. Each body is checked against its closed schema
 * (every nested object has `additionalProperties: false`) before it is sent.
 * A body that does not match, for example one carrying a peer vote, identity,
 * comment, aggregate or conflict field, is not sent: the request fails with a
 * generic 500 that contains none of it.
 *
 * The services build the bodies by explicit allow-list projection; this check
 * is the second, independent layer, not a replacement for it.
 */
type ResponseSchema = Parameters<typeof Value.Check>[0];

export const ownResponse = <T, S extends 200 | 201 = 200>(
  schema: ResponseSchema,
  value: T,
  status: S = 200 as S
): Response<T, Record<string, string>, S> => {
  if (!Value.Check(schema, value)) {
    // Paths and schema keywords only: never the values, which may be clinical.
    const problems = [...Value.Errors(schema, value)]
      .slice(0, 10)
      .map(({ path, type, message }) => ({ path, type, message }));
    logger.error(
      { code: RESPONSE_CONTRACT_VIOLATION, problems },
      'Project clinical response refused: contract violation'
    );
    throw new HTTPError(500, 'Internal Server Error', privateHeaders(), {
      message: 'Internal Server Error',
      code: RESPONSE_CONTRACT_VIOLATION,
    });
  }
  return Response.json(value, { status, headers: privateHeaders() });
};
