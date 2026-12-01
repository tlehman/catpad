// catpad's icon, drawn in the Functorial house style: a black rounded square
// and one white mark in it, heavy, with Computer Modern's curved arrowheads
// (Functorial's own mark is ⟹, a 2-cell). catpad's mark is what catpad draws:
// a commuting triangle, three objects, three arrows, and the ⟳ that says the
// two ways round agree.
//
//   bun scripts/icon.ts      writes the files below; needs rsvg-convert (librsvg) and iconutil (macOS)
//
//   assets/icon.svg              full-bleed, as Functorial's marks are (favicons, Linux, the README)
//   assets/icon-app.svg          the macOS app icon: the same square on Apple's grid, with its margin
//   icon.iconset/                the macOS app icon at every size (electrobun.config.ts: mac.icons)
//   assets/icon-512.png          the Linux app icon (linux.icon)
//   assets/icon-256.png          the Windows app icon (win.icon: at most 256 px)
//   web/favicon.svg, web/favicon-32.png, web/favicon-192.png
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "bun";

const ROOT = join(import.meta.dir, "..");
const W = 1024;
const STROKE = 58; // the weight of the ⟹ in Functorial's mark: its shafts are 57 units thick
const f = (n: number) => Number(n.toFixed(1));

type P = [number, number];
const sub = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
const add = (a: P, b: P): P => [a[0] + b[0], a[1] + b[1]];
const mul = (a: P, k: number): P => [a[0] * k, a[1] * k];
const unit = (a: P): P => { const l = Math.hypot(a[0], a[1]); return [a[0] / l, a[1] / l]; };
const perp = (a: P): P => [-a[1], a[0]];

// The head of Functorial's ⟹, taken from its path (functorial.inc/logo.svg):
// the hook that curls back from the tip, in the mark's own units. ⟹ has one
// hook on each of its two shafts; a single → has both, mirrored about the
// shaft. Here the tip is at x = 0, the shaft's half-thickness is H, and the
// head reaches back to x = -224.8.
const H = 28.7;
const HEAD = (x0: number) => [
  `M${f(x0)} ${-H}H-146.4`,
  `Q-165.8 ${-H - 21} -185.2 ${f(-H - 53.8)}Q-204.6 ${f(-H - 86.6)} -224.8 ${f(-H - 128.6)}H-177.9Q-93.8 ${f(-H - 29.9)} 0 ${f(-H + 17)}`,
  `V${f(H - 17)}`,
  `Q-93.8 ${f(H + 29.9)} -177.9 ${f(H + 128.6)}H-224.8Q-204.6 ${f(H + 86.6)} -185.2 ${f(H + 53.8)}Q-165.8 ${H + 21} -146.4 ${H}`,
  `H${f(x0)}Z`,
].join("");

// An arrow from `a` to `b`, `gap` short of each object, drawn as Functorial
// draws: a filled shape, stroked round so its corners are soft, at `k` times
// the size of the ⟹.
function arrow(a: P, b: P, gap: number, k: number): string {
  const d = unit(sub(b, a));
  const s = add(a, mul(d, gap)), t = sub(b, mul(d, gap));
  const len = Math.hypot(t[0] - s[0], t[1] - s[1]) / k;
  const deg = (Math.atan2(d[1], d[0]) * 180) / Math.PI;
  return `<path transform="translate(${f(t[0])} ${f(t[1])}) rotate(${f(deg)}) scale(${k})" d="${HEAD(-len)}"/>`;
}

