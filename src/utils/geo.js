// Topografie-decks (TOPOGRAFIE_PLAN.md): validatie van cards.geo, decks.map
// en de objecten die de topo-editor opstuurt (routes/topo.js).
//
// Een object uit de editor:
//   { key: "osm:r47554" | "osm:road.A2" | "ne:NLD", // herkomst, uniek binnen het deck
//     kind: "province",               // soort (provincie, stad, meer, …)
//     name: "Gelderland",             // het antwoord
//     accepted: ["Gelre"],            // ook goed (answer_check.accepted)
//     geometry: { type, coordinates }, // GeoJSON, lon/lat
//     hit_km: 4,                      // klikgebied rond punt/lijn (km)
//     modes: ["name", "locate"],      // benoemen en/of aanwijzen
//     q_name: "Welke provincie?",     // vraag bij benoemen
//     q_locate: "Tik aan waar Gelderland ligt", // vraag bij aanwijzen
//     where: [{ continent: "Europe", country: "NLD", country_rel: 47796,
//               province: "r47554", province_name: "Gelderland",
//               city: "r…", city_name: "Arnhem" }], // plek(ken) in de verzameling
//     frame: [3.3, 50.7, 7.3, 53.6] } // verzameling: kaartkader bij het oefenen
//
// Kaartdata © OpenStreetMap-bijdragers (ODbL) / Natural Earth (publiek domein).

export const GEO_LIMITS = Object.freeze({
  GEO_BYTES: 20_000,       // één kaartvorm
  MAP_BYTES: 50_000,       // decks.map (met contour)
  ITEMS_MAX: 1_500,
  NAME_MAX: 200,
  QUESTION_MAX: 300,
  ACCEPTED_MAX: 20,
  KEY_MAX: 100,
  KIND_MAX: 30,
  HIT_KM_MIN: 0.05,
  HIT_KM_MAX: 2_000,
  WHERE_MAX: 30,
  WHERE_BYTES: 6_000,
});

const WHERE_STR = ["continent", "country", "province", "province_name", "city", "city_name"];

// Foutmelding of null. Waar een object ligt (werelddeel → land → provincie →
// stad); meerdere plekken mag (een rivier door drie landen).
export function invalidWhere(w, field = "where") {
  if (w === undefined || w === null) return null;
  if (!Array.isArray(w) || w.length > GEO_LIMITS.WHERE_MAX) return `${field} must be an array (max ${GEO_LIMITS.WHERE_MAX})`;
  for (const e of w) {
    if (!isPlainObject(e)) return `${field} entries must be objects`;
    for (const [k, v] of Object.entries(e)) {
      if (WHERE_STR.includes(k)) {
        if (!isStr(v, GEO_LIMITS.NAME_MAX, 1)) return `${field}.${k} is invalid`;
      } else if (k === "country_rel") {
        if (!Number.isInteger(v) || v <= 0) return `${field}.country_rel is invalid`;
      } else {
        return `${field} has unknown field ${k}`;
      }
    }
  }
  if (JSON.stringify(w).length > GEO_LIMITS.WHERE_BYTES) return `${field} is too large`;
  return null;
}

// De topografie-verzameling (één verborgen deck per gebruiker, routes/topo.js)
// wordt niet gedeeld: niet met contacten en niet in een groepscatalogus.
export const notTopoCollectionSql = (alias) =>
  `COALESCE((${alias}.map->>'collection')::boolean, false) = false`;

export const GEO_TYPES = ["Point", "LineString", "MultiLineString", "Polygon", "MultiPolygon"];
export const GEO_MODES = ["name", "locate"];
const DEPTH = { Point: 0, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 };
// osm:r47554 (relatie/weg/node), osm:road.A2 (snelweg per nummer), ne:NLD (Natural Earth).
const KEY_RE = /^(osm:[nwr]\d{1,15}|osm:road\.[A-Za-z0-9_.-]{1,60}|ne:[A-Za-z0-9_.-]{1,60})$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v, max, min = 0) => typeof v === "string" && v.length >= min && v.length <= max;

function validPosition(p) {
  return Array.isArray(p) && p.length === 2
    && Number.isFinite(p[0]) && Number.isFinite(p[1])
    && p[0] >= -180 && p[0] <= 180 && p[1] >= -90 && p[1] <= 90;
}

function validNested(v, depth) {
  if (depth === 0) return validPosition(v);
  return Array.isArray(v) && v.length > 0 && v.every((x) => validNested(x, depth - 1));
}

// Foutmelding of null. Alleen type + coordinates (andere velden zet de route).
export function invalidGeometry(g, field = "geometry", maxBytes = GEO_LIMITS.GEO_BYTES) {
  if (!isPlainObject(g)) return `${field} must be an object`;
  if (!GEO_TYPES.includes(g.type)) return `${field}.type must be one of ${GEO_TYPES.join(", ")}`;
  if (!validNested(g.coordinates, DEPTH[g.type])) return `${field}.coordinates are invalid`;
  if (JSON.stringify(g.coordinates).length > maxBytes) return `${field} is larger than ${maxBytes} bytes`;
  return null;
}

