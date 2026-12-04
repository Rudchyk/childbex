// Issue #82 Phase 82.2 / 82.2.1: PASS / FAIL / NOT RUN / N/A for accept.mjs
// results. dwv's window listener is checked before and after each key and
// once the overlay is closed (82.2.1).
// A case passes only on positive evidence: a missing control, a control
// that did not act, an overlay that was not open, a baseline that could not
// be restored, or an unavailable observation is never PASS.
// Usage: node check-accept.mjs <out.json> <accept-*.json>...
import { readFileSync, writeFileSync } from 'node:fs';

const [outFile, ...files] = process.argv.slice(2);
const same = (a, z) => a.rulers === z.rulers && a.rectangles === z.rectangles && a.ruler === z.ruler && a.rectangle === z.rectangle && a.barcode === z.barcode && a.crosshair === z.crosshair;
const known = (s) => s && s.barcode !== null && s.ruler !== undefined && typeof s.crosshair === 'boolean';

/** What a working shortcut does, from its control. */
const acted = (k, shape, a, z) => {
  if (k === 'Delete' || k === 'Backspace') return shape === 'rectangle' ? z.rectangles === a.rectangles - 1 : z.rulers === a.rulers - 1;
  if (k === 'Ctrl+Z') return z.rulers + z.rectangles === a.rulers + a.rectangles - 1;
  if (k === 'Ctrl+Y') return z.rulers === a.rulers + 1;
  if (k === 'Ctrl+Shift+ArrowUp') return a.barcode !== null && z.barcode === a.barcode + 1;
  if (k === 'Ctrl+Shift+ArrowDown') return a.barcode !== null && z.barcode === a.barcode - 1;
  if (k === 'Ctrl+Space' || k === 'Ctrl+Space (Ctrl up first)') return z.crosshair !== a.crosshair;
  return false;
};

