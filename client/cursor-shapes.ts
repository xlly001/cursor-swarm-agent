/**
 * Seven cursor shapes, ported 1:1 from the reference rebuild's cursorSVG
 * (swarm.js:79-141). The reference draws into a 28 x 28 box and positions the
 * svg with `translate(-hot.x, -hot.y)` so the hot spot sits on the pointer;
 * our overlay instead subtracts the hot spot from the screen transform, so the
 * svg itself is always drawn at (0, 0) with the same coordinates.
 *
 * Every shape carries a white outline; the fill is the agent's colour.
 */

export type CursorShape = 'arrow' | 'dup' | 'pen' | 'cross' | 'ibeam' | 'ew' | 'ns';

/** The order used by `cycleShapes()` and by tests. */
export const CURSOR_SHAPES: CursorShape[] = ['arrow', 'dup', 'pen', 'cross', 'ibeam', 'ew', 'ns'];

/** Hot spot (the point that sits exactly on the pointer), in svg units. */
export const HOTSPOTS: Record<CursorShape, readonly [number, number]> = {
  arrow: [5, 3.5],
  dup: [5, 3.5],
  pen: [3, 3],
  cross: [12, 12],
  ibeam: [12, 12],
  ew: [12, 12],
  ns: [12, 12],
};

export function isCursorShape(value: string): value is CursorShape {
  return (CURSOR_SHAPES as string[]).includes(value);
}

/** Arrow body shared by `arrow` and `dup`, exactly as the reference path. */
const ARROW_D =
  'M4.6 3.9 C4.2 3.1 4.9 2.4 5.7 2.8 L20.6 9.4 C21.5 9.8 21.4 11.1 20.4 11.3 ' +
  'L13.9 12.9 C13.4 13 13 13.4 12.9 13.9 L11.3 20.4 C11.1 21.4 9.8 21.5 9.4 20.6 Z';

const STROKE = 'stroke="#fff" stroke-width="1.5" stroke-linejoin="round"';

/** Inner SVG markup for one shape. Caller owns the <svg> wrapper. */
export function cursorSVG(shape: CursorShape, color: string): string {
  switch (shape) {
    case 'arrow':
      return `<path d="${ARROW_D}" fill="${color}" ${STROKE}/>`;

    case 'dup':
      // A white ghost copy behind the live arrow: the alt-drag affordance.
      return (
        `<path d="${ARROW_D}" transform="translate(4 3.5)" fill="#fff" ` +
        `stroke="${color}" stroke-width="1.3" stroke-linejoin="round"/>` +
        `<path d="${ARROW_D}" fill="${color}" ${STROKE}/>`
      );

    case 'pen':
      return (
        `<path d="M17.4 10.6 L20.6 13.8 L13.8 20.6 L10.6 17.4 Z" fill="${color}" ${STROKE}/>` +
        `<path d="M3 3 L13.1 6.3 L17.4 10.6 L10.6 17.4 L6.3 13.1 Z" fill="${color}" ${STROKE}/>` +
        `<path d="M3.6 3.6 L8.9 8.9" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/>` +
        `<circle cx="10.2" cy="10.2" r="1.75" fill="none" stroke="#fff" stroke-width="1.2"/>`
      );

    case 'cross':
      return (
        `<g stroke-linecap="round">` +
        `<path d="M12 3.5 V20.5 M3.5 12 H20.5" stroke="#fff" stroke-width="3.6"/>` +
        `<path d="M12 3.5 V20.5 M3.5 12 H20.5" stroke="${color}" stroke-width="1.5"/></g>`
      );

    case 'ibeam': {
      const d =
        'M8.5 4.5 H10.5 Q12 4.5 12 6 Q12 4.5 13.5 4.5 H15.5 M12 6 V18 ' +
        'M8.5 19.5 H10.5 Q12 19.5 12 18 Q12 19.5 13.5 19.5 H15.5';
      return (
        `<g fill="none" stroke-linecap="round">` +
        `<path d="${d}" stroke="#fff" stroke-width="3.6"/>` +
        `<path d="${d}" stroke="${color}" stroke-width="1.5"/></g>`
      );
    }

    case 'ew':
    case 'ns':
      return `<path d="M2.5 12 L7 7.5 V10.4 H17 V7.5 L21.5 12 L17 16.5 V13.6 H7 V16.5 Z"${
        shape === 'ns' ? ' transform="rotate(90 12 12)"' : ''
      } fill="${color}" ${STROKE}/>`;
  }
}

/** The grey photo glyph used by the media placeholder (swarm.js:143-144). */
export const MEDIA_ICON =
  '<svg class="ph" viewBox="0 0 24 24" fill="none" stroke="#8A8A8A" stroke-width="1.6" ' +
  'stroke-linejoin="round" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2"/>' +
  '<circle cx="9" cy="10" r="1.8"/><path d="M4 18 L10 13 L14 16 L17 13.5 L21 17"/></svg>';
