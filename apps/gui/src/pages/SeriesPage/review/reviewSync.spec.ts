import { act, renderHook } from '@testing-library/react';
import type { PatientSeriesResponse } from '@libs/schemas';
import { READ_TIMEOUT_MS, useCanonicalSync, type SeriesRead } from './reviewSync';

const PATIENT = 'p1';
/** A Series read (a new object each time), of patient p1 unless told. */
const series = (name: string, seriesId = 's1', imageIds = ['i1', 'i2']) =>
  ({
    name,
    patient: { id: PATIENT },
    series: { id: seriesId },
    images: imageIds.map((id) => ({ id })),
  }) as unknown as PatientSeriesResponse;
const fresh = (data: PatientSeriesResponse, startedTimeStamp: number): SeriesRead => ({
  isSuccess: true,
  isError: false,
  data,
  startedTimeStamp,
});

/** The hook with `reads` answered in order (the last one repeated). */
const setup = (shown: PatientSeriesResponse, reads: (SeriesRead | Promise<SeriesRead>)[]) => {
  const read = jest.fn(() =>
    Promise.resolve(reads.length > 1 ? (reads.shift() as SeriesRead) : reads[0])
  );
  const hook = renderHook(({ data }) => useCanonicalSync(read, data), { initialProps: { data: shown } });
  return { read, hook };
};

/**
 * The window timers created from now on (the reconciliation's own: React's
 * scheduler is not among them) that are still pending.
 */
