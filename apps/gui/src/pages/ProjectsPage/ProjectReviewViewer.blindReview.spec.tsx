/**
 * Issue #85 (Blind Review) Phase 85.2: the real ProjectReviewViewer (with the
 * real DicomViewer and dwv 0.35.1, synthetic DICOM) renders only the caller's
 * own review data. The same own state is rendered with exactly the
 * allow-listed Series detail and with peer clinical fields added to every
 * object of it. Slice list, review status, counters, colours/classes,
 * tooltips, accessibility labels, the own comment and the completion
 * indicator must be identical, and no peer marker may appear.
 */
import '../../modules/annotationViewer/testing/browserParts';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import * as dwv from 'dwv';
import { PatientImageReviewVoteTypes } from '@libs/schemas';
import { createViewerHarness } from '../../modules/annotationViewer/testing/viewerHarness';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';
import {
  canonicalDom,
  PEER_MARKERS,
  withPeerEvidence,
} from './testing/blindReviewTesting';

jest.mock('dwv', () =>
  jest
    .requireActual('../../modules/annotationViewer/testing/realDwv')
    .loadRealDwv(jest.requireActual)
);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Own state: an explicit Abnormal vote with a comment, an implicit Normal, a current completion. */
const ownState = (detail: ProjectSeriesDetail): ProjectSeriesDetail => ({
  ...detail,
  series: { ...detail.series, ownVotedCount: 1, ownCompletionCurrent: true },
  images: detail.images.map((image, index) => ({
    ...image,
    ownVote:
      index === 0
        ? {
            id: image.id,
            vote: PatientImageReviewVoteTypes.ABNORMAL,
            comment: 'Own synthetic comment',
            revision: 2,
          }
        : null,
    ownImplicitNormal: index > 0,
  })),
  ownCompletion: {
    id: detail.images[1].id,
    completedAt: '2026-01-01T10:00:00.000Z',
    imageSetRevision: detail.currentImageSetRevision,
    current: true,
  },
});

/** Renders one harness with the given detail and returns what the user perceives. */
const perceive = async (tainted: boolean) => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const h = await createViewerHarness({ dwv });
  const own = ownState(h.first.detail);
  h.first.detail = tainted ? withPeerEvidence(own) : own;
  try {
    render(h.ui);
    await waitFor(
      () =>
        expect(
          (
            screen.getByRole('button', {
              name: 'Ruler (length)',
              hidden: true,
            }) as HTMLButtonElement
          ).disabled
        ).toBe(false),
      { timeout: 6000 }
    );
    await waitFor(
      () =>
        expect(
          screen.getAllByText(/Your vote: Abnormal/).length
        ).toBeGreaterThan(0),
      {
        timeout: 6000,
      }
    );
    // Harness identifiers are random per instance: label them by order of appearance.
    const ids = new Map<string, string>();
    const dom = canonicalDom(document.body).replace(UUID, (value) => {
      if (!ids.has(value.toLowerCase()))
        ids.set(value.toLowerCase(), `uuid${ids.size + 1}`);
      return ids.get(value.toLowerCase()) as string;
    });
    const comment =
      (screen.queryByLabelText('Your comment') as HTMLTextAreaElement | null)
        ?.value ?? null;
    return { dom, comment };
  } finally {
    cleanup();
    h.dispose();
    jest.restoreAllMocks();
  }
};

/** Fails with the first difference and its context instead of two whole documents. */
const expectSameDom = (actual: string, expected: string) => {
  if (actual === expected) return;
  let at = 0;
  while (actual[at] === expected[at]) at += 1;
  const around = (text: string) => text.slice(Math.max(0, at - 300), at + 300);
  throw new Error(
    `DOM differs at ${at}:\n--- clean\n${around(
      expected
    )}\n--- with peer evidence\n${around(actual)}`
  );
};

describe('Issue #85 ProjectReviewViewer renders own data only', () => {
  it('perceives the same Viewer with and without peer evidence in the Series detail', async () => {
    const clean = await perceive(false);
    const tainted = await perceive(true);
    expectSameDom(tainted.dom, clean.dom);
    expect(tainted.comment).toBe(clean.comment);
    for (const marker of PEER_MARKERS)
      expect(tainted.dom).not.toContain(marker);
    expect(tainted.dom).not.toMatch(/conflict/i);
    // The legitimate own indicators are there.
    expect(clean.dom).toMatch(/Your vote: Abnormal/);
    expect(clean.dom).toMatch(/1 own votes/);
  });
});