// ⟳: three quarters of a circle, and a Functorial head at its end.
function commutes(c: P, r: number, w: number): string {
  const a0 = (-80 * Math.PI) / 180, a1 = (175 * Math.PI) / 180; // clockwise on screen, from the top round to the left
  const at = (a: number): P => [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
  const [x0, y0] = at(a0), [x1, y1] = at(a1);
  const deg = (a1 * 180) / Math.PI + 90; // the tangent there, the way the arc runs
  const k = 0.34;
  return [
    `<path d="M${f(x0)} ${f(y0)}A${r} ${r} 0 1 1 ${f(x1)} ${f(y1)}" fill="none" stroke="#fff" stroke-width="${w}"/>`,
    `<path transform="translate(${f(x1)} ${f(y1)}) rotate(${f(deg)}) translate(${f(130 * k)} 0) scale(${k})" d="${HEAD(-146.4)}"/>`,
  ].join("");
}

// The figure, in the 1024 square: a commuting triangle. It sits a little
// high, as the eye expects, and its objects are dots: what they are is for
// the pad to say.
function mark(withCell = false): string {
  const A: P = [196, 292], B: P = [828, 292], C: P = [512, 832];
  const dot = 64, gap = 118, k = 0.57;
  const centroid: P = [(A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3 - 10];
  return [
    `<g fill="#fff" stroke="#fff" stroke-width="${28.8}" stroke-linejoin="round">`,
    arrow(A, B, gap, k), arrow(B, C, gap, k), arrow(A, C, gap, k),
    `</g>`,
    // The ⟳ is optional, and off: at the Dock's sizes it is a smudge, and a triangle drawn like this already commutes, as in print.
    withCell ? `<g fill="#fff" stroke="#fff" stroke-width="${28.8 * 0.34}" stroke-linejoin="round">${commutes(centroid, 62, 34)}</g>` : "",
    `<g fill="#fff">${[A, B, C].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${dot}"/>`).join("")}</g>`,
  ].join("\n");
}

// Full bleed, as Functorial's marks are: the square is the whole canvas.
const bleed = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${W}" width="${W}" height="${W}">
<rect width="${W}" height="${W}" rx="224" fill="#000"/>
${mark()}
</svg>
`;

// Apple's grid for a macOS icon: the square is 824 of the 1024, centred,
// with a soft shadow under it, so catpad sits in the Dock at the size of its neighbours.
const k = 824 / W, o = (W - 824) / 2;
const app = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${W}" width="${W}" height="${W}">
<defs><filter id="s" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.35"/></filter></defs>
<g transform="translate(${o} ${o}) scale(${k})">
<rect width="${W}" height="${W}" rx="${f(185 / k)}" fill="#000" filter="url(#s)"/>
${mark()}
</g>
</svg>
`;

mkdirSync(join(ROOT, "assets"), { recursive: true });
writeFileSync(join(ROOT, "assets/icon.svg"), bleed);
writeFileSync(join(ROOT, "assets/icon-app.svg"), app);
writeFileSync(join(ROOT, "web/favicon.svg"), bleed);

const render = (svg: string, px: number, out: string) => {
  const r = spawnSync(["rsvg-convert", "-w", String(px), "-h", String(px), "-o", out, svg]);
  if (r.exitCode !== 0) throw new Error(`rsvg-convert ${out}: ${r.stderr.toString()}`);
};
const set = join(ROOT, "icon.iconset");
mkdirSync(set, { recursive: true });
for (const s of [16, 32, 128, 256, 512]) {
  render(join(ROOT, "assets/icon-app.svg"), s, join(set, `icon_${s}x${s}.png`));
  render(join(ROOT, "assets/icon-app.svg"), s * 2, join(set, `icon_${s}x${s}@2x.png`));
}
render(join(ROOT, "assets/icon.svg"), 512, join(ROOT, "assets/icon-512.png"));
render(join(ROOT, "assets/icon.svg"), 256, join(ROOT, "assets/icon-256.png"));
render(join(ROOT, "assets/icon.svg"), 32, join(ROOT, "web/favicon-32.png"));
render(join(ROOT, "assets/icon.svg"), 192, join(ROOT, "web/favicon-192.png"));
console.log("icon: wrote assets/icon.svg, assets/icon-app.svg, icon.iconset/, assets/icon-512.png, assets/icon-256.png, web/favicon*");
