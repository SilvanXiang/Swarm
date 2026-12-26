export const width = 1920, height = 1080, tw = 48, th = 30;
export const tiles = width / tw * (height / th), bytes = tw * th * 4;
export const kind = 'mandelbrot/v1';
// Interleave the spiral across the frame instead of giving one device all the expensive tiles.
export function position(index) {
  const tile = (index * 733) % tiles;
  return [tile % (width / tw) * tw, Math.floor(tile / (width / tw)) * th];
}
