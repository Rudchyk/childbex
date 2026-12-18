/**
 * Issue #81, tests only: the installed, unmodified dwv 0.35.1 in Jest.
 *
 * dwv ships an ES module that needs Konva's browser build. Jest runs neither,
 * so the published bundle is converted to CommonJS in memory (module syntax
 * only) and evaluated with Konva's browser entry. jsdom has no canvas: a 2D
 * context that draws nothing stands in for it.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';

type Dwv = typeof import('dwv');

const imageData = (width: number, height: number, value = 255) => ({
  data: new Uint8ClampedArray(width * height * 4).fill(value),
  width,
  height,
});
/** A 2D context that accepts every call and draws nothing. */
const context = (canvas: HTMLCanvasElement) => {
  // Opaque once painted or copied to: dwv checks that a pixel it just painted
  // can be read back. Empty otherwise: Konva searches its hit canvas for a shape
  // around an unknown opaque pixel, without end.
  let painted = false;
  return new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key === 'canvas') return canvas;
      if (key === 'measureText') return () => ({ width: 10 });
      if (key === 'createImageData') return (w: number, h: number) => imageData(w, h);
      if (key === 'getImageData')
        return (_x: number, _y: number, w: number, h: number) =>
          imageData(w, h, painted ? 255 : 0);
      if (key === 'fillRect' || key === 'drawImage')
        return () => {
          painted = true;
        };
      return key in target ? target[key] : () => undefined;
    },
    set: (target, key: string, value) => {
      target[key] = value;
      return true;
    },
  });
};

let cached: Dwv | undefined;

/** The real dwv module (one per test file). `requireActual`: `jest.requireActual`. */
export const loadRealDwv = (requireActual: (name: string) => unknown): Dwv => {
  if (cached) return cached;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
    return context(this);
  } as never;
  const { transformSync } = requireActual('@swc/core') as {
    transformSync: (code: string, options: object) => { code: string };
  };
  const file = join(dirname(require.resolve('dwv')), 'dwv.min.js');
  const { code } = transformSync(
    readFileSync(file, 'utf8'),
    { module: { type: 'commonjs' }, jsc: { target: 'es2022' } }
  );
  const module = { exports: {} as Dwv };
  const load = (name: string) =>
    name === 'konva'
      ? requireActual('konva/lib/index.js')
      : requireActual(name);
  new Function('require', 'module', 'exports', '__filename', code)(load, module, module.exports, file);
  cached = module.exports;
  return cached;
};