export function invalidMap(m) {
  if (m === undefined || m === null) return null;
  if (!isPlainObject(m)) return "map must be an object or null";
  const { bbox, base, area, outline, ...rest } = m;
  if (Object.keys(rest).length > 0) return `map has unknown fields: ${Object.keys(rest).join(", ")}`;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)
      || !validPosition([bbox[0], bbox[1]]) || !validPosition([bbox[2], bbox[3]])
      || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
    return "map.bbox must be [west, south, east, north]";
  }
  if (base !== undefined && (!isPlainObject(base)
      || Object.values(base).some((v) => typeof v !== "boolean") || Object.keys(base).length > 20)) {
    return "map.base must be an object of booleans";
  }
  if (area !== undefined && (!isPlainObject(area) || !isStr(area.name ?? "", GEO_LIMITS.NAME_MAX)
      || (area.key !== undefined && !isStr(area.key, GEO_LIMITS.KEY_MAX)))) {
    return "map.area must be { name, key? }";
  }
  if (outline !== undefined && outline !== null) {
    const bad = invalidGeometry(outline, "map.outline", GEO_LIMITS.MAP_BYTES);
    if (bad) return bad;
  }
  if (JSON.stringify(m).length > GEO_LIMITS.MAP_BYTES) return `map is larger than ${GEO_LIMITS.MAP_BYTES} bytes`;
  return null;
}

// [west, south, east, north] in graden.
export const validBbox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite)
  && validPosition([b[0], b[1]]) && validPosition([b[2], b[3]]) && b[0] < b[2] && b[1] < b[3];

export const validKey = (k) => isStr(k, GEO_LIMITS.KEY_MAX) && KEY_RE.test(k);

export function invalidItem(it, i) {
  const f = `items[${i}]`;
  if (!isPlainObject(it)) return `${f} must be an object`;
  if (!isStr(it.key, GEO_LIMITS.KEY_MAX) || !KEY_RE.test(it.key)) return `${f}.key is invalid`;
  if (!isStr(it.kind, GEO_LIMITS.KIND_MAX, 1)) return `${f}.kind is invalid`;
  if (!isStr(it.name, GEO_LIMITS.NAME_MAX, 1) || !it.name.trim()) return `${f}.name is invalid`;
  if (it.accepted !== undefined && (!Array.isArray(it.accepted) || it.accepted.length > GEO_LIMITS.ACCEPTED_MAX
      || it.accepted.some((a) => !isStr(a, GEO_LIMITS.NAME_MAX, 1)))) {
    return `${f}.accepted is invalid`;
  }
  if (!Array.isArray(it.modes) || it.modes.length === 0 || it.modes.length > 2
      || it.modes.some((m) => !GEO_MODES.includes(m)) || new Set(it.modes).size !== it.modes.length) {
    return `${f}.modes must be a non-empty subset of ${GEO_MODES.join(", ")}`;
  }
  for (const m of it.modes) {
    const q = m === "name" ? it.q_name : it.q_locate;
    if (!isStr(q, GEO_LIMITS.QUESTION_MAX, 1) || !q.trim()) return `${f}.q_${m} is required`;
  }
  if (it.hit_km !== undefined && it.hit_km !== null && (!Number.isFinite(it.hit_km)
      || it.hit_km < GEO_LIMITS.HIT_KM_MIN || it.hit_km > GEO_LIMITS.HIT_KM_MAX)) {
    return `${f}.hit_km must be between ${GEO_LIMITS.HIT_KM_MIN} and ${GEO_LIMITS.HIT_KM_MAX}`;
  }
  if (it.frame !== undefined && it.frame !== null && !validBbox(it.frame)) {
    return `${f}.frame must be [west, south, east, north]`;
  }
  return invalidWhere(it.where, `${f}.where`) ?? invalidGeometry(it.geometry, `${f}.geometry`);
}

export function invalidItems(items) {
  if (!Array.isArray(items)) return "items must be an array";
  if (items.length > GEO_LIMITS.ITEMS_MAX) return `at most ${GEO_LIMITS.ITEMS_MAX} items`;
  const keys = new Set();
  for (let i = 0; i < items.length; i++) {
    const bad = invalidItem(items[i], i);
    if (bad) return bad;
    if (keys.has(items[i].key)) return `items[${i}].key is duplicated`;
    keys.add(items[i].key);
  }
  return null;
}

// De cards.geo van één object in één vraagvorm.
export function cardGeo(it, mode) {
  const g = { type: it.geometry.type, coordinates: it.geometry.coordinates, mode, key: it.key, kind: it.kind };
  if (it.hit_km !== undefined && it.hit_km !== null) g.hit_km = it.hit_km;
  if (Array.isArray(it.where) && it.where.length) g.where = it.where;
  if (Array.isArray(it.frame)) g.frame = it.frame;
  return g;
}
