import { HTTPError } from 'fets';
import { requireVotePrecondition } from './review.helpers';

jest.mock('../../../services/review.service', () => {
  class ReviewError extends Error {
    readonly status: number;
    constructor(readonly code: string, message: string) {
      super(message);
      this.status = code === 'VOTE_PRECONDITION_REQUIRED' ? 428 : 400;
    }
  }
  return { ReviewError };
});
jest.mock('./security.service', () => ({ getSecurityContentFromResponse: jest.fn() }));

describe('requireVotePrecondition (issue #76)', () => {
  it('refuses a vote write without the version seen: 428 VOTE_PRECONDITION_REQUIRED', () => {
    for (const body of [{ vote: 'normal', comment: null }, { vote: 'normal', expected: null }, { imageIds: [], vote: 'normal' }]) {
      let error: unknown;
      try {
        requireVotePrecondition(body);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(HTTPError);
      expect(error).toMatchObject({ status: 428, details: { code: 'VOTE_PRECONDITION_REQUIRED' } });
    }
  });

  it('lets the body schema judge a precondition that is present (malformed: 400 later)', () => {
    for (const expected of [{ voteId: null, revision: null }, { voteId: 'x', revision: 0 }, 'anything']) {
      expect(() => requireVotePrecondition({ vote: 'normal', expected })).not.toThrow();
    }
  });
});
