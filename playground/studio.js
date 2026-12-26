export const spheres = [
  [-0.42, 1, 0, 1],
  [1.06, 0.59, 0.64, 0.59],
  [-1.83, 0.48, 0.62, 0.48],
  [0.9, 0.35, -1, 0.35],
];
export const metals = [
  [0.95, 0.96, 1],
  [1, 0.39, 0.095],
  [0.38, 0.6, 0.95],
  [1, 0.72, 0.37],
];
function hit(x, y, z, u, v, w) {
  let distance = 1e4,
    id = -1;
  for (let i = 0; i < spheres.length; i++) {
    const s = spheres[i],
      a = x - s[0],
      b = y - s[1],
      c = z - s[2];
    const m = u * u + v * v + w * w,
      k = a * u + b * v + c * w,
      d = k * k - m * (a * a + b * b + c * c - s[3] * s[3]);
    if (d > 0) {
      const t = (-k - Math.sqrt(d)) / m;
      if (t > 0.0001 && t < distance) {
        distance = t;
        id = i;
      }
    }
  }
  return [distance, id];
}
export function trace(px, py, sample) {
  let x = 0,
    y = 1.42,
    z = 5.35,
    u = (px - 960) / 1080,
    v = (540 - py) / 1080 - 0.19,
    w = -1.86;
  const inv = 1 / Math.sqrt(u * u + v * v + w * w);
  u *= inv;
  v *= inv;
  w *= inv;
  let r = 1,
    g = 1,
    b = 1;
  for (let i = 0; i < 6; i++) {
    const [t, id] = hit(x, y, z, u, v, w);
    const floor = v < 0 ? -y / v : 1e4;
    if (floor < t) {
      x += u * floor;
      z += w * floor;
      const light = hit(
        x,
        0.0001,
        z,
        -0.48 + 0.28 * (((sample * 0.75488) % 1) - 0.5),
        1,
        0.24 + 0.28 * (((sample * 0.56984) % 1) - 0.5),
      );
      const checker = (Math.floor(x * 1.15) + Math.floor(z * 1.15)) & 1;
      const shade = (checker ? 0.27 : 0.92) * (light[1] < 0 ? 1 : 0.36);
      const fog = Math.min(1, floor * 0.043);
      return [
        r * (shade * 238 * (1 - fog) + fog * 190),
        g * (shade * 237 * (1 - fog) + fog * 204),
        b * (shade * 232 * (1 - fog) + fog * 218),
      ];
    }
    if (id < 0) {
      const k = Math.min(1, Math.max(0, v * 1.75));
      const panel = v > 0.24 && v < 0.72 && Math.abs(u + 0.26) < 0.44 && w > 0;
      const sky = panel ? 550 : 1;
      return [r * (199 - 153 * k) * sky, g * (211 - 133 * k) * sky, b * (226 - 102 * k) * sky];
    }
    x += u * t;
    y += v * t;
    z += w * t;
    const s = spheres[id],
      a = (x - s[0]) / s[3],
      d = (y - s[1]) / s[3],
      c = (z - s[2]) / s[3];
    const dot = 2 * (a * u + d * v + c * w);
    u -= dot * a;
    v -= dot * d;
    w -= dot * c;
    r *= metals[id][0];
    g *= metals[id][1];
    b *= metals[id][2];
  }
  return [0, 0, 0];
}
