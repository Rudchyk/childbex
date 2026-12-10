// Issue #81 Phase 81.1: exploration probe (answers API questions; asserts
// nothing). Real dwv 0.35.1 in headless Chrome, synthetic DICOM only.
// Usage: node probe81.mjs <outDir> [httpPort=4391] [cdpPort=9491]
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { launch, sleep } from '../../issue-80/verify/cdp.mjs';
import { makeSeries, startServer } from './harness.mjs';

const [outArg, httpArg, cdpArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: node probe81.mjs <outDir> [httpPort] [cdpPort]');
const outDir = resolve(outArg);
const srv = await startServer(outDir, Number(httpArg ?? 4391));
const slices = [0, 1, 2].map(() => ({ ps: String.raw`0.8\0.5` }));
const urls = makeSeries(srv.fixturesDir, 'aniso', { root: '81.1', slices });
const b = await launch(outDir, { port: Number(cdpArg ?? 9491), width: 900, height: 700 });
const out = {};
try {
  await b.send('Page.navigate', { url: `${srv.base}/page/index.html` });
  await b.waitFor('window.ready === true');
  await b.evaluate(`mountViewer(${JSON.stringify(urls)})`);
  await b.waitFor(`volume().status === 'verified'`);
  out.exports = await b.evaluate(`Object.keys(dwv).sort()`);
  out.hasLine = await b.evaluate(`'Line' in dwv`);
  out.volume = await b.evaluate(`(() => { const v = volume(); return { ...v, sliceUids: [...(v.sliceUids ?? [])] }; })()`);

  // Draw a Ruler and a Rectangle with the real mouse.
  await b.evaluate(`viewer.app.setTool('Draw'); viewer.app.setToolFeatures({ shapeName: 'Ruler' }); true`);
  const box = await b.evaluate(`(() => { const r = document.getElementById('v').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
  await b.evaluate(`dwvLog.length = 0`);
  await b.drag({ x: box.x + 150, y: box.y + 150 }, { x: box.x + 300, y: box.y + 260 });
  out.logAfterRuler = await b.evaluate(`dwvLog.slice()`);
  await b.evaluate(`viewer.app.setToolFeatures({ shapeName: 'Rectangle' }); dwvLog.length = 0; true`);
  await b.drag({ x: box.x + 320, y: box.y + 320 }, { x: box.x + 420, y: box.y + 400 });
  out.logAfterRect = await b.evaluate(`dwvLog.slice()`);

  out.annotations = await b.evaluate(`(() => {
    const dl = viewer.app.getDrawLayers();
    const g = dl[0].getDrawController().getAnnotationGroup();
    return { drawLayers: dl.length, groupMetaKeys: Object.keys(g.getMeta()), list: g.getList().map((a) => ({
      trackingUid: a.trackingUid, trackingId: a.trackingId,
      ref: a.referencedSopInstanceUID, cls: a.referencedSopClassUID, frame: a.referencedFrameNumber ?? null,
      planePoints: a.planePoints ?? null, planeOrigin: a.planeOrigin?.getValues?.() ?? null,
      labelPosition: a.labelPosition ? [a.labelPosition.getX(), a.labelPosition.getY()] : null,
      colour: a.colour, textExpr: a.textExpr, ctor: a.mathShape?.constructor?.name,
      begin: [a.mathShape.getBegin().getX(), a.mathShape.getBegin().getY()],
      end: [a.mathShape.getEnd().getX(), a.mathShape.getEnd().getY()],
      quant: a.quantification, metaIds: a.getMetaConceptIds(),
      konvaPoints: dl[0].getKonvaLayer().findOne('#' + a.trackingUid)?.findOne('.shape')?.points?.() ?? null,
    })) };
  })()`);
  out.undo = await b.evaluate(`({ size: viewer.app.getStackSize(), index: viewer.app.getCurrentStackIndex() })`);

  // DICOM SR (TID 1500) round trip through the public factory.
  out.sr = await b.evaluate(`(() => {
    const f = new dwv.AnnotationGroupFactory();
    const g = viewer.app.getDrawLayers()[0].getDrawController().getAnnotationGroup();
    const els = f.toDicom(g);
    const simple = dwv.getAsSimpleElements(els);
    const back = f.create(dwv.getElementsFromJSONTags(simple));
    return {
      simpleKeys: Object.keys(simple),
      patientTagsPresent: ['PatientName', 'PatientID', 'PatientBirthDate', 'PatientSex'].filter((k) => simple[k] !== undefined),
      content: JSON.stringify(simple.ContentSequence).slice(0, 6000),
      template: JSON.stringify(simple.ContentTemplateSequence ?? null),
      back: back.getList().map((a) => ({ uid: a.trackingUid, ctor: a.mathShape?.constructor?.name,
        begin: [a.mathShape.getBegin().getX(), a.mathShape.getBegin().getY()],
        textExpr: a.textExpr, colour: a.colour, quant: a.quantification, ref: a.referencedSopInstanceUID })),
    };
  })()`);
  out.console = b.consoleLog;
} finally {
  writeFileSync(resolve(outDir, 'probe.json'), JSON.stringify(out, null, 1));
  b.close();
  srv.close();
}
console.log('written', resolve(outDir, 'probe.json'));
process.exit(0);
