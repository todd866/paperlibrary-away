/**
 * Locator maps drawn locally from Natural Earth (public domain) vector data.
 *
 * No tile server: OpenStreetMap's volunteer servers refuse scripted use, and a picture that must
 * work in aeroplane mode is better made once on the Mac anyway. Each map shows ~500 km around the
 * place with coast, borders, provinces, rivers and the larger nearby towns, a scale bar, and an
 * inset placing that window within its part of the world.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

const NE = join(homedir(), ".local/state/away-annotations/_ne");
const W = 720, H = 480;
const SPAN = 4.5;          // degrees of longitude across the main map
const INSET_SPAN = 44;     // degrees across the inset
const C = {
  sea: "#cfdbe0", land: "#f1ece2", border: "#7d7264", province: "#b9ad9b", coast: "#8fa3ab",
  river: "#a3bccb", ink: "#2f2a23", pin: "#b5452d", frame: "#5c544a",
};

const layers = new Map();
async function layer(name) {
  if (!layers.has(name)) {
    layers.set(name, readFile(join(NE, `${name}.geojson`), "utf8").then((text) => {
      const features = JSON.parse(text).features;
      for (const f of features) f.bbox = bboxOf(f.geometry);
      return features;
    }));
  }
  return layers.get(name);
}

function bboxOf(geometry) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const walk = (c) => {
    if (typeof c[0] === "number") {
      if (c[0] < minX) minX = c[0]; if (c[0] > maxX) maxX = c[0];
      if (c[1] < minY) minY = c[1]; if (c[1] > maxY) maxY = c[1];
    } else for (const x of c) walk(x);
  };
  if (geometry) walk(geometry.coordinates);
  return [minX, minY, maxX, maxY];
}

const RAD = Math.PI / 180;
const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * RAD) / 2));

function projection(lat, lon, span, width, height) {
  const s = width / (span * RAD);
  const cy = mercY(lat);
  const project = ([x, y]) => [(x - lon) * RAD * s + width / 2, height / 2 - (mercY(y) - cy) * s];
  const latTop = (2 * Math.atan(Math.exp(cy + (height / 2) / s)) - Math.PI / 2) / RAD;
  const latBottom = (2 * Math.atan(Math.exp(cy - (height / 2) / s)) - Math.PI / 2) / RAD;
  const view = [lon - span / 2, latBottom, lon + span / 2, latTop];
  return { project, view, kmPerPx: (span * 111.32 * Math.cos(lat * RAD)) / width };
}

const overlaps = (b, v) => b[0] <= v[2] && b[2] >= v[0] && b[1] <= v[3] && b[3] >= v[1];

function pathFor(geometry, project, closed) {
  const rings = geometry.type.startsWith("Multi")
    ? geometry.coordinates.flatMap((part) => (geometry.type === "MultiPolygon" ? part : [part]))
    : geometry.type === "Polygon" ? geometry.coordinates : [geometry.coordinates];
  let d = "";
  for (const ring of rings) {
    let last = null;
    ring.forEach((point, i) => {
      const [x, y] = project(point);
      if (last && i < ring.length - 1 && Math.abs(x - last[0]) + Math.abs(y - last[1]) < 0.8) return;
      d += `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
      last = [x, y];
    });
    if (closed) d += "Z";
  }
  return d;
}

async function paths(name, proj, closed) {
  const out = [];
  for (const f of await layer(name)) {
    if (f.geometry && overlaps(f.bbox, proj.view)) out.push(pathFor(f.geometry, proj.project, closed));
  }
  return out.join("");
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

async function towns(proj, lat, lon) {
  const places = (await layer("ne_10m_populated_places_simple"))
    .filter((f) => overlaps(f.bbox, proj.view))
    .map((f) => ({ name: f.properties.name, rank: f.properties.scalerank ?? 10, pop: f.properties.pop_max ?? 0, xy: proj.project(f.geometry.coordinates) }))
    .sort((a, b) => a.rank - b.rank || b.pop - a.pop);
  const [pinX, pinY] = proj.project([lon, lat]);
  // The pin, the inset (top left) and the scale bar (bottom right) are not for labels.
  const taken = [[pinX - 26, pinY - 26, pinX + 26, pinY + 26], [0, 0, 200, 156], [W - 200, H - 50, W, H]];
  const chosen = [];
  for (const p of places) {
    const [x, y] = p.xy;
    const box = [x - 4, y - 11, x + 10 + p.name.length * 8.2, y + 9];
    if (box[0] < 8 || box[2] > W - 8 || box[1] < 8 || box[3] > H - 30) continue;
    if (taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
    taken.push(box);
    chosen.push(p);
    if (chosen.length >= 9) break;
  }
  return chosen.map(({ name, xy: [x, y] }) =>
    `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${C.ink}"/>`
    + `<text x="${(x + 7).toFixed(1)}" y="${(y + 5).toFixed(1)}" font-size="15" fill="${C.ink}" stroke="${C.land}" stroke-width="3.5" paint-order="stroke" font-family="Helvetica, Arial, sans-serif">${esc(name)}</text>`).join("");
}

function scaleBar(kmPerPx) {
  const target = kmPerPx * 140;
  const step = [10, 20, 25, 50, 100, 200, 250, 500, 1000].reduce((best, s) => (Math.abs(s - target) < Math.abs(best - target) ? s : best));
  const px = step / kmPerPx;
  const x = W - 22 - px, y = H - 20;
  return `<rect x="${x - 8}" y="${y - 22}" width="${px + 16}" height="32" fill="${C.land}" opacity=".85"/>`
    + `<path d="M${x} ${y - 5}V${y}H${x + px}V${y - 5}" fill="none" stroke="${C.ink}" stroke-width="2"/>`
    + `<text x="${x + px / 2}" y="${y - 8}" font-size="13" text-anchor="middle" fill="${C.ink}" font-family="Helvetica, Arial, sans-serif">${step} km</text>`;
}

async function inset(lat, lon, mainView) {
  const w = 176, h = 132, x0 = 12, y0 = 12;
  const proj = projection(lat, lon, INSET_SPAN, w, h);
  const land = await paths("ne_50m_admin_0_countries", proj, true);
  const [a, b] = [proj.project([mainView[0], mainView[3]]), proj.project([mainView[2], mainView[1]])];
  return `<g transform="translate(${x0} ${y0})"><clipPath id="ic"><rect width="${w}" height="${h}"/></clipPath>`
    + `<g clip-path="url(#ic)"><rect width="${w}" height="${h}" fill="${C.sea}"/>`
    + `<path d="${land}" fill="${C.land}" stroke="${C.border}" stroke-width=".6" fill-rule="evenodd"/>`
    + `<rect x="${a[0].toFixed(1)}" y="${a[1].toFixed(1)}" width="${(b[0] - a[0]).toFixed(1)}" height="${(b[1] - a[1]).toFixed(1)}" fill="none" stroke="${C.pin}" stroke-width="2"/></g>`
    + `<rect width="${w}" height="${h}" fill="none" stroke="${C.frame}" stroke-width="1.5"/></g>`;
}

/** Write a locator map for (@param lat, @param lon) as a JPEG at @param out. */
export async function locatorMap(lat, lon, out) {
  const proj = projection(lat, lon, SPAN, W, H);
  const [land, provinces, coast, rivers, lakes] = await Promise.all([
    paths("ne_10m_admin_0_countries", proj, true),
    paths("ne_10m_admin_1_states_provinces_lines", proj, false),
    paths("ne_10m_coastline", proj, false),
    paths("ne_10m_rivers_lake_centerlines", proj, false),
    paths("ne_10m_lakes", proj, true),
  ]);
  const [px, py] = proj.project([lon, lat]);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`
    + `<rect width="${W}" height="${H}" fill="${C.sea}"/>`
    + `<path d="${land}" fill="${C.land}" stroke="${C.border}" stroke-width="1.4" fill-rule="evenodd"/>`
    + `<path d="${lakes}" fill="${C.sea}" fill-rule="evenodd"/>`
    + `<path d="${provinces}" fill="none" stroke="${C.province}" stroke-width="1" stroke-dasharray="5 3"/>`
    + `<path d="${rivers}" fill="none" stroke="${C.river}" stroke-width="1.2"/>`
    + `<path d="${coast}" fill="none" stroke="${C.coast}" stroke-width="1"/>`
    + (await towns(proj, lat, lon))
    + `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="15" fill="none" stroke="${C.pin}" stroke-width="3.5"/>`
    + `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.5" fill="${C.pin}"/>`
    + scaleBar(proj.kmPerPx)
    + (await inset(lat, lon, proj.view))
    + `<text x="${W - 8}" y="${H - 4}" font-size="9" text-anchor="end" fill="${C.frame}" opacity=".7" font-family="Helvetica, Arial, sans-serif">Natural Earth</text>`
    + `</svg>`;
  await sharp(Buffer.from(svg)).jpeg({ quality: 78 }).toFile(out);
}
