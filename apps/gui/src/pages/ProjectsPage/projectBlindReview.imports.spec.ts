/**
 * Issue #85 (Blind Review) Phase 85.2: the project clinical GUI does not reach
 * any legacy peer-disclosure code. Follows every relative import (and the
 * `@libs/*` boundary is left alone: shared schemas and constants only)
 * transitively from the project clinical pages and checks that none of the
 * legacy review components that show other reviewers' votes, names, comments,
 * progress, aggregates or conflict states is part of the graph, and that no
 * legacy API hook (patients, hierarchy, votes, resolutions) is imported.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../..');
const ENTRIES = [
  'pages/ProjectsPage/ProjectClinicalPages.tsx',
  'pages/ProjectsPage/ProjectReviewViewer.tsx',
  'pages/ProjectsPage/ProjectReadOnlyViewer.tsx',
  'pages/ProjectsPage/ProjectsPage.tsx',
];
/** Legacy modules that disclose peer review evidence (85.1 audit §4.1). */
const FORBIDDEN = [
  'pages/SeriesPage/review/PatientImageVotes.tsx',
  'pages/SeriesPage/review/PatientImageVote.tsx',
  'pages/SeriesPage/review/PatientImageReview.tsx',
  'pages/SeriesPage/review/ReviewProgress.tsx',
  'pages/SeriesPage/review/reviewerProgress.ts',
  'pages/SeriesPage/review/SeriesSliceList.tsx',
  'pages/SeriesPage/review/SliceReviewFilter.tsx',
  'pages/SeriesPage/review/aggregateReview.ts',
  'pages/SeriesPage/review/ReviewContextMenu.tsx',
  'pages/SeriesPage/review/reviewOpinions.ts',
  'pages/SeriesPage/review/BulkReviewActions.tsx',
  'pages/SeriesPage/review/useImageVote.ts',
  'pages/SeriesPage/review/reviewSync.ts',
  'pages/SeriesPage/review/reviewDrafts.ts',
  'pages/SeriesPage/SeriesPage.tsx',
  'pages/hierarchy/ReviewSummaryChips.tsx',
];
/**
 * The only names project files may import from the legacy API store module,
 * directly or through its barrel: base URL, the store itself (projectApi
 * injects its endpoints; AuthProvider resets every cache on an identity
 * change, #114) and tag names. No legacy query or mutation hook.
 */
const API_STORE = new Set([
  'store/apis/lib/apiStore.ts',
  'store/apis/index.ts',
]);
const API_STORE_ALLOWED = new Set(['apiBaseUrl', 'apiStore', 'TagTypesEnum']);

const resolve = (from: string, specifier: string) => {
  const base = path.resolve(path.dirname(path.join(SRC, from)), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate) && /\.tsx?$/.test(candidate))
      return path.relative(SRC, candidate).split(path.sep).join('/');
  }
  throw new Error(`Cannot resolve ${specifier} from ${from}`);
};
const IMPORT =
  /(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*'([^']+)'|import\(\s*'([^']+)'\s*\)|import\s+'([^']+)'/g;

const graph = () => {
  const seen = new Set<string>();
  const apiStoreNames = new Map<string, string[]>();
  const queue = [...ENTRIES];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(path.join(SRC, file), 'utf8');
    for (const match of source.matchAll(IMPORT)) {
      const specifier = match[3] ?? match[4] ?? match[5];
      // Packages, @libs/* and non-code assets (CSS, images) are outside the graph.
      if (
        !specifier.startsWith('.') ||
        /\.(css|scss|svg|png|jpe?g|json)$/.test(specifier)
      )
        continue;
      const target = resolve(file, specifier);
      if (API_STORE.has(target) && !API_STORE.has(file)) {
        const names = (match[2] ?? '')
          .replace(/[{}]/g, '')
          .split(',')
          .map((name) =>
            name
              .replace(/^\s*type\s+/, '')
              .split(/\s+as\s+/)[0]
              .trim()
          )
          .filter(Boolean);
        apiStoreNames.set(file, [...(apiStoreNames.get(file) ?? []), ...names]);
      }
      queue.push(target);
    }
  }
  return { seen, apiStoreNames };
};

describe('Issue #85 project clinical GUI import boundary', () => {
  const { seen, apiStoreNames } = graph();

  it('follows the real graph (sanity)', () => {
    expect(seen.has('pages/ProjectsPage/ProjectReviewViewer.tsx')).toBe(true);
    expect(seen.has('store/apis/lib/projectApi.ts')).toBe(true);
    // Shared, peer-free helpers are reachable and allowed.
    expect(seen.has('pages/SeriesPage/review/ReviewSidePanel.tsx')).toBe(true);
    expect(seen.size).toBeGreaterThan(15);
  });

  it('reaches none of the legacy peer-disclosure components', () => {
    for (const file of FORBIDDEN)
      expect(existsSync(path.join(SRC, file))).toBe(true);
    expect(FORBIDDEN.filter((file) => seen.has(file))).toEqual([]);
  });

  it('imports no legacy API hook from the API store', () => {
    expect(apiStoreNames.size).toBeGreaterThan(0);
    for (const [file, names] of apiStoreNames) {
      expect({
        file,
        names: names.filter((name) => !API_STORE_ALLOWED.has(name)),
      }).toEqual({ file, names: [] });
    }
    expect(
      apiStoreNames.get('pages/ProjectsPage/ProjectReviewViewer.tsx')
    ).toEqual(['apiBaseUrl']);
    expect(
      apiStoreNames.get('pages/ProjectsPage/ProjectReadOnlyViewer.tsx')
    ).toEqual(['apiBaseUrl']);
  });
});
