// Project a lattice of compute units onto three isometric axes.
const svg = document.querySelector('#cluster');
const xyz = (x, y, z) => [301 + (x - y) * 30, 250 + (x + y) * 16 - z * 34];
const swatches = [
  ['#fffefa', '#e4e3da', '#c7c7bf', '#94958d'],
  ['#ff8851', '#ff5b1c', '#da3e09', '#bc3d13'],
  ['#545650', '#343732', '#1e211e', '#161811'],
];
const path = (d, fill, stroke, width = 0.8) =>
  '<path d="' +
  d +
  '" fill="' +
  fill +
  '" stroke="' +
  stroke +
  '" stroke-width="' +
  width +
  '" stroke-linejoin="round"/>';
function cube(x, y, z, size, color, drift = 0) {
  const [u, v] = xyz(x, y, z),
    [top, left, right, edge] = swatches[color];
  return (
    '<g transform="translate(' +
    u +
    ' ' +
    v +
    ') scale(' +
    size +
    ')"><g>' +
    (drift
      ? '<animateTransform attributeName="transform" type="translate" values="0 0;0 -' +
        drift +
        ';0 0" dur="' +
        (6 + size * 3) +
        's" repeatCount="indefinite"/>'
      : '') +
    path('M-28 0 0 15 0 47 -28 32Z', left, edge) +
    path('M0 15 28 0 28 32 0 47Z', right, edge) +
    path('M0 -15 28 0 0 15 -28 0Z', top, edge) +
    '</g></g>'
  );
}
const line = (x, y, z, dx, dy, dz) => 'M' + xyz(x, y, z) + 'L' + xyz(x + dx, y + dy, z + dz);
function draw() {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let grid = '',
    traces = '',
    marks = '';
  for (let i = -12; i <= 12; i++) grid += line(i, -14, 0, 0, 28, 0) + line(-14, i, 0, 28, 0, 0);
  for (const [x, y, z, dx, dy, dz] of [
    [-8, 0, 0, 8, 0, 0],
    [0, -8, 0, 0, 8, 0],
    [0, 0, 0, 8, 0, 0],
    [0, 0, 0, 0, 8, 0],
    [-5, 2, -1, 8, 0, 0],
    [3, -6, 1, 0, 7, 0],
    [0, 0, 0, 0, 0, 6],
    [-2, 1, -2, 0, 0, 6],
    [2, -2, -3, 0, 0, 7],
    [0, -4, -1, 0, 0, 4],
    [1, 6, 0, 0, 0, 3],
    [5, 0, 0, 0, 0, 4],
    [0, 1, -1, 7, 0, 0],
    [0, 2, 1, 0, 6, 0],
    [1, 0, 2, 7, 0, 0],
  ])
    traces += line(x, y, z, dx, dy, dz);
  for (const [x, y] of [
    [-7, 0],
    [0, -7],
    [8, 0],
    [0, 8],
    [1, -7],
    [-6, 2],
    [5, -3],
    [-2, 6],
    [4, 2],
    [-1, -6],
  ]) {
    const [a, b] = xyz(x, y, 0);
    marks += 'M' + (a - 4) + ' ' + b + 'h8M' + a + ' ' + (b - 4) + 'v8';
  }
  let result =
    '<defs><radialGradient id="fade"><stop offset=".45" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient><mask id="cut"><rect width="600" height="484" fill="url(#fade)"/></mask></defs>' +
    '<g mask="url(#cut)" opacity=".19">' +
    path(grid, 'none', 'currentColor', 0.65) +
    '</g>' +
    '<g stroke-dasharray="3.5 5" opacity=".56">' +
    path(traces, 'none', 'currentColor', 0.9) +
    '</g>' +
    path(marks, 'none', 'currentColor', 1.1);
  const blocks = [];
  for (let z = -2; z <= 2; z++)
    for (let x = -2; x <= 2; x++)
      for (let y = -2; y <= 2; y++) {
        const h = (x + 2) * 25 + (y + 2) * 5 + z + 2;
        const exposed = (x === 2) + (y === 2) + (z === 2);
        if (!exposed) continue;
        if ([4, 14, 19, 24, 29, 49, 74, 89, 94, 99, 100, 103, 104, 114, 115, 120].includes(h)) continue;
        const orange = [
          9, 39, 44, 47, 48, 54, 59, 64, 69, 72, 73, 79, 97, 107, 108, 111, 116, 121, 122, 123,
        ].includes(h);
        const black = [22, 34, 46, 84, 92, 95, 102, 110, 112, 118].includes(h);
        const gap = [23, 109, 101, 119, 124, 98].includes(h) ? 0.42 : 0;
        blocks.push([
          x + (x === 2 ? gap : 0),
          y + (y === 2 ? gap : 0),
          z + 0.48 + (z === 2 ? gap : 0),
          1,
          orange ? 1 : black ? 2 : 0,
        ]);
      }
  blocks.push(
    [-2, -2, 3.75, 0.93, 1],
    [-1, -2, 4.7, 0.37, 2],
    [-2, 1, 3.75, 0.63, 0],
    [-2, 2, 4.8, 0.44, 1],
    [-3, 2, 2.6, 0.62, 2],
    [-3, 4, 1.5, 0.45, 1],
    [-5, 2, 0.6, 0.72, 0],
    [-6, 1, 1.6, 0.25, 2],
    [0, 6, 1.7, 0.91, 1],
    [1, 6, 3.2, 0.3, 2],
    [0, 8, 0.5, 0.46, 2],
    [-2, 6, 0.1, 0.33, 1],
    [1, 6, 0.4, 0.42, 0],
    [3, 2, -1.5, 0.81, 0],
    [2, 2, -2.9, 0.42, 2],
    [4, 1, -1.8, 0.33, 1],
    [3, 0, 3.8, 0.43, 1],
    [5, 0, 1.4, 0.92, 2],
    [5, 0, 3.1, 0.33, 0],
    [6, -1, 2, 0.49, 1],
    [7, 0, 0.3, 0.54, 0],
    [8, 0, 0.25, 0.24, 1],
    [3, -4, 1.9, 0.84, 1],
    [3, -5, 3.4, 0.37, 2],
    [1, -4, 3.6, 0.92, 0],
    [0, -4, 2.5, 0.48, 2],
    [0, -4, 4.6, 0.32, 1],
    [0, -8, 0.2, 0.45, 0],
    [1, -7, -0.44, 0.24, 1],
    [4, -4, 0.13, 0.3, 2],
    [-1, 1, 5.3, 0.36, 0],
    [0, 1, 4.6, 0.83, 1],
    [2, -2, 4.4, 0.59, 2],
    [1, 2, 3.8, 0.48, 0],
  );
  blocks.sort(([x, y, z], [a, b, c]) => x + y + z - a - b - c);
  for (const [x, y, z, s, c] of blocks) result += cube(x, y, z, s, c, still || s === 1 ? 0 : 6 / s);
  svg.innerHTML = result;
}
draw();
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', draw);
