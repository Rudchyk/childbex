import { HTTPError, registerFormats } from 'fets';
import { Value, ValueErrorType } from '@libs/schemas';
import { logger } from './logger.service';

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

/** Validation errors counted per refusal; the log reports at most this many. */
export const MAX_COUNTED_CONTRACT_ERRORS = 100;

// The closed schemas use string formats (uuid, date-time); register them here
// too, so the check means the same thing wherever it runs (idempotent; the
// router registers the same set).
registerFormats();

type ResponseSchema = Parameters<typeof Value.Check>[0];

/**
 * Issue #85 (Blind Review, Phase 85.2): the runtime disclosure boundary of the
 * project clinical responses. fets does not check responses, so a schema alone
 * would protect nothing. Each body is checked against its closed schema
 * (every nested object has `additionalProperties: false`). A body that does
 * not match, for example one carrying a peer vote, identity, comment,
 * aggregate or conflict field, is refused with a generic 500 that contains
 * none of it.
 *
 * The log carries static diagnostics only: the code, the TypeBox error kinds
 * (names of a fixed enum) and a bounded count. Never values, paths or
 * validator messages: a path holds payload property names, which a faulty
 * projection could fill with clinical data or reviewer identities.
 *
 * Clinical mutations call this inside their transaction, before it commits,
 * so a refused response leaves no committed change behind (QA-85.2-04).
 * The services build the bodies by explicit allow-list projection; this check
 * is the second, independent layer, not a replacement for it.
 */
export const assertResponseContract = <T>(
  schema: ResponseSchema,
  value: T
): T => {
  if (Value.Check(schema, value)) return value;
  const kinds = new Set<string>();
  let errorCount = 0;
  for (const error of Value.Errors(schema, value)) {
    errorCount += 1;
    kinds.add(ValueErrorType[error.type] ?? 'Unknown');
    if (errorCount >= MAX_COUNTED_CONTRACT_ERRORS) break;
  }
  logger.error(
    {
      code: RESPONSE_CONTRACT_VIOLATION,
      errorTypes: [...kinds].sort(),
      errorCount,
      errorCountCapped: errorCount >= MAX_COUNTED_CONTRACT_ERRORS,
    },
    'Project clinical response refused: contract violation'
  );
  throw new HTTPError(500, 'Internal Server Error', privateHeaders(), {
    message: 'Internal Server Error',
    code: RESPONSE_CONTRACT_VIOLATION,
  });
};
