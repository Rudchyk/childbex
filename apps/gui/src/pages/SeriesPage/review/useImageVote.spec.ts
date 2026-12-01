import { act, renderHook } from '@testing-library/react';
import {
  reconcile,
  resetVoteLocksForTests,
  resyncVotes,
  runExclusive,
  useVotesRunning,
  useVotesUnsynced,
  voteKey,
  VoteBusyError,
} from './useImageVote';
import type { VoteSync } from './reviewSync';

jest.mock('../../../store/apis', () => ({}));
jest.mock('../../../auth/useAuth', () => ({}));

const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('vote operations: one at a time per reviewer and image', () => {
  it('refuses a second operation of the same reviewer on the same image', async () => {
    const first = deferred();
    const running = runExclusive([voteKey('sub-a', 'i1')], () => first.promise);
    const task = jest.fn(async () => undefined);
    await expect(runExclusive([voteKey('sub-a', 'i1')], task)).rejects.toBeInstanceOf(VoteBusyError);
    expect(task).not.toHaveBeenCalled();
    first.resolve();
    await running;
    // Free again once it ended.
    await expect(runExclusive([voteKey('sub-a', 'i1')], async () => 'ok')).resolves.toBe('ok');
  });

  it('never blocks another reviewer, nor another image', async () => {
    const first = deferred();
    const running = runExclusive([voteKey('sub-a', 'i1')], () => first.promise);
    await expect(runExclusive([voteKey('sub-b', 'i1')], async () => 'b')).resolves.toBe('b');
    await expect(runExclusive([voteKey('sub-a', 'i2')], async () => 'i2')).resolves.toBe('i2');
    first.resolve();
    await running;
  });

  it('a bulk vote takes all its images or none', async () => {
    const first = deferred();
    const running = runExclusive([voteKey('sub-a', 'i2')], () => first.promise);
    const bulk = jest.fn(async () => undefined);
    await expect(
      runExclusive(['i1', 'i2', 'i3'].map((id) => voteKey('sub-a', id)), bulk)
    ).rejects.toBeInstanceOf(VoteBusyError);
    expect(bulk).not.toHaveBeenCalled();
    // Nothing of the refused bulk vote is held.
    await expect(runExclusive([voteKey('sub-a', 'i1')], async () => 'ok')).resolves.toBe('ok');
    first.resolve();
    await running;
  });

  it('released when the operation fails', async () => {
    await expect(
      runExclusive([voteKey('sub-a', 'i1')], async () => {
        throw new Error('403');
      })
    ).rejects.toThrow('403');
    await expect(runExclusive([voteKey('sub-a', 'i1')], async () => 'ok')).resolves.toBe('ok');
  });

  it('renders whether an operation runs on its images', async () => {
    const { result } = renderHook(() => useVotesRunning([voteKey('sub-a', 'i1'), voteKey('sub-a', 'i2')]));
    const other = renderHook(() => useVotesRunning([voteKey('sub-b', 'i1')]));
    expect(result.current).toBe(false);
    const first = deferred();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = runExclusive([voteKey('sub-a', 'i2')], () => first.promise);
    });
    expect(result.current).toBe(true);
    expect(other.result.current).toBe(false);
    await act(async () => {
      first.resolve();
      await running;
    });
    expect(result.current).toBe(false);
  });
});

