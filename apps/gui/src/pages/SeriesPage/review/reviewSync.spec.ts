import { act, renderHook } from '@testing-library/react';
import type { PatientSeriesResponse } from '@libs/schemas';
import { useCanonicalSync, type SeriesRead } from './reviewSync';

const series = (name: string) => ({ name }) as unknown as PatientSeriesResponse;
const fresh = (data: PatientSeriesResponse, startedTimeStamp: number): SeriesRead => ({
  isSuccess: true,
  isError: false,
  data,
  startedTimeStamp,
});

/** The hook with `reads` answered in order (the last one repeated). */
const setup = (shown: PatientSeriesResponse, reads: SeriesRead[]) => {
  const read = jest.fn(() => Promise.resolve(reads.length > 1 ? (reads.shift() as SeriesRead) : reads[0]));
  const hook = renderHook(({ data }) => useCanonicalSync(read, data), { initialProps: { data: shown } });
  return { read, hook };
};

describe('useCanonicalSync', () => {
  it('confirms only once the review renders the read Series (its props updated)', async () => {
    const before = series('before');
    const after = series('after');
    const { hook } = setup(before, [fresh(after, 200)]);
    let confirmed = false;
    let done: Promise<number> = Promise.resolve(0);
    act(() => {
      done = hook.result.current.confirm(100).then((started: number) => {
        confirmed = true;
        return started;
      });
    });
    await act(async () => undefined);
    expect(confirmed).toBe(false);

    hook.rerender({ data: after });
    await act(async () => undefined);
    await expect(done).resolves.toBe(200);
    expect(confirmed).toBe(true);
  });

  it('a read already shown confirms at once', async () => {
    const shown = series('shown');
    const { hook } = setup(shown, [fresh(shown, 150)]);
    await expect(hook.result.current.confirm(100)).resolves.toBe(150);
  });

  it('a read started before `since` is not taken: read again', async () => {
    const shown = series('shown');
    const { hook, read } = setup(shown, [fresh(series('stale'), 50), fresh(shown, 120)]);
    await expect(hook.result.current.confirm(100)).resolves.toBe(120);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a read still running (not joined) is waited for, not counted', async () => {
    const shown = series('shown');
    const running: SeriesRead = { isSuccess: false, isError: false, isLoading: true };
    const { hook, read } = setup(shown, [running, running, running, running, fresh(shown, 120)]);
    await expect(hook.result.current.confirm(100)).resolves.toBe(120);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it('gives up after a few finished reads from before `since`', async () => {
    const { hook, read } = setup(series('shown'), [fresh(series('stale'), 50)]);
    await expect(hook.result.current.confirm(100)).rejects.toThrow('the Series could not be read again');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('a failed read rejects at once (no retry)', async () => {
    const { hook, read } = setup(series('shown'), [
      { isSuccess: false, isError: true, error: { status: 503 } },
    ]);
    await expect(hook.result.current.confirm(100)).rejects.toEqual({ status: 503 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the review closed (unmounted) ends a pending confirmation', async () => {
    const { hook } = setup(series('before'), [fresh(series('after'), 200)]);
    let done: Promise<number> = Promise.resolve(0);
    act(() => {
      done = hook.result.current.confirm(100);
    });
    await act(async () => undefined);
    hook.unmount();
    await expect(done).resolves.toBe(200);
  });

  it('never shown in time: rejects (then unsynced, not locked forever)', async () => {
    jest.useFakeTimers();
    try {
      const { hook } = setup(series('before'), [fresh(series('after'), 200)]);
      let done: Promise<number> = Promise.resolve(0);
      act(() => {
        done = hook.result.current.confirm(100);
      });
      const outcome = expect(done).rejects.toThrow('the refreshed votes were not shown');
      await act(async () => {
        // The read resolves first; then the render wait starts.
        for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
        jest.advanceTimersByTime(5000);
      });
      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });

  it('read(since) returns a read started at or after it, without waiting for a render', async () => {
    const after = series('after');
    const { hook } = setup(series('before'), [fresh(series('stale'), 50), fresh(after, 130)]);
    await expect(hook.result.current.read(100)).resolves.toEqual({ data: after, startedTimeStamp: 130 });
  });
});
