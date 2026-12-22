import OpenSeadragon from 'openseadragon';
import { Origin, type DrawingStyle } from '@annotorious/core';
import { createOpenSeadragonAnnotator } from '@annotorious/openseadragon';
import { mountBroadcastSync } from '@annotorious/plugin-broadcast-sync';
import type { RuntimeImageAnnotation } from '@annotorious/core-image';
import { loadDataset } from './load-dataset';
import { getScreenBounds, getTranscription, placeTooltip } from './place-label';
import { runAutoplay, type ViewMode } from './autoplay';

// All UI text is set in italic (style.css)
import '@fontsource/cormorant/400-italic.css';
import '@fontsource/cormorant/500-italic.css';
import '@fontsource/cormorant/600-italic.css';
import '@fontsource/jost/300.css';
import '@fontsource/jost/400.css';
import '@annotorious/openseadragon/style.css';
import './style.css';

const IMAGE = 'https://www.davidrumsey.com/luna/servlet/iiif/RUMSEY~8~1~201922~3000980/info.json';

const DATA_URL = `${import.meta.env.BASE_URL}data/`;

// Neon pink. Defined once, in style.css (--accent): shared by CSS and the 
// annotation styles.
const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '255, 46, 160';
const ACCENT = `rgb(${accent})` as `rgb(${number}, ${number}, ${number})`;

/** Every annotation, bright: shown only during the reveal **/
// Fill only, no outlines

const REVEAL_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 0.75,
  strokeOpacity: 0
};

const HOVER_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 0.6,
  strokeOpacity: 0
};

/**
 * "Map & annotations" and "Annotations only" share one style. They differ
 * only in the annotation layer's CSS opacity (LAYER_OPACITY), so switching
 * between them is a pure CSS crossfade, without a restyle.
 */
const SHOWN_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 0.75,
  strokeOpacity: 0
};

/** Hover while annotations are shown: brighter than the rest **/
const SHOWN_HOVER_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 1,
  strokeOpacity: 0
};

/** Annotations are there, but invisible, until hovered **/
const HIDDEN_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 0,
  strokeOpacity: 0
};

/** Selected: outline only, a faint fill, so the label underneath stays legible **/
const SELECTED_STYLE: DrawingStyle = {
  fill: ACCENT,
  fillOpacity: 0.06,
  stroke: ACCENT,
  strokeOpacity: 1,
  strokeWidth: 1.5
};

/** ?autoplay: a scripted, hands-free run, for screen recordings (see autoplay.ts) **/
const AUTOPLAY = new URLSearchParams(location.search).has('autoplay');

/** Autoplay paces the loading counter, however fast the data arrives **/
const AUTOPLAY_COUNT_DURATION = 2200;

/** ...moves on from the hint by itself **/
const AUTOPLAY_HINT_DURATION = 2600;

/** ...and pulses faster (normally: --pulse-duration in style.css) **/
const AUTOPLAY_PULSE_DURATION = '3200ms';

if (AUTOPLAY) {
  document.body.classList.add('autoplay');
  document.documentElement.style.setProperty('--pulse-duration', AUTOPLAY_PULSE_DURATION);
}

const element = <T extends HTMLElement>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (!found)
    throw new Error(`Missing element: ${selector}`);
  return found;
}

const veil = element<HTMLDivElement>('#veil');
const progress = element<HTMLDivElement>('#progress');
const progressFill = element<HTMLDivElement>('#progress .fill');
const progressCount = element<HTMLParagraphElement>('#progress .count');
const count = element<HTMLSpanElement>('#count');
const label = element<HTMLDivElement>('#label');
const viewMode = element<HTMLDivElement>('#view-mode');

/** Show the page once styles and fonts are ready (max. 1.5s), so nothing flashes **/
Promise.race([
  Promise.all([
    document.fonts.load('italic 500 18px Cormorant'),
    document.fonts.load('300 15px Jost')
  ]),
  new Promise(resolve => setTimeout(resolve, 1500))
]).finally(() => {
  // Two frames: the browser has applied the stylesheet without transitions 
  // before they're switched back on
  requestAnimationFrame(() => requestAnimationFrame(() => 
    document.body.classList.add('loaded')));
});

const viewer = OpenSeadragon({
  element: element<HTMLDivElement>('#viewer'),
  tileSources: IMAGE,
  showNavigationControl: false,
  minZoomImageRatio: 0.5,
  maxZoomPixelRatio: 3,
  visibilityRatio: 0.5,
  animationTime: 1,
  gestureSettingsMouse: { clickToZoom: false },
  gestureSettingsTouch: { clickToZoom: false }
});

