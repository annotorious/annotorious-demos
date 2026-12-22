import OpenSeadragon from 'openseadragon';
import type { OpenSeadragonAnnotator } from '@annotorious/openseadragon';
import type { RuntimeImageAnnotation } from '@annotorious/core-image';
import { getScreenBounds } from './place-label';

/**
 * Autoplay (?autoplay): a scripted, hands-free run through the demo, for
 * screen recordings. A stand-in pointer takes the place of the (hidden)
 * mouse cursor. Hands off mouse and keyboard while it runs.
 */

export type ViewMode = 'map' | 'both' | 'annotations';

export interface AutoplayDeps {

  viewer: OpenSeadragon.Viewer;

  annotator: OpenSeadragonAnnotator;

  setMode(mode: ViewMode): Promise<void>;

  /** The opening view, as a viewport rectangle **/
  getCoverBounds(): OpenSeadragon.Rect | undefined;

  modeButton(mode: ViewMode): HTMLElement | undefined;

}

const ANNO = 'https://www.davidrumsey.com/luna/servlet/iiif/RUMSEY~8~1~201922~3000980/anno/';

/** The story's cast: place names around Vienna, west to east **/
const WIEN = `${ANNO}301005550`;
const MARKGRAFNEUSIEDL = `${ANNO}301005737`;
const TRAUTMANNSDORF = `${ANNO}301011060`;
const PRESSBURG = `${ANNO}301005798`;

/** Vienna to Pressburg, in image pixels: the first shot **/
const VIENNA_SHOT = { x: 23350, y: 11640, width: 3500 };

/** Close-up on Pressburg's label, for the edit **/
const PRESSBURG_SHOT = { x: 24632, y: 11799, width: 1000 };

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

const easeInOutCubic = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

const easeInOutSine = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2;

/** Runs `frame` with eased progress 0..1 on every animation frame, for `ms` **/
const tween = async (ms: number, frame: (t: number) => void, ease = easeInOutCubic) => {
  const start = performance.now();

  while (true) {
    const now = await nextFrame();
    const t = Math.min(1, (now - start) / ms);
    frame(ease(t));
    if (t >= 1) break;
  }
}

