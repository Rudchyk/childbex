/**
 * Issue #81 Phase 81.3b: downloads the files of a load so that the SHA-256 of
 * the exact bytes dwv decodes is known. dwv 0.35.1 reports neither the bytes
 * nor the response of its own requests.
 *
 * Each file is downloaded once, hashed, and kept as an immutable `Blob`; dwv
 * then loads the blobs' object URLs with its own bounded loader, so what it
 * decodes is what was hashed. At most `batchSize` requests run at a time
 * (issue #83) with the headers resolved once for the whole load, as dwv's own
 * loader does.
 *
 * A stalled file must not hold the whole load (F25; dwv's own loader has no
 * timeout): a response that stops arriving fails as that one input. A request
 * without any response may only be waiting for a connection, so it fails once
 * nothing at all arrived for that long, with everything not downloaded yet.
 */
import { sha256Hex } from '../../../modules/annotationPersistence';

export interface DownloadedInput {
  /** The requested URL. */
  readonly source: string;
  /** Object URL of the downloaded bytes (released by the caller). */
  readonly objectUrl: string;
  /** null: Web Crypto is not available, or failed. */
  readonly sha256: string | null;
}

/** A failed request, in the form of dwv's own load errors. */
export interface FailedInput {
  readonly source: string;
  readonly type: 'error' | 'abort';
  readonly error?: string;
}

export type DownloadResult = DownloadedInput | FailedInput;
export const isDownloaded = (result: DownloadResult): result is DownloadedInput =>
  'objectUrl' in result;

export interface HashedDownload {
  /** One result per URL, in their order; undefined when it was aborted. */
  readonly done: Promise<DownloadResult[] | undefined>;
  /** Stops every request and releases what was downloaded. */
  abort(): void;
}

/** Without any data for this long, a request is given up. */
export const DOWNLOAD_STALL_MS = 30_000;
const STALLED = 'Download stalled';

export const downloadHashed = ({
  urls,
  headers,
  batchSize = urls.length,
  onProgress = () => undefined,
  stallMs = DOWNLOAD_STALL_MS,
}: {
  urls: readonly string[];
  headers: Readonly<Record<string, string>>;
  batchSize?: number;
  /** Files finished so far (downloaded or failed). */
  onProgress?: (finished: number) => void;
  stallMs?: number;
}): HashedDownload => {
  let aborted = false;
  let finished = 0;
  let next = 0;
  let gaveUp = false;
  const running = new Map<XMLHttpRequest, { stalled: () => void }>();
  let silence: ReturnType<typeof setTimeout> | undefined;
  /** Something arrived: every request that still waits may go on waiting. */
  const onActivity = () => {
    clearTimeout(silence);
    // Nothing is requested while files are hashed or after the last one.
    if (aborted || gaveUp || !running.size) return;
    silence = setTimeout(() => {
      gaveUp = true;
      for (const { stalled } of [...running.values()]) stalled();
    }, stallMs);
  };
  const results: DownloadResult[] = [];

  const request = (url: string) =>
    new Promise<ArrayBuffer | FailedInput>((resolve) => {
      const xhr = new XMLHttpRequest();
      let silent: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: ArrayBuffer | FailedInput) => {
        clearTimeout(silent);
        if (!running.delete(xhr)) return;
        onActivity();
        resolve(result);
      };
      const stalled = () => {
        settle({ source: url, type: 'error', error: STALLED });
        xhr.abort();
      };
      xhr.open('GET', url, true);
      xhr.responseType = 'arraybuffer';
      for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
      xhr.onload = () =>
        settle(
          xhr.status === 200
            ? (xhr.response as ArrayBuffer)
            : { source: url, type: 'error', error: `GET ${url} ${xhr.status} (${xhr.statusText})` }
        );
      xhr.onerror = () => settle({ source: url, type: 'error' });
      xhr.ontimeout = () => settle({ source: url, type: 'error' });
      xhr.onprogress = () => {
        if (!running.has(xhr)) return;
        onActivity();
        clearTimeout(silent);
        silent = setTimeout(stalled, stallMs);
      };
      xhr.onabort = () => settle({ source: url, type: 'abort' });
      running.set(xhr, { stalled });
      if (running.size === 1) onActivity();
      xhr.send(null);
    });

  const worker = async () => {
    while (!aborted && next < urls.length) {
      const index = next++;
      const url = urls[index];
      const response: ArrayBuffer | FailedInput = gaveUp
        ? { source: url, type: 'error', error: STALLED }
        : await request(url);
      if (aborted) return;
      if ('type' in response) {
        results[index] = response;
      } else {
        // Copied first: the blob and the hash are of the same bytes.
        const blob = new Blob([response], { type: 'application/dicom' });
        const sha256 = await sha256Hex(response).catch(() => null);
        if (aborted) return;
        results[index] = { source: url, objectUrl: URL.createObjectURL(blob), sha256 };
      }
      finished += 1;
      onProgress(finished);
    }
  };

  const workers = Math.max(1, Math.min(batchSize, urls.length));
  return {
    done: Promise.all(Array.from({ length: workers }, worker)).then(() =>
      aborted ? undefined : results
    ),
    abort() {
      if (aborted) return;
      aborted = true;
      clearTimeout(silence);
      for (const xhr of [...running.keys()]) xhr.abort();
      for (const result of results)
        if (result && isDownloaded(result)) URL.revokeObjectURL(result.objectUrl);
    },
  };
};
