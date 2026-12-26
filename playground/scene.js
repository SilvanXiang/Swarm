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
    levels: [4, 36, 144, 4],
    description:
      'Zoom into Seahorse Valley. Each device resolves a different patch of the fractal, up to 1,500 iterations per sample.',
  },
  studio: {
    name: 'Ray tracing',
    engine: 'WebGPU or CPU',
    levels: [16, 64, 256, 64],
    description:
      'Trace reflections and soft shadows across a studio floor. Each browser uses WebGPU when available and falls back to CPU.',
  },
};
export const kind = 'playground/v3';
export const endurance = 3,
  duration = 60_000;
// Shift the stratified grid on each pass. Retried tiles keep the same sample points.
export function jitter(pass) {
  return [(0.5 + pass * 0.754877666) % 1, (0.5 + pass * 0.569840291) % 1];
}
export function valid(scene, level) {
  return (
    Object.hasOwn(scenes, scene) &&
    typeof scene === 'string' &&
    Number.isInteger(level) &&
    level >= 0 &&
    level <= endurance
  );
}
// A permutation spreads expensive regions across the run.
export function position(index) {
  const tile = (index * 733) % tiles;
  return [(tile % (width / tw)) * tw, Math.floor(tile / (width / tw)) * th];
}
