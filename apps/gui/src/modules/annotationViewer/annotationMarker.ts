/**
 * Issue #81 Phase 81.3b.1 (F23): marks one annotation on the image, so that
 * an entry of the status panel and its drawing cannot be confused. A frame
 * with the entry's number over the viewer's canvases: HTML only, it takes no
 * mouse events and changes neither the drawing nor its label.
 */

/** In the pixels of the viewer's layer container. */
export interface MarkerRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const COLOUR = '#ff9800';
const PADDING = 6;

/**
 * Follows `rect` every frame (zoom, pan and resizes move the drawing) and
 * removes itself once there is none: another slice, deleted, or another load.
 */
export const markAnnotation = ({
  container,
  text,
  rect,
  onEnd,
}: {
  container: HTMLElement;
  text: string;
  rect: () => MarkerRect | null;
  onEnd: () => void;
}): (() => void) => {
  const frame = document.createElement('div');
  const label = document.createElement('span');
  frame.dataset.testid = 'annotation-marker';
  frame.setAttribute('aria-hidden', 'true');
  label.textContent = text;
  frame.append(label);
  Object.assign(frame.style, {
    position: 'absolute',
    zIndex: '10',
    pointerEvents: 'none',
    boxSizing: 'border-box',
    borderStyle: 'dashed',
    borderColor: COLOUR,
  });
  Object.assign(label.style, {
    position: 'absolute',
    left: '0',
    bottom: '100%',
    whiteSpace: 'nowrap',
    padding: '0 0.3em',
    color: '#000',
    background: COLOUR,
    fontFamily: 'sans-serif',
  });
  let request = 0;
  const end = () => {
    cancelAnimationFrame(request);
    frame.remove();
  };
  const follow = () => {
    let at: MarkerRect | null = null;
    try {
      at = rect();
    } catch {
      // A load dwv already removed.
    }
    if (!at) {
      end();
      onEnd();
      return;
    }
    // The container is in device pixels, scaled back by CSS on high-DPI screens.
    const scale = container.offsetWidth / container.getBoundingClientRect().width;
    const px = (value: number) => `${value * (Number.isFinite(scale) && scale > 0 ? scale : 1)}px`;
    Object.assign(frame.style, {
      left: `${at.x - PADDING}px`,
      top: `${at.y - PADDING}px`,
      width: `${at.width + 2 * PADDING}px`,
      height: `${at.height + 2 * PADDING}px`,
      borderWidth: px(2),
    });
    label.style.fontSize = px(13);
    request = requestAnimationFrame(follow);
  };
  container.append(frame);
  follow();
  return end;
};