export const runAutoplay = async (deps: AutoplayDeps) => {
  const { viewer, annotator, setMode, getCoverBounds, modeButton } = deps;

  const image = viewer.world.getItemAt(0);
  if (!image) return;

  /** Camera: smooth, eased flights, independent of OpenSeadragon's springs **/

  const flyTo = (
    target: OpenSeadragon.Rect,
    ms: number,
    ease = easeInOutSine,
    onFrame?: () => void
  ) => {
    const { viewport } = viewer;

    const fromCenter = viewport.getCenter(true);
    const fromZoom = viewport.getZoom(true);

    const toCenter = target.getCenter();
    const toZoom = 1 / target.width;

    return tween(ms, t => {
      // Zoom interpolates in log space: constant perceived speed
      const zoom = Math.exp(Math.log(fromZoom) + (Math.log(toZoom) - Math.log(fromZoom)) * t);
      const center = new OpenSeadragon.Point(
        fromCenter.x + (toCenter.x - fromCenter.x) * t,
        fromCenter.y + (toCenter.y - fromCenter.y) * t);

      viewport.zoomTo(zoom, undefined, true);
      viewport.panTo(center, true);

      onFrame?.();
    }, ease);
  }

  /** A viewport rectangle showing all of `rect` (like `contain`), plus a margin **/
  const containShot = (rect: OpenSeadragon.Rect, margin = 0) => {
    const aspect = viewer.viewport.getAspectRatio();
    const center = rect.getCenter();

    let width = rect.width * (1 + margin);
    let height = rect.height * (1 + margin);

    if (width / height > aspect)
      height = width / aspect;
    else
      width = height * aspect;

    return new OpenSeadragon.Rect(center.x - width / 2, center.y - height / 2, width, height);
  }

  const imageShot = ({ x, y, width }: { x: number, y: number, width: number }) => {
    const height = width / viewer.viewport.getAspectRatio();
    return image.imageToViewportRectangle(x - width / 2, y - height / 2, width, height);
  }

  /** Pointer: an arrow cursor, in place of the hidden real one. Hotspot at the tip. **/

  const pointer = document.createElement('div');
  pointer.className = 'autoplay-pointer';
  pointer.innerHTML = `
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
      <path d="M5.5 3.2v16.1l4.1-4 2.6 6.1 2.9-1.2-2.6-6h5.8z"
        fill="#000" stroke="#fff" stroke-width="1.4" stroke-linejoin="round" />
    </svg>`;
  document.body.appendChild(pointer);

  let px = window.innerWidth * 0.55;
  let py = window.innerHeight * 0.62;

  const placePointer = () =>
    pointer.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px)`;

  placePointer();

  const movePointer = (x: number, y: number, ms: number) => {
    const fromX = px, fromY = py;
    return tween(ms, t => {
      px = fromX + (x - fromX) * t;
      py = fromY + (y - fromY) * t;
      placePointer();
    });
  }

  const showPointer = (visible: boolean) => pointer.classList.toggle('visible', visible);

  const press = (down: boolean) => pointer.classList.toggle('pressed', down);

  const click = async () => {
    press(true);
    await wait(140);
    press(false);
  }

  /** Screen positions **/

  const toScreen = (x: number, y: number) =>
    viewer.viewport.pixelFromPoint(image.imageToViewportCoordinates(x, y, true), true);

  const annotationCenter = (id: string) => {
    const annotation = annotator.store.getAnnotation(id) as RuntimeImageAnnotation | undefined;
    const bounds = annotation && getScreenBounds(annotation, viewer, image);
    return bounds
      ? { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 }
      : undefined;
  }

  const elementCenter = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  /** Editing: drags one vertex of a polygon, with the pointer on the handle **/

  const dragVertex = async (id: string, index: number, dx: number, dy: number, ms: number) => {
    const annotation = annotator.store.getAnnotation(id) as RuntimeImageAnnotation | undefined;
    if (!annotation) return;

    const geometry = annotation.target.selector.geometry as { points: [number, number][] };
    const original = geometry.points.map(p => [...p] as [number, number]);
    const vertex = original[index];
    if (!vertex) return;

    // Closed rings repeat the first point: move both copies
    const last = original.length - 1;
    const closed = original[0]![0] === original[last]![0] && original[0]![1] === original[last]![1];

    const start = toScreen(vertex[0], vertex[1]);
    await movePointer(start.x, start.y, 450);

    press(true);
    await wait(120);

    await tween(ms, t => {
      const x = vertex[0] + dx * t;
      const y = vertex[1] + dy * t;

      const points = original.map((p, i) =>
        i === index || (closed && index === 0 && i === last) ? [x, y] as [number, number] : p);

      const xs = points.map(p => p[0]), ys = points.map(p => p[1]);

      const current = annotator.store.getAnnotation(id) as RuntimeImageAnnotation;
      annotator.store.updateTarget({
        ...current.target,
        selector: {
          ...current.target.selector,
          geometry: {
            points,
            bounds: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) }
          }
        }
      } as RuntimeImageAnnotation['target']);

      const screen = toScreen(x, y);
      px = screen.x;
      py = screen.y;
      placePointer();
    });

    await wait(80);
    press(false);
  }

  /** The script **/

  // 1. Into Vienna: an eased descent
  await wait(200);
  await flyTo(imageShot(VIENNA_SHOT), 3000);
  await wait(200);

  // 2. Reading place names, west to east
  showPointer(true);
  await wait(250);

  for (const id of [WIEN, MARKGRAFNEUSIEDL, TRAUTMANNSDORF, PRESSBURG]) {
    const target = annotationCenter(id);
    if (!target) continue;

    annotator.state.hover.set(null);
    await movePointer(target.x, target.y, 600);
    annotator.state.hover.set(id);
    await wait(800);
  }

  // 3. Editing Pressburg's outline. First, closer: the pointer rides along on 
  // the label, as if zooming in at the cursor.
  await flyTo(imageShot(PRESSBURG_SHOT), 1600, easeInOutSine, () => {
    const center = annotationCenter(PRESSBURG);
    if (center) {
      px = center.x;
      py = center.y;
      placePointer();
    }
  });
  await wait(250);

  // Select, then pull out two corners
  await click();
  annotator.state.hover.set(null);
  annotator.setSelected(PRESSBURG, true);
  await wait(450);

  await dragVertex(PRESSBURG, 1, 40, -20, 750);
  await wait(150);
  await dragVertex(PRESSBURG, 2, 40, 18, 700);
  await wait(450);

  // Deselect: a click on empty map, below the label
  await movePointer(px - 60, py + 120, 450);
  await click();
  annotator.setSelected();
  await wait(300);

  // 4. Annotations only: the map gives way to its place names
  const annotationsButton = modeButton('annotations');
  if (annotationsButton) {
    const { x, y } = elementCenter(annotationsButton);
    await movePointer(x, y, 900);
    await click();
    await setMode('annotations');
  }

  await wait(600);
  showPointer(false);

  // ...and out, beyond the whole sheet: all 115,956 of them, Italy and all
  await flyTo(containShot(image.getBounds(), 0.08), 4200);
  await wait(1500);

  // 5. Back to the map, and home to the opening view
  const mapButton = modeButton('map');
  if (mapButton) {
    showPointer(true);
    const { x, y } = elementCenter(mapButton);
    await movePointer(x, y, 700);
    await click();
    await setMode('map');
    await wait(300);
    showPointer(false);
  }

  await wait(300);

  const cover = getCoverBounds();
  if (cover) await flyTo(cover, 2400);

  await wait(1000);
  pointer.remove();
}