const trackTimers = () => {
  const pending = new Set<number>();
  const setTimer = window.setTimeout.bind(window);
  const clearTimer = window.clearTimeout.bind(window);
  jest.spyOn(window, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
    const id = setTimer(() => {
      pending.delete(id);
      callback();
    }, ms);
    pending.add(id);
    return id;
  }) as unknown as typeof window.setTimeout);
  jest.spyOn(window, 'clearTimeout').mockImplementation(((id: number) => {
    pending.delete(id);
    clearTimer(id);
  }) as unknown as typeof window.clearTimeout);
  return pending;
};

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('useCanonicalSync', () => {
  it('confirms only once the review renders the read Series (its props updated)', async () => {
    const before = series('before');
    const after = series('after');
    const { hook } = setup(before, [fresh(after, 200)]);
    let confirmed = false;
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = hook.result.current.confirm(100).then((confirmation) => {
        confirmed = true;
        return confirmation;
      });
    });
    await act(async () => undefined);
    expect(confirmed).toBe(false);

    hook.rerender({ data: after });
    await act(async () => undefined);
    await expect(done).resolves.toEqual({
      patientId: PATIENT,
      seriesId: 's1',
      startedTimeStamp: 200,
      imageIds: new Set(['i1', 'i2']),
    });
  });

  it('names its review: one patient\'s Series', () => {
    const { hook } = setup(series('shown', 's7'), [fresh(series('x'), 1)]);
    expect(hook.result.current.scope).toEqual({ patientId: PATIENT, seriesId: 's7' });
  });

  it('a read of another Series never confirms this one', async () => {
    const { hook } = setup(series('shown', 's1'), [fresh(series('other', 's2'), 150)]);
    await expect(hook.result.current.confirm(100)).rejects.toThrow('another Series was read');
  });

  it('a read already shown confirms at once', async () => {
    const shown = series('shown');
    const { hook } = setup(shown, [fresh(shown, 150)]);
    await expect(hook.result.current.confirm(100)).resolves.toMatchObject({ startedTimeStamp: 150 });
  });

  it('a read started before `since` is not taken: read again', async () => {
    const shown = series('shown');
    const { hook, read } = setup(shown, [fresh(series('stale'), 50), fresh(shown, 120)]);
    await expect(hook.result.current.confirm(100)).resolves.toMatchObject({ startedTimeStamp: 120 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a read still running (not joined) is waited for, not counted', async () => {
    const shown = series('shown');
    const running: SeriesRead = { isSuccess: false, isError: false, isLoading: true };
    const { hook, read } = setup(shown, [running, running, running, running, fresh(shown, 120)]);
    await expect(hook.result.current.confirm(100)).resolves.toMatchObject({ startedTimeStamp: 120 });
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

  it('a GET that never answers: rejected in time; its late answer changes nothing', async () => {
    jest.useFakeTimers();
    let answer: (state: SeriesRead) => void = () => undefined;
    const never = new Promise<SeriesRead>((resolve) => {
      answer = resolve;
    });
    const read = jest.fn(() => never);
    const shown = series('shown');
    const hook = renderHook(() => useCanonicalSync(read, shown));
    // Timers of its own: none left once it ended.
    const timers = trackTimers();
    let outcome: unknown;
    act(() => {
      hook.result.current.confirm(100).then(
        () => (outcome = 'confirmed'),
        (error: Error) => (outcome = error.message)
      );
    });
    await act(async () => {
      jest.advanceTimersByTime(READ_TIMEOUT_MS - 1);
    });
    expect(outcome).toBeUndefined();
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(outcome).toBe('the Series could not be read in time');
    expect(read).toHaveBeenCalledTimes(1);

    // The request ends later (it is never aborted): ignored.
    await act(async () => answer(fresh(shown, 150)));
    expect(outcome).toBe('the Series could not be read in time');
    expect(timers.size).toBe(0);
  });

  it('reads still running at the deadline: rejected in time (no endless wait)', async () => {
    jest.useFakeTimers();
    const read = jest.fn(() => Promise.resolve<SeriesRead>({ isSuccess: false, isError: false, isLoading: true }));
    const hook = renderHook(() => useCanonicalSync(read, series('shown')));
    const timers = trackTimers();
    let outcome: unknown;
    act(() => {
      hook.result.current.confirm(100).catch((error: Error) => (outcome = error.message));
    });
    for (let waited = 0; waited <= READ_TIMEOUT_MS && outcome === undefined; waited += 50) {
      await act(async () => {
        jest.advanceTimersByTime(50);
      });
    }
    expect(outcome).toBe('the Series could not be read in time');
    expect(timers.size).toBe(0);
  });

  it('the review closed (unmounted) during the GET: the confirmation ends with the read', async () => {
    let answer: (state: SeriesRead) => void = () => undefined;
    const pending = new Promise<SeriesRead>((resolve) => {
      answer = resolve;
    });
    const read = jest.fn(() => pending);
    const hook = renderHook(() => useCanonicalSync(read, series('before')));
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = hook.result.current.confirm(100);
    });
    hook.unmount();
    // Nothing is shown any more; the read itself still decides.
    await act(async () => answer(fresh(series('after'), 200)));
    await expect(done).resolves.toMatchObject({ startedTimeStamp: 200 });
  });

  it('the review closed during the GET, which then fails: rejected (the vote becomes unsynced)', async () => {
    let answer: (state: SeriesRead) => void = () => undefined;
    const pending = new Promise<SeriesRead>((resolve) => {
      answer = resolve;
    });
    const hook = renderHook(() => useCanonicalSync(() => pending, series('before')));
    let failure: unknown;
    act(() => {
      hook.result.current.confirm(100).catch((error: unknown) => (failure = error));
    });
    hook.unmount();
    await act(async () => answer({ isSuccess: false, isError: true, error: { status: 503 } }));
    expect(failure).toEqual({ status: 503 });
  });

  it('never shown in time: rejects (then unsynced, not locked forever)', async () => {
    jest.useFakeTimers();
    const { hook } = setup(series('before'), [fresh(series('after'), 200)]);
    let outcome: unknown;
    act(() => {
      hook.result.current.confirm(100).catch((error: Error) => (outcome = error.message));
    });
    await act(async () => {
      // The read resolves first; then the render wait starts.
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      jest.advanceTimersByTime(5000);
    });
    expect(outcome).toBe('the refreshed votes were not shown');
  });

  it('read(since) returns a read started at or after it, without waiting for a render', async () => {
    const after = series('after');
    const { hook } = setup(series('before'), [fresh(series('stale'), 50), fresh(after, 130)]);
    await expect(hook.result.current.read(100)).resolves.toEqual({ data: after, startedTimeStamp: 130 });
  });
});
