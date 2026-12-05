// Compact table of spike results. Usage: node summarize.mjs <result.json> [...]
import { readFileSync } from 'node:fs';

const short = (s) => (s == null ? '—' : String(s).replace(/\n/g, ' ⏎ ').slice(0, 70));
const dlg = (d) => (d ? short(d.value ?? `UNAVAILABLE: ${d.unavailable}`) : 'no dialog');
for (const file of process.argv.slice(2)) {
  const { results } = JSON.parse(readFileSync(file, 'utf8'));
  console.log(`\n### ${file}`);
  for (const r of Object.values(results)) {
    const painted = (r.painted ?? []).map((p) => p.text);
    const previewMm = (r.painted ?? []).filter((p) => p.phase.startsWith('draw') && / mm|cm²|pixels/.test(p.text)).length;
    console.log(JSON.stringify({
      case: r.name,
      error: r.error ? short(r.error) : undefined,
      loaded: r.loaded,
      toolbar: r.ui?.toolbar, loadErr: short(r.ui?.loadErrors ?? r.ui?.stateError ?? r.ui?.incomplete ?? r.ui?.metaErrors),
      metaPS: r.meta?.ps, inst: r.meta?.instance,
      dwvSpacing: r.ruler?.dwv?.spacing2D, unit: r.ruler?.dwv?.lengthUnit,
      ruler: r.ruler && `${+r.ruler.dx.toFixed(3)}x${+r.ruler.dy.toFixed(3)} canvas=${short(r.ruler.labelText)} q=${r.ruler.ann?.quant?.length?.value?.toFixed?.(4)} ${r.ruler.ann?.quant?.length?.unit}`,
      rect: r.rect && `${+r.rect.w.toFixed(3)}x${+r.rect.h.toFixed(3)} canvas=${short(r.rect.labelText)} q=${r.rect.ann?.quant?.surface?.value?.toFixed?.(4)} ${r.rect.ann?.quant?.surface?.unit}`,
      rulerDialog: dlg(r.rulerDialog), rectDialog: dlg(r.rectDialog),
      dialogCal: short(r.rulerDialog?.calibration),
      slice2: r.slice2Ruler && `uid…${r.slice2Ruler.ann?.uid?.slice(-6)} slice=${r.slice2Ruler.dwv?.slice} canvas=${short(r.slice2Ruler.labelText)} dialog=${dlg(r.slice2Dialog)}`,
      previewPaintsWithUnit: previewMm,
      uniquePainted: [...new Set(painted)].length,
    }));
  }
}
