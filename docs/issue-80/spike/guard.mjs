// Issue #80 phase 80.1: the PROTOTYPE per-viewer label guard (spike only,
// not production code). Injected into the page as a string by spike80.mjs and
// two/e80.mjs; installs a Konva Layer `beforeDraw` listener on each draw
// layer of one dwv App and rewrites every label just before it is painted.
// Fails closed: what it cannot verify is painted "Measurement unavailable".
export const GUARD = String.raw`
window.__guard = {
  log: [],
  install(app) {
    const attach = () => {
      for (const dl of app.getDrawLayers()) {
        const kl = dl.getKonvaLayer();
        if (kl.__guard80) continue;
        kl.__guard80 = true;
        kl.on('beforeDraw', () => this.rewrite(app, dl));
        this.log.push('attached ' + dl.getId());
      }
    };
    app.addEventListener('drawlayeradd', attach);
    attach();
  },
  num(s) { const t = String(s).trim(); return /^[+]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) ? Number(t) : NaN; },
  // The uniform, valid calibration dwv must have used, or why not.
  calibration(meta) {
    const read = (tag) => {
      const v = meta[tag]?.value;
      if (v === undefined) return { state: 'absent' };
      if (!Array.isArray(v)) return { state: 'perSlice' };
      const parts = v.flatMap((x) => String(x).split('\\'));
      const nums = parts.map((x) => this.num(x));
      return { state: 'uniform', raw: v, count: parts.length, nums, valid: parts.length === 2 && nums.every((n) => Number.isFinite(n) && n > 0) };
    };
    const tags = { pixelSpacing: '00280030', imagerPixelSpacing: '00181164', nominalScannedPixelSpacing: '00182010', pixelAspectRatio: '00280034' };
    // dwv takes the first tag with two values (any values).
    for (const [name, tag] of Object.entries(tags)) {
      const r = read(tag);
      if (r.state === 'perSlice') return { ok: false, why: name + ' differs between slices' };
      if (r.state === 'uniform' && r.count === 2) {
        if (!r.valid) return { ok: false, why: name + ' invalid' };
        if (name === 'pixelSpacing') return { ok: true, kind: 'patient', x: r.nums[1], y: r.nums[0] };
        if (name === 'imagerPixelSpacing') return { ok: true, kind: 'detector', x: r.nums[1], y: r.nums[0] };
        return { ok: false, why: name + ' is not a patient calibration' };
      }
      if (r.state === 'uniform' && name === 'pixelSpacing') return { ok: false, why: 'pixelSpacing malformed multiplicity' };
    }
    return { ok: true, kind: 'pixel' };
  },
  fmt(v) { return new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false }).format(v); },
  textFor(app, dl, ann) {
    const shape = ann.mathShape;
    const kind = typeof shape?.getWorldSurface === 'function' ? 'area' : typeof shape?.getWorldLength === 'function' ? 'length' : null;
    if (!kind) return '';
    // The image the draw layer refers to (the draw layer's own data id is the annotations').
    const ref = dl.getReferenceLayerId();
    const dataId = app.getDataIds().find((id) => app.getData(id)?.image && (app.getViewLayersByDataId(id) ?? []).some((vl) => vl.getId() === ref));
    if (!dataId) return 'Measurement unavailable';
    const meta = app.getMetaData(dataId) ?? {};
    const vc = app.getViewLayersByDataId(dataId).find((vl) => vl.getId() === ref).getViewController();
    const image = app.getData(dataId)?.image;
    const uids = meta['00080018']?.value;
    const uidKnown = ann.referencedSopInstanceUID && image?.includesImageUid(ann.referencedSopInstanceUID) &&
      (Array.isArray(uids) ? uids.includes(ann.referencedSopInstanceUID) : Object.values(uids ?? {}).some((u) => Array.isArray(u) && u[0] === ann.referencedSopInstanceUID));
    const cal = this.calibration(meta);
    const sp = vc?.get2DSpacing();
    const unit = vc?.getLengthUnit();
    const q = ann.quantification?.[kind === 'length' ? 'length' : 'surface'];
    let measure = 'Measurement unavailable';
    if (uidKnown && cal.ok && sp && typeof q?.value === 'number' && Number.isFinite(q.value) && q.value >= 0) {
      const same = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));
      if (cal.kind === 'pixel' && unit === 'unit.pixel' && sp.x === 1 && sp.y === 1 && q.unit === 'unit.pixel') {
        measure = this.fmt(q.value) + (kind === 'length' ? ' px' : ' px²');
      } else if (cal.kind !== 'pixel' && unit === 'unit.mm' && same(sp.x, cal.x) && same(sp.y, cal.y) && q.unit === (kind === 'length' ? 'unit.mm' : 'unit.cm2')) {
        measure = this.fmt(q.value) + (kind === 'length' ? ' mm' : ' cm²') + (cal.kind === 'detector' ? ' (detector)' : '');
      }
    }
    // User text: never a measurement; flags removed, shown as a quoted note.
    const def = kind === 'length' ? '{length}' : '{surface}';
    const note = (ann.textExpr ?? '') === def ? '' : String(ann.textExpr ?? '').replace(/\{\w+\}/g, '').trim();
    return note ? measure + '\n“' + note + '”' : measure;
  },
  rewrite(app, dl) {
    const group = dl.getDrawController().getAnnotationGroup();
    for (const label of dl.getKonvaLayer().find('.label')) {
      const text = label.findOne('.text');
      const g = label.getParent();
      if (!text || !g) continue;
      const ann = group.find(g.id());
      let safe;
      try { safe = ann ? this.textFor(app, dl, ann) : '…'; } catch (e) { safe = 'Measurement unavailable'; }
      if (text.text() !== safe) { this.log.push({ from: text.text(), to: safe, inGroup: !!ann }); text.text(safe); }
    }
  },
};`;