const rows = [];
const add = (run, c, result, why) => rows.push({ run, case: c.name, result, why });
for (const file of files) {
  const run = JSON.parse(readFileSync(file, 'utf8'));
  const label = `DPR ${run.dpr} ${run.headed ? 'headed' : 'headless'}`;
  // A Phase 82.2.1 run (its observations are then required, never optional).
  const v8221 = run.extra?.dialogClosedListeners !== undefined;
  // A Phase 82.2.2 run: the F3 observations are required too.
  const v8222 = run.phase === '82.2.2';
  if (v8222 && !run.cases.some((x) => x.kind === 'enterRepeat')) rows.push({ run: label, case: 'vote item: Ctrl+Enter held', result: 'NOT RUN', why: 'case missing' });
  const controls = new Map();
  for (const c of run.cases.filter((x) => x.kind === 'control')) {
    const ok = c.restored && known(c.before) && known(c.after) && acted(c.key, c.shape, c.before, c.after)
      && c.before.dwvListeners === 1 && c.after.dwvListeners === 1;
    controls.set(`${c.key}|${c.shape}`, ok);
    add(label, c, ok ? 'PASS' : 'FAIL', ok ? 'the shortcut acts with nothing open' : `control did not act (restored ${c.restored})`);
  }
  const controlOk = (k, shape) => controls.get(`${k}|${shape}`) === true || (shape === undefined && [...controls].some(([id, ok]) => ok && id.startsWith(`${k}|`)));
  for (const c of run.cases) {
    const { before: a, after: z } = c;
    if (c.kind === 'control') continue;
    if (c.kind === 'isolation') {
      if (!controlOk(c.key, c.shape)) { add(label, c, 'NOT RUN', 'no passing control for this key'); continue; }
      if (!c.restored || !known(a) || !known(z)) { add(label, c, 'NOT RUN', 'baseline not restored or observation unavailable'); continue; }
      if (!a.menu) { add(label, c, 'NOT RUN', 'the menu was not open'); continue; }
      const fails = [];
      if (!same(a, z)) fails.push('drawing, geometry, slice or crosshair changed');
      if (a.dwvListeners !== 0) fails.push(`dwv listener live before the key (${a.dwvListeners})`);
      if (z.dwvListeners !== 0) fails.push(`dwv listener live after the key (${z.dwvListeners})`);
      if (c.history?.closedListeners !== 1) fails.push(`dwv listener not back once closed (${c.history?.closedListeners})`);
      if (z.votes !== a.votes) fails.push('a vote request was sent');
      if (!z.menu) fails.push('the menu closed');
      if (!c.history?.ok) fails.push('undo/redo history changed');
      add(label, c, fails.length ? 'FAIL' : 'PASS', fails.join('; ') || 'unchanged; history intact; no vote; dwv listener off');
    } else if (c.kind === 'race') {
      const ok = c.restored && known(a) && known(z) && controlOk('Delete', 'ruler') && z.menu && same(a, z) && z.votes === a.votes;
      add(label, c, ok ? 'PASS' : 'FAIL', ok ? 'the Ruler kept; menu open' : JSON.stringify({ menu: z.menu, rulers: `${a.rulers}→${z.rulers}` }));
    } else if (c.kind === 'restored') {
      const ok = c.opened && c.restored && z.rulers === a.rulers - 1;
      add(label, c, ok ? 'PASS' : 'FAIL', ok ? 'Delete acts again after the menu closed' : 'not restored');
    } else if (c.kind === 'dialog') {
      if (!controlOk(c.key)) { add(label, c, 'NOT RUN', 'no passing control'); continue; }
      const ok = c.restored && a.dialog && known(a) && known(z) && same(a, z) && a.dwvListeners === 0 && z.dwvListeners === 0 && z.votes === a.votes;
      add(label, c, ok ? 'PASS' : 'FAIL', ok ? 'unchanged; dwv listener off' : `dialog ${a.dialog}, listeners ${a.dwvListeners}, same ${same(a, z)}`);
    } else if (c.kind === 'vote') {
      const sent = c.sent ?? [];
      const ok = c.restored && a.menu && sent.length === 1 && sent[0].target === c.expectedTarget && sent[0].status >= 200 && sent[0].status < 300
        && z.rulers === a.rulers && z.rectangles === a.rectangles && z.ruler === a.ruler && z.barcode === a.barcode && !z.menu;
      add(label, c, ok ? 'PASS' : 'FAIL', ok ? `one ${sent[0].endpoint} on the slice on screen (${c.expectedTarget.slice(-4)})` : JSON.stringify(sent.map((s) => [s.endpoint, s.target?.slice(-4), s.status])));
    } else if (c.kind === 'draft') {
      const kept = c.restored && c.discardFocused && a.menu && a.comment === 'draft 82' && z.comment === 'draft 82' && z.menu
        && (!v8222 && c.afterEnter === undefined || (!!c.afterEnter && c.afterEnter.comment === 'draft 82' && c.afterEnter.menu && c.afterEnter.votes === a.votes))
        && a.dwvListeners === 0 && z.dwvListeners === 0 && z.crosshair === a.crosshair && z.votes === a.votes;
      const controlOk = c.control.comment !== null && c.control.comment !== 'draft 82' && c.control.votes === z.votes;
      add(label, c, kept && controlOk ? 'PASS' : 'FAIL', kept && controlOk ? 'draft kept on Ctrl+Space (both orders); plain Space discarded it; no vote'
        : JSON.stringify({ focused: c.discardFocused, before: a.comment, after: z.comment, menu: z.menu, control: c.control }));
    } else if (c.kind === 'enterRepeat') {
      const sent = c.control.sent ?? [];
      const held = c.restored && !!c.focused && a.menu && z.menu && z.votes === a.votes && same(a, z) && a.dwvListeners === 0 && z.dwvListeners === 0;
      const controlOk = sent.length === 1 && sent[0].status >= 200 && sent[0].status < 300 && !c.control.menu;
      add(label, c, held && controlOk ? 'PASS' : 'FAIL', held && controlOk ? `no vote while held (${c.focused}); plain Enter: one ${sent[0].endpoint}`
        : JSON.stringify({ focused: c.focused, menu: [a.menu, z.menu], votes: [a.votes, z.votes], control: sent.map((x) => [x.endpoint, x.status]) }));
    } else if (c.kind === 'focus') {
      const ok = c.restored && a.focusMode === 'true' && a.menu && a.dwvListeners === 0 && z.dwvListeners === 0 && same(a, z) && !c.afterEscape.menu && c.afterEscape.focusMode === 'true';
      add(label, c, ok ? 'PASS' : 'FAIL', ok ? 'isolated in focus mode; Escape closed the menu only' : JSON.stringify({ focus: a.focusMode, menu: a.menu, listeners: [a.dwvListeners, z.dwvListeners], escape: c.afterEscape }));
      // The browser's real Fullscreen API: headed runs only (headless Chrome
      // refuses it, and accept.mjs never emulates it).
      const fs = a.fullscreen;
      if (!run.headed) rows.push({ run: label, case: 'real fullscreen (focus mode)', result: 'N/A', why: `headless (fullscreenElement ${fs ? 'set' : 'null'})` });
      else {
        const fsOk = !!fs && fs.viewer === true && fs.menu === true && c.afterEscape.fullscreen?.viewer === true;
        rows.push({ run: label, case: 'real fullscreen (focus mode)', result: fsOk ? 'PASS' : 'FAIL', why: JSON.stringify({ withMenu: fs, afterEscape: c.afterEscape.fullscreen }) });
      }
    } else if (c.kind === 'load') {
      if (!c.openedBeforeImage.menu || c.openedBeforeImage.image) { add(label, c, 'NOT RUN', `menu ${c.openedBeforeImage.menu}, image already shown ${c.openedBeforeImage.image}`); continue; }
      const addOpen = c.events.findIndex((e) => e.op === 'add' && e.menu);
      if (addOpen === -1) { add(label, c, 'NOT RUN', 'dwv did not set up its shortcuts while the menu was open'); continue; }
      const off = c.events.slice(addOpen + 1).find((e) => e.op === 'remove');
      const ok = !!off && off.tick === c.events[addOpen].tick && (c.menuNow ? c.listenersNow === 0 : c.listenersNow === 1);
      add(label, c, ok ? 'PASS' : 'FAIL', off ? `dwv on, then off in the same task (tick ${off.tick}); now: menu ${c.menuNow}, listeners ${c.listenersNow}` : 'never switched off again');
    } else if (c.kind === 'lifecycle') {
      const l = c.life;
      const ok = l.loaded.listeners === 1 && l.noViewer1.listeners === 0 && l.noViewer1.viewers === 0 && l.publicViewer.listeners === 0
        && l.noViewer2.listeners === 0 && l.privateAgain.listeners === 1 && l.privateAgain.viewers === 1 && l.noViewer3.listeners === 0
        // 82.2.1: Clean and a reload (local files, public viewer).
        && !l.publicImportError && !l.publicReopenMissing && (!v8221 || (!!l.publicLoaded && l.publicLoaded.listeners === 1 && l.publicCleaned.listeners === 0
          && l.publicReloaded.listeners === 1 && l.publicCleanedAgain.listeners === 0));
      add(label, c, ok ? 'PASS' : 'FAIL', Object.entries(l).map(([k, v]) => `${k} ${v.viewers}/${v.listeners}`).join('; '));
    }
  }
  if (run.extra?.dialogClosedListeners !== undefined) {
    const ok = run.extra.dialogClosedListeners === 1;
    rows.push({ run: label, case: 'dialog closed: dwv listener back', result: ok ? 'PASS' : 'FAIL', why: `listeners ${run.extra.dialogClosedListeners}` });
  }
  if (run.console?.length) rows.push({ run: label, case: 'console errors', result: 'FAIL', why: run.console.join(' | ').slice(0, 300) });
}
const count = (r) => rows.filter((x) => x.result === r).length;
const summary = { pass: count('PASS'), fail: count('FAIL'), notRun: count('NOT RUN'), na: count('N/A'), total: rows.length };
writeFileSync(outFile, JSON.stringify({ summary, rows }, null, 2));
console.table(rows.map(({ run, case: name, result }) => ({ run, case: name, result })));
console.log(summary);
