import { act, renderHook } from '@testing-library/react';
import { runExclusive, useVotesRunning, voteKey, VoteBusyError } from './useImageVote';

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