describe('unsynced votes: cleared only by a read of their own Series, for their reviewer', () => {
  const NOW = 1_000;
  /** A review of `seriesId`: its read fails, or confirms `imageIds` (started at `started`). */
  const review = (seriesId: string, outcome: { fails: true } | { imageIds: string[]; started?: number }): VoteSync => ({
    scope: { patientId: 'p1', seriesId },
    read: jest.fn(),
    confirm: jest.fn(async () => {
      if ('fails' in outcome) throw new Error('503');
      return {
        patientId: 'p1',
        seriesId,
        startedTimeStamp: outcome.started ?? NOW + 100,
        imageIds: new Set(outcome.imageIds),
      };
    }),
  });
  /** `reviewer`'s saved vote on `imageId` whose read-back failed. */
  const leaveUnsynced = (reviewer: string, imageId: string, seriesId: string) =>
    runExclusive([voteKey(reviewer, imageId)], () =>
      reconcile(reviewer, [imageId], NOW, review(seriesId, { fails: true }))
    );
  /** Reads a hook once (unmounted at once: no later updates). */
  const readOnce = (hook: () => boolean) => {
    const { result, unmount } = renderHook(hook);
    const value = result.current;
    unmount();
    return value;
  };
  const unsynced = (reviewer: string, imageId: string) =>
    readOnce(() => useVotesUnsynced([voteKey(reviewer, imageId)]));
  const locked = (reviewer: string, imageId: string) =>
    readOnce(() => useVotesRunning([voteKey(reviewer, imageId)]));

  beforeEach(() => resetVoteLocksForTests());

  it('a confirmed read clears its reviewer\'s votes in that Series on images it shows; nothing else', async () => {
    await leaveUnsynced('me', 'a1', 'A'); // covered
    await leaveUnsynced('me', 'a9', 'A'); // not in the read
    await leaveUnsynced('me', 'b1', 'B'); // another Series
    await leaveUnsynced('other', 'a1', 'A'); // another reviewer
    // A running operation (another vote being saved).
    const running = deferred();
    const pending = runExclusive([voteKey('me', 'a3')], () => running.promise);

    // My vote on a2 is saved and confirmed by a read of A showing a1..a3.
    await expect(
      runExclusive([voteKey('me', 'a2')], () =>
        reconcile('me', ['a2'], NOW, review('A', { imageIds: ['a1', 'a2', 'a3'] }))
      )
    ).resolves.toEqual({ synced: true });

    expect(unsynced('me', 'a1')).toBe(false);
    expect(locked('me', 'a2')).toBe(false);
    expect(unsynced('me', 'a9')).toBe(true);
    expect(unsynced('me', 'b1')).toBe(true);
    expect(unsynced('other', 'a1')).toBe(true);
    expect(locked('me', 'a3')).toBe(true);
    expect(unsynced('me', 'a3')).toBe(false);
    running.resolve();
    await pending;
  });

  it('a read started before the vote never clears it', async () => {
    await leaveUnsynced('me', 'a1', 'A');
    await runExclusive([voteKey('me', 'a2')], () =>
      reconcile('me', ['a2'], NOW, review('A', { imageIds: ['a1', 'a2'], started: NOW - 1 }))
    );
    expect(unsynced('me', 'a1')).toBe(true);
  });

  it('Read again with another Series\' review reads nothing and changes nothing', async () => {
    await leaveUnsynced('me', 'a1', 'A');
    const other = review('B', { imageIds: ['a1'] });
    await resyncVotes('me', ['a1'], other);
    expect(other.confirm).not.toHaveBeenCalled();
    expect(unsynced('me', 'a1')).toBe(true);
  });

  it('Read again with the review shown now: one read, the vote synced; failing again keeps it unsynced', async () => {
    await leaveUnsynced('me', 'a1', 'A');
    const failing = review('A', { fails: true });
    await expect(resyncVotes('me', ['a1'], failing)).rejects.toThrow('503');
    expect(unsynced('me', 'a1')).toBe(true);

    const shown = review('A', { imageIds: ['a1', 'a2'] });
    await resyncVotes('me', ['a1'], shown);
    expect(shown.confirm).toHaveBeenCalledTimes(1);
    expect(shown.confirm).toHaveBeenCalledWith(NOW);
    expect(locked('me', 'a1')).toBe(false);
  });

  it('Read again of a Series no longer showing the image: stays unsynced', async () => {
    await leaveUnsynced('me', 'a1', 'A');
    await resyncVotes('me', ['a1'], review('A', { imageIds: ['a2'] }));
    expect(unsynced('me', 'a1')).toBe(true);
  });

  it('without a review (sync null) nothing is read and nothing changes', async () => {
    await leaveUnsynced('me', 'a1', 'A');
    await resyncVotes('me', ['a1'], null);
    expect(unsynced('me', 'a1')).toBe(true);
  });
});
