// Issue #82 Phase 82.1: classifies probe.mjs results.
// Usage: node summarize.mjs <probe-*.json>...
//   CONTROL  menu closed: the key must change the drawing or the slice
//            (shows the shortcut is live and the probe can see it).
//   LEAK     an overlay is open and the key changed the drawing or slice.
//   ISOLATED an overlay is open and nothing changed.
//   INVALID  the case cannot show either: no overlay open before the key,
//            not exactly one ruler (Ctrl+Y: none), or that key's control
//            failed in the same run.
import { readFileSync } from 'node:fs';

const changed = (a, b) => a.rulers !== b.rulers || a.line !== b.line || a.barcode !== b.barcode;
const keyOf = (name) => name.split(': ').at(-1);
const rows = [];
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, 'utf8'));
  const label = `DPR ${run.dpr}${run.headed ? ' headed' : ' headless'}`;
  const controls = new Map();
  for (const c of run.cases) {
    if (!c.before) continue;
    const k = keyOf(c.name);
    let result;
    if (c.name.startsWith('C0')) {
      result = changed(c.before, c.after) ? 'CONTROL ok' : 'CONTROL FAILED';
      controls.set(k, result === 'CONTROL ok');
    } else if (c.name.startsWith('C4')) {
      // Menu closed again: Delete must work (shortcuts restored).
      result = changed(c.before, c.after) ? 'RESTORED' : 'NOT RESTORED';
    } else {
      const overlay = c.before.menu || c.before.dialog;
      const rulersOk = k === 'Ctrl+Y' ? c.before.rulers === 0 : c.before.rulers === 1;
      const controlKey = k === 'Ctrl+Y' || k === 'Backspace' || k === 'Ctrl+ArrowUp' ? null : k.split(', ')[0];
      const controlOk = controlKey === null || controls.get(controlKey) !== false;
      // C3 opens the menu with the key in flight: the menu is only after.
      const opened = c.name.startsWith('C3') ? c.after.menu : overlay;
      if (!opened || !rulersOk || !controlOk) result = 'INVALID';
      else result = changed(c.before, c.after) ? 'LEAK' : 'ISOLATED';
    }
    rows.push({ run: label, case: c.name, result, rulers: `${c.before.rulers}→${c.after.rulers}`, slice: `${c.before.barcode}→${c.after.barcode}`, menu: `${+c.before.menu}→${+c.after.menu}`, dialog: `${+c.before.dialog}→${+c.after.dialog}`, dwvListeners: `${c.before.listeners.capture}→${c.after.listeners.capture}` });
  }
  const l = run.listeners;
  rows.push({ run: label, case: 'C6 lifecycle (viewers/capture listeners)', result: ['beforeUnmount', 'noViewer1', 'publicViewer', 'noViewer2', 'privateAgain'].map((k) => `${k} ${l[k].viewers}/${l[k].capture}`).join('; ') });
}
console.table(rows);