const annotator = createOpenSeadragonAnnotator(viewer, {
  // Drawing is on by default, in drag mode, and disables mouse navigation:
  // in this demo, users only edit existing annotations
  drawingEnabled: false,
  style: REVEAL_STYLE
});

/**
 * The annotator renders through deck.gl, into a div it appends to the viewer
 * canvas (the only div there holding a <canvas>). The reveal animates that 
 * element's CSS opacity: no re-render per frame. 
 */
const annotationLayer = Array.from(viewer.canvas.children)
  .find(el => el instanceof HTMLDivElement && el.querySelector(':scope > canvas')) as HTMLDivElement | undefined;

if (annotationLayer)
  annotationLayer.style.opacity = '0';

/** OpenSeadragon draws the map into a <canvas> directly inside the viewer canvas **/
const mapLayer = viewer.canvas.querySelector<HTMLCanvasElement>(':scope > canvas');

/** Loading counter **/

// Dot as thousands separator: 115.956
const formatCount = (n: number) => n.toLocaleString('de-DE');

let shownCount = 0;
let targetCount = 0;
let totalCount = 0;
let counting = false;
let countStarted: number | undefined;

const tickCounter = () => {
  countStarted ??= performance.now();

  // Ease toward the target, but always advance, so the last digits don't crawl
  const step = Math.max(1, Math.round((targetCount - shownCount) * 0.12));
  shownCount = Math.min(targetCount, shownCount + step);

  if (AUTOPLAY && totalCount > 0) {
    const elapsed = (performance.now() - countStarted) / AUTOPLAY_COUNT_DURATION;
    shownCount = Math.min(shownCount, Math.ceil(totalCount * Math.min(1, elapsed)));
  }

  count.textContent = formatCount(shownCount);

  if (totalCount > 0)
    progressFill.style.transform = `scaleX(${(shownCount / totalCount).toFixed(4)})`;

  if (shownCount < targetCount) {
    requestAnimationFrame(tickCounter);
  } else {
    counting = false;
  }
}

const countTo = (n: number) => {
  targetCount = Math.max(targetCount, n);
  if (!counting && shownCount < targetCount) {
    counting = true;
    requestAnimationFrame(tickCounter);
  }
}

const counted = () => new Promise<void>(resolve => {
  const check = () => shownCount >= targetCount ? resolve() : requestAnimationFrame(check);
  check();
});

/** Reveal **/

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Mask fade-out (see #veil.lifted in style.css): the pulse starts right after **/
const VEIL_FADE = 700;

/** Keys that count as "moving on". Others (modifiers, Cmd-Tab, …) don't. **/
const START_KEYS = new Set([
  'Enter', ' ', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', '+', '-', '='
]);

/** Loaded: the hint replaces the progress on the mask, until the user acts **/
const showHint = () => new Promise<void>(resolve => {
  veil.classList.add('ready');

  const done = (event: Event) => {
    if (event instanceof KeyboardEvent && !START_KEYS.has(event.key))
      return;

    window.removeEventListener('pointerdown', done, true);
    window.removeEventListener('wheel', done, true);
    window.removeEventListener('keydown', done, true);
    resolve();
  }

  if (AUTOPLAY) {
    window.setTimeout(resolve, AUTOPLAY_HINT_DURATION);
    return;
  }

  // Ignore input during the cross-fade, so a stray click doesn't skip the hint unread
  window.setTimeout(() => {
    window.addEventListener('pointerdown', done, { capture: true, passive: true });
    window.addEventListener('wheel', done, { capture: true, passive: true });
    window.addEventListener('keydown', done, { capture: true, passive: true });
  }, 900);
});

/**
 * No wheel zoom until the pulse starts fading out: the user stays in the 
 * moment. Captured on the viewer's container, before OpenSeadragon sees it.
 */
let wheelLocked = true;

viewer.element.addEventListener('wheel', event => {
  if (wheelLocked) {
    event.preventDefault();
    event.stopPropagation();
  }
}, { capture: true, passive: false });

const reveal = async () => {
  veil.classList.add('lifted');
  document.body.classList.add('revealed');

  if (annotationLayer) {
    await wait(VEIL_FADE);

    // CSS animations (style.css): a single pulse
    const ended = new Promise(resolve => 
      annotationLayer.addEventListener('animationend', resolve, { once: true }));

    // The map dims in step: a crossfade between map and annotations, and back
    mapLayer?.classList.add('dimming');
    annotationLayer.classList.add('revealing');

    // Zoom is back as soon as the pulse starts fading out (48% in, see 
    // @keyframes reveal in style.css)
    const duration = parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue('--pulse-duration')) || 4600;

    window.setTimeout(() => wheelLocked = false, duration * 0.48);

    await ended;

    // Without the animation, the layer falls back to its inline opacity: 0
    annotationLayer.classList.remove('revealing');
    mapLayer?.classList.remove('dimming');
  }

  // One restyle, while the layer is invisible. Wait for deck.gl to draw the 
  // new style before making the layer visible again, so nothing flashes.
  applyStyle(mode);

  await nextFrame();
  await nextFrame();

  if (annotationLayer)
    annotationLayer.style.opacity = String(layerOpacity(mode));

  // In case there was no pulse
  wheelLocked = false;
}

