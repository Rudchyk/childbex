// Issue #80 verification: the built GUI (static) and a stateful mock API
// for one synthetic Series (no patient data), from the Issue #70/#77 smokes.
// Votes follow the backend's rules (review.service.ts): POST casts or
// changes the reviewer's own vote, PATCH only the reviewer's own vote (404
// otherwise; 400 when nothing changes); a missing comment is stored as null.
// Usage: node serve.mjs <distDir> <port> <fixturesRoot>
//   /__series?dir=<name>  the Series' files: <fixturesRoot>/<name>/*.dcm
//   /__files?delays=<ms,ms,...>&fail=<i,j>  per-file delay and files
//                         answered 503 (by index), until changed
//   /__trace  every API request (method, endpoint, target, status)
//   GET /__stats   POST /__reset   POST /__mode?freeze=1|forbid=1|delay=ms
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const [root, portArg, fixturesRoot] = process.argv.slice(2);
const port = Number(portArg ?? 4310);
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.txt': 'text/plain',
};
const PATIENT = '11111111-1111-4111-8111-111111111111';
const STUDY = '44444444-4444-4444-8444-444444444444';
const SERIES = '55555555-5555-4555-8555-555555555555';
const ME = 'synthetic-doctor';
const OTHER = 'synthetic-doctor-2';
let dicomDir = null;
let files = [];
let count = 0;
const imageId = (i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i + 1).padStart(12, '0')}`;
/** Per-file delays (ms) and failing files, by index. */
let fileDelays = [];
let failFiles = new Set();
// Opt-in synthetic expiry check for #83; other smoke scenarios are unchanged.
let enforceFileTokenExpiry = false;

let votes; // imageId -> reviewerId -> vote
// Every API request (file downloads included) and the script's marks: method,
// endpoint, target id, token subject, status (no tokens, synthetic ids).
let trace;
let stats;
let mode;
const reset = () => {
  votes = {};
  // Another radiologist's vote (with a comment) on instance 5: never touched.
  votes[imageId(4)] = { [OTHER]: { id: 'vote-other-5', reviewerId: OTHER, reviewerName: 'Dr Other', vote: 'abnormal', comment: 'other doctor note', revision: 1 } };
  // My saved vote with a comment on instance 7: the comment must be kept.
  votes[imageId(6)] = { [ME]: { id: 'vote-me-7', reviewerId: ME, reviewerName: 'Synthetic Doctor', vote: 'normal', comment: 'my saved note', revision: 1 } };
  stats = { files: {}, votes: [], rejected: [], other: [] };
  trace = [];
  mode = { freeze: false, forbid: false, delay: 0, delayGet: 0 };
};
reset();
let voteSeq = 0;
// Series GETs still to fail (503), armed by a saved vote (failGetsAfterVote).
let failGetsLeft = 0;

const stateOf = (list) => {
  if (!list.length) return 'NOT_REVIEWED';
  const kinds = new Set(list.map((v) => v.vote));
  if (kinds.size > 1) return 'CONFLICTED';
  return { normal: 'NORMAL', abnormal: 'ABNORMAL', uncertain: 'UNCERTAIN' }[[...kinds][0]];
};
const seriesJson = () => {
  const images = files.map((_, i) => {
    const list = Object.values(votes[imageId(i)] ?? {}).map((v) => ({
      ...v, patientImageId: imageId(i), createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
    }));
    const n = (kind) => list.filter((v) => v.vote === kind).length;
    return {
      id: imageId(i), fileUrl: `/patients/${PATIENT}/images/${imageId(i)}/file`, instanceNumber: i + 1,
      orientationGroup: 0, isBroken: false, brokenReason: null,
      reviewState: stateOf(list), reviewStateSource: list.length ? 'VOTES' : 'NONE',
      status: 'pending', isAbnormal: n('abnormal') > 0, votesCount: list.length,
      normalVotes: n('normal'), abnormalVotes: n('abnormal'), uncertainVotes: n('uncertain'),
      adminResolutionId: null, adminResolutionName: null, resolutionComment: null, resolvedAt: null,
      votes: list, implicitNormals: [],
    };
  }).reverse();
  const all = images.map((i) => i.reviewState);
  const c = (s) => all.filter((x) => x === s).length;
  return {
    patient: { id: PATIENT, slug: 'synthetic-phantom' },
    study: { id: STUDY, studyDate: '2026-01-02', studyTime: '101500' },
    series: {
      id: SERIES, studyId: STUDY, seriesNumber: 2, seriesDescription: 'SYNTHETIC AXIAL', modality: 'CT',
      imageType: null, convolutionKernel: null, sliceThickness: 2.5, imageCount: count,
      review: { total: count, broken: 0, notReviewed: c('NOT_REVIEWED'), normal: c('NORMAL'), abnormal: c('ABNORMAL'), uncertain: c('UNCERTAIN'), conflicted: c('CONFLICTED') },
      orientationCount: 1, multiFrameImageCount: 0, geometryCount: 1, geometryIncompleteCount: 0, reviewable: true,
    },
    images,
    review: { imageSetRevision: 'rev-80', completions: [] },
  };
};

const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => r(s)); });
const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(status === 204 ? '' : JSON.stringify(value));
};
const subOf = (req) => { try { return JSON.parse(Buffer.from(String(req.headers.authorization).split('.')[1], 'base64url').toString('utf8')).sub ?? null; } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/__stats') return json(res, { ...stats, state: votes, mode });
  if (p === '/__trace') return json(res, trace);
  if (p === '/__mark') { trace.push({ t: Date.now(), mark: url.searchParams.get('label') }); return json(res, { ok: true }); }
  if (p === '/__reset') { reset(); return json(res, { ok: true }); }
  if (p === '/__series') {
    const name = url.searchParams.get('dir') ?? '';
    if (!/^[\w-]+$/.test(name)) return json(res, { message: 'bad name' }, 400);
    dicomDir = join(fixturesRoot, name);
    files = (await readdir(dicomDir)).filter((f) => f.endsWith('.dcm')).sort();
    count = files.length;
    fileDelays = [];
    failFiles = new Set();
    enforceFileTokenExpiry = false;
    reset();
    return json(res, { count });
  }
  if (p === '/__files') {
    fileDelays = (url.searchParams.get('delays') ?? '').split(',').filter(Boolean).map(Number);
    failFiles = new Set((url.searchParams.get('fail') ?? '').split(',').filter(Boolean).map(Number));
    enforceFileTokenExpiry = url.searchParams.get('enforceExpiry') === '1';
    return json(res, { fileDelays, fail: [...failFiles], enforceFileTokenExpiry });
  }
  if (p === '/__mode') {
    mode = { freeze: url.searchParams.get('freeze') === '1', forbid: url.searchParams.get('forbid') === '1', delay: Number(url.searchParams.get('delay') ?? 0), delayGet: Number(url.searchParams.get('delayGet') ?? 0), unauthOnce: url.searchParams.get('unauthOnce') === '1', changeBeforeVote: url.searchParams.get('changeBeforeVote') === '1', failGetsAfterVote: Number(url.searchParams.get('failGetsAfterVote') ?? 0) };
    failGetsLeft = 0;
    return json(res, mode);
  }
  if (p.startsWith('/api/v1/')) {
    const api = p.slice('/api/v1'.length);
    {
      const target = api.match(/\/images\/([^/]+)\/(?:review-votes|file)/)?.[1] ?? api.match(/\/series\/([^/]+)$/)?.[1] ?? null;
      const endpoint = /\/file$/.test(api) ? 'file' : /review-votes\/[^/]+$/.test(api) ? 'vote:update' : /review-votes$/.test(api) ? 'vote:add' : /\/series\/[^/]+$/.test(api) ? 'series' : api;
      const entry = { t: Date.now(), method: req.method, endpoint, target, subject: subOf(req), status: null, ms: null };
      trace.push(entry);
      req.traceEntry = entry;
      res.on('finish', () => { entry.status = res.statusCode; entry.ms = Date.now() - entry.t; });
    }
    let m;
    if ((m = api.match(/^\/patients\/[^/]+\/images\/([^/]+)\/file$/))) {
      const i = files.findIndex((_, k) => imageId(k) === m[1]);
      if (i < 0) return json(res, { message: 'not found' }, 404);
      stats.files[m[1]] = (stats.files[m[1]] ?? 0) + 1;
      if (enforceFileTokenExpiry) {
        let exp;
        try {
          exp = JSON.parse(Buffer.from(String(req.headers.authorization).split('.')[1], 'base64url').toString('utf8')).exp;
        } catch { /* missing or malformed synthetic token */ }
        if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= Date.now() / 1000) {
          return json(res, { message: 'Synthetic token expired' }, 401);
        }
      }
      if (fileDelays[i]) await sleep(fileDelays[i]);
      if (failFiles.has(i)) return json(res, { message: 'Service unavailable' }, 503);
      res.writeHead(200, { 'content-type': 'application/dicom' });
      return res.end(await readFile(join(dicomDir, files[i])));
    }
    if (api === `/patients/${PATIENT}/series/${SERIES}`) {
      stats.other.push('GET series');
      if (failGetsLeft > 0) { failGetsLeft -= 1; return json(res, { message: 'Service unavailable' }, 503); }
      if (mode.delayGet) await sleep(mode.delayGet);
      return json(res, seriesJson());
    }
    if (api === `/patients/${PATIENT}`) return json(res, { id: PATIENT, name: 'Synthetic Phantom', slug: 'synthetic-phantom' });
    const post = api.match(/^\/patients\/images\/([^/]+)\/review-votes$/);
    const patch = api.match(/^\/patients\/images\/([^/]+)\/review-votes\/([^/]+)$/);
    if ((post && req.method === 'POST') || (patch && req.method === 'PATCH')) {
      const id = (post ?? patch)[1];
      const input = JSON.parse((await body(req)) || '{}');
      // The synthetic vote value, and whether a comment was sent (not its text).
      if (req.traceEntry) Object.assign(req.traceEntry, { vote: input.vote, comment: input.comment ? 'yes' : 'no' });
      const record = { method: req.method, id, voteId: patch?.[2] ?? null, body: input, at: Date.now(), authSub: subOf(req) };
      // Control: the first vote request is rejected as expired (401 retry).
      if (mode.unauthOnce) { mode.unauthOnce = false; return json(res, { message: 'Token expired' }, 401); }
      if (mode.delay) await sleep(mode.delay);
      if (mode.forbid) { stats.rejected.push({ ...record, status: 403 }); return json(res, { message: 'Forbidden: not a reviewer' }, 403); }
      if (mode.freeze) { stats.rejected.push({ ...record, status: 409 }); return json(res, { message: 'Review is frozen: a dataset snapshot is being captured.' }, 409); }
      const mine = (votes[id] ??= {});
      const comment = input.comment ?? null;
      // Another session of the reviewer changes the vote just before this
      // request is handled (issue #76 smoke).
      if (mode.changeBeforeVote) {
        mode.changeBeforeVote = false;
        mine[ME] = mine[ME]
          ? { ...mine[ME], vote: 'uncertain', comment: 'other session', revision: mine[ME].revision + 1 }
          : { id: `vote-me-${++voteSeq}`, reviewerId: ME, reviewerName: 'Synthetic Doctor', vote: 'uncertain', comment: 'other session', revision: 1 };
      }
      // As the backend (issue #76): the own vote must be the version named.
      const expected = input.expected;
      if (expected == null) { stats.rejected.push({ ...record, status: 428 }); return json(res, { message: 'The vote you saw is required.', code: 'VOTE_PRECONDITION_REQUIRED' }, 428); }
      if (patch && (!mine[ME] || mine[ME].id !== patch[2])) { stats.rejected.push({ ...record, status: 404 }); return json(res, { message: 'The vote does not exist.' }, 404); }
      const matches = expected.voteId === null
        ? !mine[ME]
        : !!mine[ME] && mine[ME].id === expected.voteId && mine[ME].revision === expected.revision && (!patch || expected.voteId === patch[2]);
      if (!matches) { stats.rejected.push({ ...record, status: 409 }); return json(res, { message: 'Your vote on this image changed since you saw it; nothing was saved.', code: 'VOTE_CONFLICT' }, 409); }
      if (patch) {
        if (mine[ME].vote === input.vote && mine[ME].comment === comment) { stats.rejected.push({ ...record, status: 400 }); return json(res, { message: 'Nothing to update.' }, 400); }
        mine[ME] = { ...mine[ME], vote: input.vote, comment, revision: mine[ME].revision + 1 };
      } else if (mine[ME]) {
        const changed = mine[ME].vote !== input.vote || mine[ME].comment !== comment;
        mine[ME] = { ...mine[ME], vote: input.vote, comment, revision: mine[ME].revision + (changed ? 1 : 0) };
      } else {
        mine[ME] = { id: `vote-me-${++voteSeq}`, reviewerId: ME, reviewerName: 'Synthetic Doctor', vote: input.vote, comment, revision: 1 };
      }
      stats.votes.push(record);
      if (mode.failGetsAfterVote) failGetsLeft = mode.failGetsAfterVote;
      return json(res, null, 204);
    }
    stats.other.push(`${req.method} ${api}`);
    return json(res, { message: 'not mocked' }, 404);
  }
  const path = normalize(decodeURIComponent(p)).replace(/^([\\/])+/, '');
  let file = join(root, path);
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(root, 'index.html');
  }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  res.end(await readFile(file));
}).listen(port, 'localhost', () => console.log(`serving ${root} on ${port}`));
