/**
 * Issue #85 QA-85.2-03: the response-contract refusal logs static diagnostics
 * only (code, fixed TypeBox error kinds, bounded count), never payload values,
 * property names, paths or validator messages.
 */
import { HTTPError } from 'fets';
import { ProjectVoteResponseSchema } from '@libs/schemas';
import { logger } from './logger.service';
import {
  assertResponseContract,
  MAX_COUNTED_CONTRACT_ERRORS,
  RESPONSE_CONTRACT_VIOLATION,
} from './response-contract';

jest.mock('./logger.service', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

const VALID = {
  id: '85858585-8585-4585-8585-000000000007',
  vote: 'abnormal',
  comment: 'own comment',
  revision: 1,
};
const SENSITIVE = /MRN-85|sub-peer-85|PEER-COMMENT-85|Patient-Name-85/;

const refusal = (value: unknown) => {
  try {
    assertResponseContract(ProjectVoteResponseSchema, value);
  } catch (error) {
    return error as HTTPError;
  }
  throw new Error('not refused');
};

describe('assertResponseContract (Issue #85)', () => {
  beforeEach(() => jest.resetAllMocks());

  it('returns a matching body unchanged and logs nothing', () => {
    expect(assertResponseContract(ProjectVoteResponseSchema, VALID)).toBe(
      VALID
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('refuses sensitive property names and values with a generic 500 and static log fields', () => {
    const error = refusal({
      ...VALID,
      vote: 'PEER-COMMENT-85',
      'Synthetic-Patient-MRN-85': 'Synthetic-Patient-Name-85',
      'sub-peer-85': { reviewerName: 'PEER-COMMENT-85' },
    });
    expect(error).toBeInstanceOf(HTTPError);
    expect(error.status).toBe(500);
    expect(error.details).toEqual({
      message: 'Internal Server Error',
      code: RESPONSE_CONTRACT_VIOLATION,
    });
    expect(JSON.stringify(error)).not.toMatch(SENSITIVE);
    expect(error.message).not.toMatch(SENSITIVE);
    const calls = (logger.error as jest.Mock).mock.calls;
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toMatch(SENSITIVE);
    expect(calls[0][0]).toEqual({
      code: RESPONSE_CONTRACT_VIOLATION,
      errorTypes: expect.arrayContaining(['ObjectAdditionalProperties']),
      errorCount: expect.any(Number),
      errorCountCapped: false,
    });
    // Only names of the fixed TypeBox ValueErrorType enum.
    for (const kind of calls[0][0].errorTypes)
      expect(kind).toMatch(/^[A-Z][A-Za-z]+$/);
  });

  it('bounds the counted errors', () => {
    const flood = Object.fromEntries(
      Array.from({ length: 5 * MAX_COUNTED_CONTRACT_ERRORS }, (_, n) => [
        `Synthetic-Patient-MRN-85-${n}`,
        n,
      ])
    );
    refusal({ ...VALID, ...flood });
    const [[fields]] = (logger.error as jest.Mock).mock.calls;
    expect(fields.errorCount).toBe(MAX_COUNTED_CONTRACT_ERRORS);
    expect(fields.errorCountCapped).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(SENSITIVE);
  });
});