/** View mode: map only, map & annotations, annotations only **/

let mode: ViewMode = 'map';

/** Crossfade duration, matching the map's opacity transition in style.css **/
const FADE = 600;

/**
 * Effective fill opacity = layer opacity x SHOWN_STYLE.fillOpacity:
 * 0.35 over the map, 0.75 on black.
 */
const LAYER_OPACITY: Record<Exclude<ViewMode, 'map'>, number> = {
  both: 0.35 / 0.75,
  annotations: 1
};

/**
 * "Map only" keeps the layer fully opaque, with transparent annotations,
 * so that hovered ones still show.
 */
const layerOpacity = (m: ViewMode) => m === 'map' ? 1 : LAYER_OPACITY[m];

/** The style deck.gl currently renders: 'hidden' (map only) or 'shown' **/
let styled: 'hidden' | 'shown' = 'hidden';

const applyStyle = (m: ViewMode) => {
  styled = m === 'map' ? 'hidden' : 'shown';

  annotator.setStyle(styled === 'hidden'
    ? (_, state) => state.selected ? SELECTED_STYLE : state.hovered ? HOVER_STYLE : HIDDEN_STYLE
    : (_, state) => state.selected ? SELECTED_STYLE : state.hovered ? SHOWN_HOVER_STYLE : SHOWN_STYLE);
}

const modeButtons = Array.from(viewMode.querySelectorAll<HTMLButtonElement>('button[data-mode]'));

const setLayerOpacity = (opacity: number, animate: boolean) => {
  if (!annotationLayer) return;
  annotationLayer.style.transition = animate ? `opacity ${FADE}ms ease` : 'none';
  annotationLayer.style.opacity = String(opacity);
}

/**
 * Map and annotations crossfade: both opacity transitions start in the same
 * frame. Restyling all annotations takes a moment, so it only happens when
 * entering or leaving "map only", and always while the layer is invisible.
 */
const restyle = async () => {
  const target = mode;

  if (!annotationLayer) {
    mapLayer?.classList.toggle('hidden', target === 'annotations');
    applyStyle(target);
    return;
  }

  // From "map only": switch to the shown style behind an invisible layer
  if (target !== 'map' && styled === 'hidden') {
    setLayerOpacity(0, false);
    applyStyle(target);
    await nextFrame();
    await nextFrame();
  }

  mapLayer?.classList.toggle('hidden', target === 'annotations');
  setLayerOpacity(target === 'map' ? 0 : LAYER_OPACITY[target], true);
  await wait(FADE);

  // To "map only": transparent annotations, on a fully opaque layer, for hover
  if (target === 'map') {
    applyStyle('map');
    await nextFrame();
    await nextFrame();
    setLayerOpacity(1, false);
  }
}

// Mode switches queue up: one restyle at a time
let switching: Promise<void> = Promise.resolve();

const setMode = (next: ViewMode): Promise<void> => {
  if (next === mode) return switching;
  mode = next;

  modeButtons.forEach(b => {
    const checked = b.dataset.mode === mode;
    b.setAttribute('aria-checked', String(checked));
    b.tabIndex = checked ? 0 : -1;
  });

  switching = switching.then(restyle);
  return switching;
}

