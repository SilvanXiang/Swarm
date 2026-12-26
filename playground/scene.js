export const width = 1920,
  height = 1080,
  tw = 48,
  th = 30;
export const tiles = (width / tw) * (height / th),
  bytes = tw * th * 4;
export const scenes = {
  fractal: {
    name: 'Mandelbrot zoom',
    engine: 'CPU',
    levels: [4, 36, 144],
    description:
      'Zoom into Seahorse Valley. Each device resolves a different patch of the fractal, up to 1,500 iterations per sample.',
  },
  studio: {
    name: 'Ray tracing',
    engine: 'WebGPU or CPU',
    levels: [16, 64, 256],
    description:
      'Trace reflections and soft shadows across a studio floor. Each browser uses WebGPU when available and falls back to CPU.',
  },
};
export const kind = 'playground/v2';
export function valid(scene, level) {
  return (
    Object.hasOwn(scenes, scene) &&
    typeof scene === 'string' &&
    Number.isInteger(level) &&
    level >= 0 &&
    level <= 2
  );
}
// A permutation spreads expensive regions across the run.
export function position(index) {
  const tile = (index * 733) % tiles;
  return [(tile % (width / tw)) * tw, Math.floor(tile / (width / tw)) * th];
}
