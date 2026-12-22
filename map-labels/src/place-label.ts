import OpenSeadragon from 'openseadragon';
import type { RuntimeImageAnnotation } from '@annotorious/core-image';

interface Body {

  type?: string;

  value?: string;

  purpose?: string;

  creator?: { name?: string };

}

/**
 * The transcription to show: mapKurator's original OCR, not its post-OCR 
 * correction. Falls back to any other transcription if there's no OCR body.
 */
export const getTranscription = (annotation: RuntimeImageAnnotation): string | undefined => {
  const bodies = (annotation.bodies as Body[])
    .filter(b => typeof b.value === 'string' && b.value.trim().length > 0);

  const ocr = bodies.find(b => !b.creator?.name?.includes('correction'));
  return (ocr ?? bodies[0])?.value?.trim();
}

const getPoints = (annotation: RuntimeImageAnnotation): [number, number][] => {
  const { selector } = annotation.target;
  const geometry = selector.geometry as any;

  if (Array.isArray(geometry.points))
    return geometry.points;

  const { minX, minY, maxX, maxY } = geometry.bounds;
  return [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]];
}

export interface ScreenBounds {

  left: number;

  top: number;

  right: number;

  bottom: number;

}

/** The annotation's on-screen bounding box, in px **/
export const getScreenBounds = (
  annotation: RuntimeImageAnnotation,
  viewer: OpenSeadragon.Viewer,
  image: OpenSeadragon.TiledImage
): ScreenBounds | undefined => {
  const points = getPoints(annotation).map(([x, y]) =>
    viewer.viewport.pixelFromPoint(image.imageToViewportCoordinates(x, y, true), true));

  if (points.length === 0)
    return undefined;

  return {
    left: Math.min(...points.map(p => p.x)),
    top: Math.min(...points.map(p => p.y)),
    right: Math.max(...points.map(p => p.x)),
    bottom: Math.max(...points.map(p => p.y))
  };
}

/** Space between the annotation and the tooltip, and the tooltip and the screen edges **/
const GAP = 10;
const MARGIN = 12;

/**
 * Places the tooltip centered above the annotation, or below it if there's no
 * room above. Kept on screen horizontally; the caret still points at the
 * annotation's center.
 */
export const placeTooltip = (element: HTMLElement, bounds: ScreenBounds) => {
  const { offsetWidth: width, offsetHeight: height } = element;

  const centerX = (bounds.left + bounds.right) / 2;

  const below = bounds.top - GAP - height < MARGIN;
  const y = below ? bounds.bottom + GAP : bounds.top - GAP - height;

  const maxX = window.innerWidth - MARGIN - width;
  const x = Math.min(Math.max(centerX - width / 2, MARGIN), Math.max(MARGIN, maxX));

  element.classList.toggle('below', below);
  element.style.setProperty('--caret-x', `${(centerX - x).toFixed(1)}px`);
  element.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
}