modeButtons.forEach((button, i) => {
  button.tabIndex = button.dataset.mode === mode ? 0 : -1;

  button.addEventListener('click', () => { setMode(button.dataset.mode as ViewMode); });

  // Radio group keyboard behaviour: arrows move the selection
  button.addEventListener('keydown', event => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 :
      event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;

    if (step === 0) return;
    event.preventDefault();

    const next = modeButtons[(i + step + modeButtons.length) % modeButtons.length]!;
    next.focus();
    setMode(next.dataset.mode as ViewMode);
  });
});

/** Superimposed place name: for the hovered annotation, else the selected one **/

let hoveredId: string | null = null;
let selectedId: string | null = null;

const updateLabel = () => {
  const id = hoveredId ?? selectedId;
  const annotation = id ? annotator.store.getAnnotation(id) as RuntimeImageAnnotation | undefined : undefined;
  const image = viewer.world.getItemAt(0);

  const text = annotation && getTranscription(annotation);
  const bounds = annotation && image && getScreenBounds(annotation, viewer, image);

  if (text && bounds) {
    if (label.textContent !== text)
      label.textContent = text;

    // After the text: placement needs the tooltip's size
    placeTooltip(label, bounds);
    label.classList.add('visible');
  } else {
    label.classList.remove('visible');
  }
}

annotator.state.hover.subscribe(id => {
  hoveredId = id;
  updateLabel();
});

annotator.state.selection.subscribe(selection => {
  selectedId = selection.selected[0]?.id ?? null;
  updateLabel();
});

// Follow pan, zoom, and live edits of the outline
viewer.addHandler('update-viewport', updateLabel);
annotator.store.observe(updateLabel);

/** Zoom beyond cover on open: crops the sheet's outer margin a little **/
const OVERZOOM = 1.05;

/**
 * The opening view, like CSS `object-fit: cover`: the map fills the screen in
 * both dimensions, cropped equally on both sides. Then a little closer still,
 * by OVERZOOM.
 */
const getCoverBounds = (): OpenSeadragon.Rect | undefined => {
  const image = viewer.world.getItemAt(0);
  if (!image) return;

  const bounds = image.getBounds();
  const screenAspect = viewer.viewport.getAspectRatio();

  const cover = bounds.width / bounds.height > screenAspect
    // Wider than the screen: fill the height, crop left and right
    ? new OpenSeadragon.Rect(
        bounds.x + (bounds.width - bounds.height * screenAspect) / 2,
        bounds.y,
        bounds.height * screenAspect,
        bounds.height)
    // Taller than the screen: fill the width, crop top and bottom
    : new OpenSeadragon.Rect(
        bounds.x,
        bounds.y + (bounds.height - bounds.width / screenAspect) / 2,
        bounds.width,
        bounds.width / screenAspect);

  const center = cover.getCenter();
  const width = cover.width / OVERZOOM;
  const height = cover.height / OVERZOOM;

  return new OpenSeadragon.Rect(center.x - width / 2, center.y - height / 2, width, height);
}

const fitCover = () => {
  const bounds = getCoverBounds();
  if (bounds)
    viewer.viewport.fitBounds(bounds, true);
}

/** Startup **/

const opened = new Promise<void>((resolve, reject) => {
  viewer.addOnceHandler('open', () => resolve());
  viewer.addOnceHandler('open-failed', event => reject(new Error(`The map image could not be loaded: ${event.message}`)));
});

const start = async () => {
  try {
    await opened;
    fitCover();

    const manifest = await loadDataset<RuntimeImageAnnotation>({
      baseUrl: DATA_URL,
      // Origin.REMOTE: initial state, not an edit. Stays out of undo history.
      onChunk: items => annotator.store.upsertAnnotations(items, Origin.REMOTE),
      onProgress: ({ received, total }) => {
        totalCount = total;
        countTo(received);
      }
    });

    totalCount = manifest.total;
    countTo(manifest.total);

    // Live sync of edits across tabs and windows. Mounted after loading, so 
    // the snapshot from already-open tabs lands on top of the original data, 
    // and their edits win.
    mountBroadcastSync(annotator, { channel: 'annotorious-demo-map-labels' });

    await counted();
    await wait(400);
    await showHint();
    await reveal();

    if (AUTOPLAY)
      await runAutoplay({
        viewer,
        annotator,
        setMode,
        getCoverBounds,
        modeButton: m => modeButtons.find(b => b.dataset.mode === m)
      });
  } catch (error) {
    progress.classList.add('failed');
    progressCount.textContent = error instanceof Error ? error.message : String(error);
    console.error(error);
  }
}

start();
