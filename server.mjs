// Webudgaven: viser siden, henter prognoser og advarsler og samler skibe fra Open Waters AIS. Ingen npm-pakker, og intet om brugerne gemmes.
import { createServer } from 'node:http';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MIN = 60_000, HOUR = 60 * MIN;
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', webmanifest: 'application/manifest+json', png: 'image/png' };
/** Kun disse kilder kan hentes gennem serveren: [begyndelsen af adressen, hvor længe svaret gælder]. */
const SOURCES = [
  ['https://opendataapi.dmi.dk/v1/forecastedr/collections/', 3 * HOUR],
  ['https://api.open-meteo.com/v1/forecast?', 2 * HOUR],
  ['https://marine-api.open-meteo.com/v1/marine?', 2 * HOUR],
  ['https://opendata-download-metfcst.smhi.se/api/category/snow1g/', HOUR / 2],
  ['https://api.met.no/weatherapi/locationforecast/2.0/complete?', HOUR / 2],
  ['https://niord.dma.dk/rest/public/v1/messages?', 10 * MIN],
];
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://api.open-meteo.com https://marine-api.open-meteo.com https://opendataapi.dmi.dk; manifest-src 'self'; font-src 'self' data:; " +
  "img-src 'self' data: https://tile.openstreetmap.org https://tiles.openseamap.org https://ows.emodnet-bathymetry.eu https://upload.wikimedia.org; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const digest = v => createHash('sha256').update(String(v)).digest(), same = (a, b) => timingSafeEqual(digest(a), digest(b));
const loginPage = wrong => `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sejlads</title><link rel="icon" href="/icon.png"><link rel="apple-touch-icon" href="/icon.png">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#D0E3EF;color:#10263B;font:17px/1.45 system-ui,sans-serif;padding:20px}form{background:#fff;border-radius:20px;padding:26px;width:100%;max-width:380px;display:grid;gap:14px}h1{margin:0;font-size:24px}label{display:grid;gap:6px}input{font:inherit;height:52px;border:1.5px solid #8CA3B3;border-radius:12px;padding:0 14px;width:100%}button{font:inherit;font-weight:700;height:52px;border:0;border-radius:12px;background:#0B4F7D;color:#fff}:focus-visible{outline:3px solid #10263B;outline-offset:2px}.fejl{margin:0;color:#B4231C;font-weight:600}</style></head>
<body><form method="post" action="/login"><h1>Sejlads</h1>${wrong ? `<p class="fejl" role="alert">${wrong}</p>` : ''}<label>Adgangskode<input name="kode" type="password" autocomplete="current-password" required autofocus></label><button>Åbn</button></form></body></html>`;
class Bad extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const kind = n => n === 30 ? 'Fiskeskib' : n === 36 ? 'Sejlbåd' : n === 37 ? 'Motorbåd' : [31, 32, 52].includes(n) ? 'Slæbebåd' : n === 35 ? 'Orlogsfartøj' : n === 50 ? 'Lodsbåd' : n === 51 ? 'Redningsfartøj'
  : n === 33 ? 'Uddybningsfartøj' : n === 34 ? 'Dykkerfartøj' : n === 53 ? 'Havnefartøj' : n === 55 ? 'Politi eller myndighed' : n === 58 ? 'Hospitalsskib' : n >= 40 && n < 50 ? 'Hurtigfærge' : n >= 60 && n < 70 ? 'Passagerskib' : n >= 70 && n < 80 ? 'Fragtskib' : n >= 80 && n < 90 ? 'Tankskib' : 'Skib';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const word = v => { const t = String(v ?? '').replace(/[@\u0000-\u001f]/g, '').trim().slice(0, 60); return t || undefined; };
/** Alt det øvrige, skibet selv har sendt. Tomme felter udelades. */
const facts = p => ({ mmsi: String(p.mmsi), imo: num(p.imo) > 1e6 ? p.imo : undefined, callsign: word(p.callsign), flag: /^[A-Z]{2}$/.test(p.flag) ? p.flag : undefined, code: num(p.type) || undefined, beam: num(p.beam) || undefined, draught: num(p.draught) || undefined,
  bow: num(p.to_bow) || undefined, stern: num(p.to_stern) || undefined, dest: word(p.destination), eta: /^\d\d-\d\d \d\d:\d\d$/.test(p.eta) ? p.eta : undefined, status: num(p.nav_status) ?? undefined, cog: num(p.cog) ?? undefined, heading: num(p.heading) ?? undefined, small: /ClassB|StaticDataReport/.test(p.msg_type) || undefined, src: p.source === 'aishub' ? 'AISHub' : word(p.source) && 'Open Waters' });
/** Svaret fra Open Waters (GeoJSON) til appens form. Felter, der mangler, er ukendte og gættes ikke. */
export function readShips(body) {
  if (!Array.isArray(body?.features)) throw new Error('Uventet svar fra Open Waters');
  return body.features.flatMap(f => {
    const p = f?.properties ?? {}, [lon, lat] = (f?.geometry?.coordinates ?? []).map(num), t = Date.parse(p.position_at), sog = num(p.sog);
    if (!p.mmsi || (p.kind && p.kind !== 'vessel') || lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Number.isFinite(t)) return [];
    return [{ id: String(p.mmsi), name: String(p.name ?? '').trim() || `MMSI ${p.mmsi}`, kind: kind(num(p.type)), length: Math.round(num(p.length) ?? 0), lat, lon, knots: sog ?? 0, course: num(p.cog) ?? num(p.heading) ?? 0, t, info: facts(p), ...(sog === null ? { vague: true } : {}) }];
  });
}

/** OpenSanctions samler landenes sanktionslister hver dag. Gratis til ikke-kommerciel brug (CC BY-NC 4.0). */
const LIST = 'https://data.opensanctions.org/datasets/latest/maritime/maritime.csv';
const BY = [[/^eu_/, 'EU'], [/^gb_/, 'Storbritannien'], [/^us_ofac/, 'USA'], [/^ua_/, 'Ukraine'], [/^ca_/, 'Canada'], [/^ch_/, 'Schweiz'], [/^un_/, 'FN'], [/^fr_/, 'Frankrig'], [/^be_/, 'Belgien'], [/^mc_/, 'Monaco']];
/** Et IMO-nummer har syv cifre, og det sidste er et kontrolciffer. */
export const imoOf = v => { const m = String(v ?? '').match(/^(?:IMO)?\s*(\d{7})$/i)?.[1]; return m && [...m.slice(0, 6)].reduce((n, d, i) => n + d * (7 - i), 0) % 10 === Number(m[6]) ? m : null; };
/** Kun skibe, der selv er sanktioneret eller regnet til skyggeflåden. Listen rummer også skibe, der blot er tilbageholdt i en havn, og de skal ikke mærkes. */
export function readList(csv) {
  const rows = [[]]; let cell = '', q = false;
  for (let i = 0; i < csv.length; i++) { const c = csv[i]; if (q) { if (c !== '"') cell += c; else if (csv[i + 1] === '"') { cell += c; i++; } else q = false; } else if (c === '"') q = true; else if (c === ',') { rows.at(-1).push(cell); cell = ''; } else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (c !== '\r') cell += c; }
  rows.at(-1).push(cell);
  const head = rows.shift(), [type, name, imo, risk, url, sets] = ['type', 'caption', 'imo', 'risk', 'url', 'datasets'].map(k => head.indexOf(k)), out = new Map();
  if ([type, name, imo, risk, url, sets].includes(-1)) throw new Error('Listen har fået en ny form');
  for (const r of rows) {
    const id = r[type] === 'VESSEL' && imoOf(r[imo]), tags = (r[risk] ?? '').split(';'), shadow = tags.includes('mare.shadow'); if (!id || !(shadow || tags.includes('sanction'))) continue;
    const old = out.get(id), from = (r[sets] ?? '').split(';'), by = BY.filter(([k]) => from.some(x => k.test(x))).map(x => x[1]);
    out.set(id, { shadow: shadow || !!old?.shadow, by: [...new Set([...(old?.by ?? []), ...by])], name: old?.name ?? r[name].slice(0, 60), url: old?.url ?? (/^https:\/\/www\.opensanctions\.org\//.test(r[url]) ? r[url] : undefined) });
  }
  if (!out.size) throw new Error('Listen er tom');
  return out;
}

/** Skibe sender navnet uden danske bogstaver og uden "skoleskibet" og lignende foran. Giver de stavemåder, der er værd at prøve. */
export const aisNames = raw => {
  const t = raw.toUpperCase().replace(/\s+/g, ' ').trim(), bare = t.replace(/^(SKOLESKIBET|KONGESKIBET|FREGATTEN|F\u00c6RGEN|M\/?S|M\/?V|M\/?Y|S\/?Y|M\/?F|M\/?T|S\/?S) /, '');
  const long = s => s.replace(/\u00c6/g, 'AE').replace(/[\u00d8\u00d6]/g, 'OE').replace(/\u00c5/g, 'AA').replace(/\u00dc/g, 'UE'), short = s => s.replace(/\u00c6/g, 'AE').replace(/[\u00d8\u00d6]/g, 'O').replace(/\u00c5/g, 'A').replace(/\u00dc/g, 'U');
  return [...new Set([long(bare), short(bare), long(t)])].map(s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
};

/** Top 10-skibe, der kan ventes på AIS: [id, navn på AIS, længde, type at lede efter først]. Lavet af app/map/build.mjs ud fra top10-data.ts. */
export const TOP = [["azzam","AZZAM",180.6,"36-37"],["fulk-al-salamah","FULK AL SALAMAH",164,"36-37"],["eclipse","ECLIPSE",162.5,"36-37"],["dubai","DUBAI",162,"36-37"],["blue","BLUE",160,"36-37"],["dilbar","DILBAR",156,"36-37"],["al-said","AL SAID",155,"36-37"],["prince-abdulaziz","PRINCE ABDULAZIZ",147,"36-37"],["opera","OPERA",146.4,"36-37"],["el-mahrousa","EL MAHROUSA",145.7,"36-37"],["nord","NORD",142,"36-37"],["dragonfly","DRAGONFLY",142,"36-37"],["yas","YAS",141,"36-37"],["scheherazade","SCHEHERAZADE",140,"36-37"],["solaris","SOLARIS",139.7,"36-37"],["crescent","CRESCENT",135.5,"36-37"],["flying-fox","FLYING FOX",136,"36-37"],["rising-sun","RISING SUN",138,"36-37"],["serene","SERENE",134,"36-37"],["foners","FONERS",41.5,"36-37"],["world-is-not-enough","WORLD IS NOT ENOUGH",42.4,"36-37"],["galeocerdo","GALEOCERDO",36,"36-37"],["ermis2","ERMIS",37.5,"36-37"],["silver-fast","SILVER FAST",77,"36-37"],["octopus","OCTOPUS",126.2,"36-37"],["ulysses","ULYSSES",116.1,"36-37"],["luna","LUNA",115,"36-37"],["le-grand-bleu","LE GRAND BLEU",112.8,"36-37"],["andromeda","ANDROMEDA",107.4,"36-37"],["arctic-p","ARCTIC P",87.6,"36-37"],["pacific","PACIFIC",85.2,"36-37"],["legend","LEGEND",77.4,"36-37"],["la-datcha","LA DATCHA",77,"36-37"],["yersin","YERSIN",76.6,"36-37"],["planet-nine","PLANET NINE",73.2,"36-37"],["ragnar","RAGNAR",68.2,"36-37"],["oe-corinthian","ORIENT EXPRESS CORIN",220,""],["club-med-2","CLUB MED 2",194,""],["wind-surf","WIND SURF",188,""],["golden-horizon","GOLDEN HORIZON",162.2,""],["sea-cloud-spirit","SEA CLOUD SPIRIT",138,""],["neoliner-origin","NEOLINER",136,""],["royal-clipper","ROYAL CLIPPER",134,""],["koru","KORU",127,"36-37"],["sedov","SEDOV",117.5,""],["black-pearl","BLACK PEARL",106.7,"36-37"],["eos","EOS",92.9,"36-37"],["sea-eagle-ii","SEA EAGLE II",81,"36-37"],["maltese-falcon","MALTESE FALCON",88,"36-37"],["athena","ATHENA",90,"36-37"],["aquijo","AQUIJO",86,"36-37"],["sybaris","BADIS",70,"36-37"],["vertigo","VERTIGO",67.2,"36-37"],["hetairos","HETAIROS",66.7,"36-37"],["m5","M5",75.2,"36-37"],["malizia","MALIZIA",18.3,""],["msc-irina","MSC IRINA",399.9,""],["cma-notre-dame","CMA CGM NOTRE DAME",399.9,""],["oocl-piraeus","OOCL PIRAEUS",399.9,""],["oocl-wisdom","OOCL WISDOM",399.9,""],["one-innovation","ONE INNOVATION",399.95,""],["msc-tessa","MSC TESSA",399.9,""],["ever-alot","EVER ALOT",399.9,""],["hmm-algeciras","HMM ALGECIRAS",399.9,""],["msc-gulsun","MSC GULSUN",399.9,""],["berlin-express","BERLIN EXPRESS",399.9,""],["cma-jacques-saade","CMA CGM JACQUES",399.9,""],["oocl-hong-kong","OOCL HONG KONG",399.9,""],["ever-given","EVER GIVEN",399.9,""],["msc-oscar","MSC OSCAR",395.4,""],["madrid-maersk","MADRID MAERSK",399,""],["mc-kinney","MAERSK MC-KINNEY",399,""],["emma-maersk","EMMA MAERSK",397.7,""],["gudrun-maersk","GUDRUN MAERSK",367.3,""],["berlin-maersk","BERLIN MAERSK",351,""],["ane-maersk","ANE MAERSK",350,""],["pearl-seaways","NORDIC PEARL",178,""],["crown-seaways","NORDIC CROWN",170,""],["dannebrog","DANNEBROG",78.4,""],["danmark","DANMARK",77,""],["icon","ICON OF THE SEAS",364.8,""],["star","STAR OF THE SEAS",364.8,""],["legend-seas","LEGEND OF THE SEAS",364.8,""],["wonder","WONDER OF THE SEAS",362,""],["allure","ALLURE OF THE SEAS",360,""],["oasis","OASIS OF THE SEAS",360,""],["msc-world-america","MSC WORLD AMERICA",333.3,""],["msc-world-europa","MSC WORLD EUROPA",333.3,""],["disney-adventure","DISNEY ADVENTURE",340.7,""],["harmony","HARMONY OF THE SEAS",362.1,""],["arvia","ARVIA",344.5,"60-69"],["symphony","SYMPHONY OF THE SEAS",361,""],["aidanova","AIDANOVA",337,""],["qm2","QUEEN MARY 2",345,""],["polar-star","POLAR STAR",122,""],["xue-long-2","XUE LONG 2",122.5,""],["attenborough","SIR DAVID ATTENBOROU",128.9,""],["polarstern","POLARSTERN",117.9,""],["nuyina","NUYINA",160.3,""],["healy","HEALY",128,""],["agulhas-ii","S.A.AGULHAS",134,""],["arktika","ARKTIKA",173.3,""],["50-let-pobedy","50 LET POBEDY",159.6,""],["stena-germanica","STENA GERMANICA",240,""],["viking-libra","VIKING LIBRA",239,""],["laura-maersk","LAURA MAERSK",172,""],["basto-electric","BASTO ELECTRIC",139.2,""],["china-zorrilla","CHINA ZORRILLA",130,""],["ningyuan-dian-kun","NING YUAN DIAN KUN",127.8,""],["cosco-green-water-01","COSCO GREEN WATER",119.8,""],["aurora","AURORA AF",111,""],["tycho-brahe","TYCHO BRAHE",111,""],["hydra","HYDRA",82.4,"60-69"],["yara-birkeland","YARA BIRKELAND",80,""],["ellen","ELLEN",59.4,"60-69"]];
/** Mange skibe deler navn, så længden skal også passe. */
export const isTop = ([, name, length], s) => { const f = t => t.toUpperCase().replace(/[^A-Z0-9]/g, ''), a = f(s.name), b = f(name); return (a === b || (b.length >= 9 && a.startsWith(b))) && (s.length ? Math.abs(s.length - length) <= Math.max(6, length * 0.08) : b.length >= 9); };

/** Her ledes der efter skyggeflåden, i den rækkefølge: [syd, vest, nord, øst]. Kyster og skibsruter, for midt på oceanerne er der ingen modtagere. */
export const WATERS = [[54, 8, 58.5, 16], [53.5, 16, 60.8, 30.5], [50.5, -2, 62, 8], [43, -11, 51, 0], [35, -11, 43, -5], [35, -5, 44.5, 10], [30, 10, 46, 20], [30, 20, 41, 37], [40.5, 27, 47.5, 42], [62, 4, 72, 42], [12, 32, 30, 44], [22, 47, 31, 62], [10, 43, 16, 54], [27, -19, 36, -5], [8, 62, 24, 78], [-2, 95, 8, 106], [0, 102, 23, 122], [23, 116, 42, 132], [30, 130, 46, 146], [5, 76, 16, 90], [15, 80, 23, 95], [18, -98, 31, -80], [8, -85, 27, -59], [-5, -6, 7, 14], [5, -20, 27, -12], [-36, 14, -28, 34], [25, -82, 45, -64], [-11, 105, 2, 125], [-25, -48, -1, -34]];
/** Deler et område i så få felter som muligt, der hver især må spørges på i ét kald. */
export const cells = ([s, w, n, e], room) => { const rows = Math.ceil((n - s) / Math.sqrt(room)), h = (n - s) / rows, cols = Math.ceil((e - w) * h / room), b = (e - w) / cols, r = v => Math.round(v * 1000) / 1000; return Array.from({ length: rows * cols }, (_, i) => { const y = Math.floor(i / cols), x = i % cols; return [r(s + y * h), r(w + x * b), r(s + (y + 1) * h), r(w + (x + 1) * b)]; }); };

/** Spisesteder ved havnene fra OpenStreetMap (ODbL). To servere, der er åbne for alle; den næste bruges, når den første ikke svarer. */
const EAT = ['https://ovp.dresel.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const eatery = 'nwr[amenity~"^(restaurant|cafe|fast_food|bar|pub|ice_cream)$"][name]';
export const eatQuery = (lat, lon) => `[out:json][timeout:25];nwr[leisure=marina](around:3500,${lat},${lon})->.m;.m out tags center 40;${eatery}(around.m:800);out tags center 250;${eatery}(around:1200,${lat},${lon});out tags center 700;`;
const capital = s => s.toLowerCase().replace(/(^|[ -])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
/** Kun hele navne, for de slås op på et øjeblik. Der prøves med stort i hvert ord, i det første og som skrevet. */
export const townQuery = name => { const names = new Set([name, capital(name), name[0].toUpperCase() + name.slice(1).toLowerCase()]); return `[out:json][timeout:25];(${[...names].map(n => `node[name="${n.replace(/[^\p{L}\p{M} .'’-]/gu, '')}"][place~"^(city|town|village|suburb|quarter|neighbourhood|hamlet|island)$"](34,-25,72,45);`).join('')});out 40;`; };
const RANK = ['city', 'town', 'village', 'suburb', 'island', 'quarter', 'hamlet', 'neighbourhood'];
export function readTowns(body) {
  if (!Array.isArray(body?.elements) || /error/i.test(body.remark ?? '')) throw new Error('Uventet svar fra OpenStreetMap');
  return { towns: body.elements.filter(e => num(e.lat) !== null && num(e.lon) !== null && word(e.tags?.name)).sort((a, b) => RANK.indexOf(a.tags.place) - RANK.indexOf(b.tags.place)).map(e => ({ name: word(e.tags.name), lat: e.lat, lon: e.lon })).slice(0, 20) };
}
const link = v => { const t = String(v ?? '').split(';')[0].trim(); if (!t) return undefined; try { const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : undefined; } catch { return undefined; } };
const metres = (a, b, c, d) => Math.hypot((a - c) * 111195, (b - d) * 111195 * Math.cos((a + c) / 2 * Math.PI / 180));
/** Svaret som en kort liste med det nærmeste først. Felter, der mangler, er ukendte og gættes ikke. */
export function readEat(body, lat, lon) {
  if (!Array.isArray(body?.elements) || /error/i.test(body.remark ?? '')) throw new Error('Uventet svar fra OpenStreetMap');
  const at = e => [num(e.lat ?? e.center?.lat), num(e.lon ?? e.center?.lon)], some = (t, ...k) => k.map(x => t[x]).find(v => v), one = new Map();
  for (const e of body.elements) { const [la, lo] = at(e); if (la !== null && lo !== null && e.tags) one.set(`${e.type[0]}${e.id}`, { t: e.tags, la, lo }); }
  const all = [...one], harbours = all.filter(([, e]) => e.t.leisure === 'marina').map(([, e]) => ({ name: word(some(e.t, 'name', 'seamark:name')) ?? 'Havn', lat: e.la, lon: e.lo })).sort((a, b) => metres(lat, lon, a.lat, a.lon) - metres(lat, lon, b.lat, b.lon));
  const places = all.filter(([, e]) => e.t.amenity && word(e.t.name) && !e.t['disused:amenity']).map(([id, { t, la, lo }]) => {
    const h = harbours.map(h => [metres(la, lo, h.lat, h.lon), h.name]).sort((a, b) => a[0] - b[0])[0], close = h && h[0] <= 1500 /* er havnen længere væk, er det byen, man har valgt */, street = [some(t, 'addr:street'), some(t, 'addr:housenumber')].filter(Boolean).join(' ');
    return JSON.parse(JSON.stringify({ id, name: word(t.name), kind: t.amenity, food: String(t.cuisine ?? '').split(/[;,]/).map(x => x.trim()).filter(x => /^[\p{L}_ -]{2,30}$/u.test(x)).slice(0, 3), lat: la, lon: lo, metres: Math.round(close ? h[0] : metres(la, lo, lat, lon)), harbour: close ? h[1] : undefined, street: word(street), city: word(t['addr:city']),
      phone: String(some(t, 'phone', 'contact:phone', 'contact:mobile') ?? '').split(/[;,]/)[0].replace(/[^+\d ()-]/g, '').trim().slice(0, 24) || undefined, web: link(some(t, 'website', 'contact:website', 'url')), book: link(some(t, 'reservation:website', 'website:booking', 'website:reservation', 'contact:booking', 'booking:website')), hours: String(t.opening_hours ?? '').slice(0, 160) || undefined, outside: /^(yes|terrace|garden|pedestrian_zone|sidewalk)$/.test(t.outdoor_seating ?? '') || undefined }));
  }).filter(p => p.metres <= 1500).sort((a, b) => a.metres - b.metres).slice(0, 120);
  return { harbours: harbours.slice(0, 20), places };
}

export function createWeb({ password = '', aisToken = '', contact: owner = '', pause = 1100, fetcher = fetch, now = Date.now, dir = new URL('./public/', import.meta.url) }) {
  const contact = owner.replace(/[^\x21-\x7e]/g, ''); // kun tegn, der må stå i en forespørgsel
  const files = new Map(readdirSync(dir).map(n => { const data = readFileSync(new URL(n, dir)), type = TYPES[n.split('.').pop()] ?? 'application/octet-stream'; return [`/${n}`, { type, data, zip: /png$/.test(n) ? null : gzipSync(data), tag: `W/"${createHash('sha256').update(data).digest('base64url').slice(0, 22)}"` }]; }));
  // Samme spørgsmål stilles kun én gang, uanset hvor mange der bruger appen.
  const kept = new Map(); let bytes = 0;
  const forget = k => { const o = kept.get(k); if (o) { bytes -= o.size; kept.delete(k); } };
  // DMI svarer "Server is busy" ved flere kald i sekundet, så de stilles i kø.
  let line = Promise.resolve(), waiting = 0;
  const turn = async f => { if (waiting > 40) throw new Bad(429, 'DMI har travlt'); waiting++; const mine = line.then(f).finally(() => { waiting--; }); line = mine.catch(() => {}).then(() => new Promise(r => setTimeout(r, pause))); return mine; };
  async function get(url) {
    const src = SOURCES.find(s => url.startsWith(s[0])); if (!src || new URL(url).href.length > 4000) throw new Bad(403, 'Kilden er ikke tilladt');
    const old = kept.get(url); if (old && now() - old.at < src[1]) return old.got;
    forget(url);
    const o = { at: now(), size: 0 };
    o.got = (async () => {
      const ask = () => fetcher(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': `Sejlads/1.0 ${contact || 'dk.skjaerven.sejlads'}`, Accept: 'application/json' } });
      const r = await (url.startsWith(SOURCES[0][0]) ? turn(ask) : ask());
      if (!r.ok) throw new Bad(r.status === 429 ? 429 : 502, `Kilden svarede ${r.status}`);
      const raw = Buffer.from(await r.arrayBuffer()); if (raw.length > 12e6) throw new Bad(502, 'Svaret er for stort');
      const zip = gzipSync(raw); if (kept.get(url) === o) { o.size = zip.length; bytes += zip.length; while (bytes > 60e6) forget(kept.keys().next().value); } return zip;
    })();
    o.got.catch(() => { if (kept.get(url) === o) forget(url); });
    kept.set(url, o); if (kept.size > 3000) forget(kept.keys().next().value);
    return o.got;
  }
  // Alle udsnit, nogen ser på, hentes i samme spørgsmål højst to gange i minuttet. Uden nøgle må de tilsammen fylde 100 kvadratgrader, med en gratis nøgle 400.
  const seen = new Map(), fleet = new Map(), REST = 30_000, ROOM = aisToken ? 380 : 95; let asked = -Infinity, busy = null, failed = false;
  const poll = () => busy ??= (async () => {
    asked = now(); for (const [k, v] of seen) if (now() - v.at > 3 * MIN) seen.delete(k);
    let room = ROOM; const ask = [...seen.values()].sort((a, b) => a.done - b.done).filter(b => { const a = (b.e - b.w) * (b.n - b.s); if (a > room) return false; room -= a; b.done = now(); return true; }).slice(0, 20); // de, der har ventet længst, først
    if (!ask.length) return;
    try {
      const r = await fetcher(`https://ais.openwaters.io/v1/vessels?${ask.map(b => `bbox=${b.s},${b.w},${b.n},${b.e}`).join('&')}&max_age=20m&max_age_moving=10m&kind=vessel`, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': `sejlads/1.0 (${contact})`, ...(aisToken ? { Authorization: `Bearer ${aisToken}` } : {}) } });
      if (!r.ok) throw new Error(`Open Waters svarede ${r.status}`);
      for (const s of readShips(await r.json())) { const o = fleet.get(s.id); if (!o || s.t >= o.t) fleet.set(s.id, s); } meet([...fleet.values()]); failed = false;
    } catch (e) { failed = true; console.error('Skibe:', e.message); }
    for (const [k, s] of fleet) if (now() - s.t > 25 * MIN) fleet.delete(k);
  })().finally(() => { busy = null; });
  // Listen over sanktionerede skibe hentes, når nogen ser på skibe, og fornyes én gang i døgnet.
  let list = null, listAt = 0, listTry = -Infinity, listBusy = null;
  const lists = () => {
    if (listBusy) return listBusy; if (now() - listTry < (list && now() - listAt < 24 * HOUR ? 24 * HOUR : 10 * MIN)) return Promise.resolve(); listTry = now();
    return listBusy = (async () => {
      const r = await fetcher(LIST, { signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': `Sejlads/1.0 ${contact || 'dk.skjaerven.sejlads'}` } });
      if (!r.ok) throw new Error(`OpenSanctions svarede ${r.status}`); const t = await r.text(); if (t.length > 40e6) throw new Error('Listen er for stor');
      list = readList(t); listAt = now();
    })().catch(e => console.error('Skyggeflåden:', e.message)).finally(() => { listBusy = null; });
  };
  const listState = () => ({ state: list ? 'ok' : listBusy ? 'henter' : 'fejl', n: list?.size ?? 0, at: listAt });
  const mark = x => { const l = x.info.imo && list?.get(imoOf(x.info.imo)); return l ? { ...x, listed: l } : x; };
  // Søgning. Open Waters kan slå op på begyndelsen af et navn og på MMSI. IMO-nummer og kaldesignal findes kun blandt de skibe, serveren selv har set.
  const met = new Map(), meet = l => { for (const s of l) { const o = met.get(s.id); if (!o || s.t >= o.t) { met.delete(s.id); met.set(s.id, { ...s, info: { ...o?.info, ...JSON.parse(JSON.stringify(s.info)) } }); } } for (const id of met.keys()) { if (met.size <= 20000) break; if (![...top.values()].includes(id)) met.delete(id); } return l; };
  const answers = new Map(); let spent = [];
  /** Højst 50 søgninger i minuttet for alle brugere tilsammen, og det samme opslag gentages ikke med det samme. */
  function look(path, life, room = 50, group = '') {
    const old = answers.get(path); if (old && now() - old.at < life) return old.got;
    const kind = path.includes('/track') ? 'spor' : group || 'opslag'; spent = spent.filter(x => now() - x.at < MIN); if (spent.filter(x => x.kind === kind).length >= room) throw new Bad(429, 'Der søges meget lige nu. Vent et minut.');
    spent.push({ kind, at: now() });
    const got = (async () => {
      const r = await fetcher(`https://ais.openwaters.io/v1/vessels${path}`, { signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': `sejlads/1.0 (${contact})`, ...(aisToken ? { Authorization: `Bearer ${aisToken}` } : {}) } });
      if (r.status === 404) return null; if (!r.ok) throw new Bad(r.status === 429 ? 429 : 502, `Open Waters svarede ${r.status}`); return r.json();
    })();
    got.catch(() => answers.delete(path)); answers.set(path, { at: now(), got }); if (answers.size > 500) answers.delete(answers.keys().next().value); return got;
  }
  const KINDS = { fragt: '70-79', tank: '80-89', passager: '60-69', sejl: '36-37', fisk: '30' };
  const inKind = (s, k) => { const c = s.info.code ?? 0; return !k || KINDS[k].split('-').reduce((a, x, i, l) => a && (l.length === 1 ? c === Number(x) : i ? c <= Number(x) : c >= Number(x)), true); };
  async function find(q) {
    if (!contact) throw new Bad(501, 'AIS er ikke sat til');
    const raw = (q.get('q') ?? '').trim().slice(0, 40), type = q.get('type') ?? ''; if (type && !Object.hasOwn(KINDS, type)) throw new Bad(400, 'Ukendt skibstype');
    const digits = raw.replace(/^(imo|mmsi)\s*/i, '').replace(/\s/g, ''), flat = t => t.toUpperCase().replace(/[^\p{L}\p{N}]/gu, ''), key = flat(raw), own = [...met.values(), ...fleet.values()].filter(s => inKind(s, type)); if (key.length < 2) throw new Bad(400, 'Skriv mindst to tegn');
    let hits = [], by = 'navn', failed = '';
    const ask = async p => { try { return meet(readShips((await look(p, 30_000)) ?? { features: [] })); } catch (e) { failed = e instanceof Bad ? e.message : 'Open Waters kan ikke svare lige nu'; return []; } };
    if (/^\d{9}$/.test(digits)) { by = 'mmsi'; hits = (await ask(`?mmsi=${digits}&max_age=all`)).concat(own.filter(s => s.id === digits)); }
    else if (/^\d{7}$/.test(digits) && !/^mmsi/i.test(raw)) { by = 'imo'; hits = own.filter(s => String(s.info.imo) === digits); }
    else {
      const names = [...new Set(aisNames(raw))]; for (const n of names) { if (n.length < 2) continue; hits.push(...await ask(`?q=${encodeURIComponent(n)}${type ? `&type=${KINDS[type]}` : ''}`)); if (hits.length || failed) break; }
      const alike = names.map(flat).filter(n => n.length > 1); hits.push(...own.filter(s => flat(s.info.callsign ?? '') === key || alike.some(n => flat(s.name).includes(n))));
    }
    await Promise.race([lists(), new Promise(r => setTimeout(r, 2000))]);
    const one = new Map(); for (const s of hits) { const o = one.get(s.id); if (!o || s.t > o.t) one.set(s.id, s); }
    const first = aisNames(raw).map(flat), order = s => (flat(s.info.callsign ?? '') === key || first.includes(flat(s.name)) ? 0 : first.some(n => flat(s.name).startsWith(n)) ? 1 : 2);
    if (!one.size && failed) throw new Bad(failed.includes('minut') ? 429 : 502, failed);
    return { by, ships: [...one.values()].filter(s => inKind(s, type)).sort((a, b) => order(a) - order(b) || b.t - a.t).slice(0, 50).map(mark) };
  }
  // Top 10-skibene i hele verden. Navnene slås op ét ad gangen første gang, og derefter spørges der kun til de fundne skibe, ti ad gangen.
  const top = new Map(), gone = new Map(), hints = new Map(); let wanted = -Infinity, first = '', working = null, round = -Infinity;
  const rest = ms => new Promise(r => setTimeout(r, ms)), left = () => TOP.filter(x => !top.has(x[0]) && !(now() - (gone.get(x[0]) ?? -Infinity) < 6 * HOUR));
  const resolve = async x => { for (const type of x[3] ? [`&type=${x[3]}`, ''] : ['']) { const s = meet(readShips((await look(`?q=${encodeURIComponent(x[1])}${type}`, MIN, 45, 'top')) ?? { features: [] })).filter(s => isTop(x, s)).sort((a, b) => b.t - a.t)[0]; if (s) { top.set(x[0], s.id); return; } } gone.set(x[0], now()); };
  const work = () => working ??= (async () => {
    let bad = 0;
    while (now() - wanted < 2 * MIN && bad < 5) {
      const l = left(), x = l.find(x => x[0] === first) ?? l[0];
      try {
        if (hints.size) { // browserens gæt på MMSI. Navn og længde skal stadig passe
          const some = [...hints].slice(0, 10); for (const [id] of some) hints.delete(id);
          const got = meet(readShips((await look(`?mmsi=${some.map(h => h[1]).join()}&max_age=all`, MIN, 45, 'top')) ?? { features: [] })); for (const [id, m] of some) { const s = got.find(s => s.id === m); if (s && isTop(TOP.find(x => x[0] === id), s)) { top.set(id, m); gone.delete(id); } }
        } else if (x) await resolve(x);
        else if (now() - round > 5 * MIN) { round = now(); const ids = [...top.values()]; for (let i = 0; i < ids.length; i += 10) { meet(readShips((await look(`?mmsi=${ids.slice(i, i + 10).join()}&max_age=all`, MIN, 45, 'top')) ?? { features: [] })); await rest(pause * 4); } }
        else return;
        bad = 0;
      } catch (e) { if (e.status !== 429) { bad++; console.error('Top 10:', e.message); } await rest(pause * 5); }
      await rest(pause);
    }
  })().finally(() => { working = null; });
  async function best(q) {
    if (!contact) throw new Bad(501, 'AIS er ikke sat til'); wanted = now(); const f = q.get('first') ?? '', known = () => !f || top.has(f) || gone.has(f) || !TOP.some(x => x[0] === f); if (f) first = f;
    for (const h of (q.get('ids') ?? '').slice(0, 8000).split(',')) { const [, id, m] = h.match(/^([\w-]+):(\d{9})$/) ?? []; if (id && !top.has(id) && TOP.some(x => x[0] === id)) hints.set(id, m); }
    work(); for (let i = 0; i < 40 && (!known() || (i < 8 && !top.size && left().length)); i++) await rest(Math.min(200, pause)); await Promise.race([lists(), rest(1000)]);
    return { ships: [...top].flatMap(([id, mmsi]) => { const s = met.get(mmsi); return s ? [{ ...mark(s), top: id }] : []; }), missing: TOP.map(x => x[0]).filter(id => !top.has(id) && gone.has(id)), left: left().length };
  }
  // Skyggeflåden i hele verden. Ét felt ad gangen, og kun mens nogen kigger. Kun skibe fra listen gemmes.
  const CELLS = WATERS.flatMap(a => cells(a, ROOM)), dark = new Map(); let nosy = -Infinity, spot = 0, lap = -Infinity, lapped = false, scanning = null;
  const scan = () => scanning ??= (async () => {
    let bad = 0; await lists();
    while (list && now() - nosy < 2 * MIN && bad < 5) {
      if (spot >= CELLS.length) { spot = 0; lapped = true; lap = now(); }
      if (lapped && spot === 0 && now() - lap < 10 * MIN) return;
      try { for (const s of readShips((await look(`?bbox=${CELLS[spot].join()}&type=70-89&max_age=30m&kind=vessel`, MIN, 10, 'felt')) ?? { features: [] })) { const m = mark(s); if (m.listed) { dark.set(s.id, m); meet([s]); } } spot++; bad = 0; }
      catch (e) { if (e.status !== 429) { console.error('Skyggeflåden, felt:', e.message); if (++bad % 2 === 0) spot++; } await rest(pause * 4); }
      await rest(pause);
    }
  })().finally(() => { scanning = null; });
  async function shadow() {
    if (!contact) throw new Bad(501, 'AIS er ikke sat til'); nosy = now(); for (const s of fleet.values()) { const m = mark(s), o = dark.get(s.id); if (m.listed && (!o || s.t > o.t)) dark.set(s.id, m); }
    scan(); await Promise.race([lists(), rest(6000)]); if (list && !dark.size && !lapped) await rest(Math.min(1500, pause * 2));
    for (const [id, s] of dark) if (now() - s.t > 24 * HOUR || !mark({ ...s, listed: undefined }).listed) dark.delete(id); // for gammel, eller taget af listen igen
    return { ships: [...dark.values()], left: lapped ? 0 : CELLS.length - spot, total: CELLS.length, list: listState() };
  }
  /** Alt om ét skib og dets spor det seneste døgn. */
  async function vessel(q) {
    if (!contact) throw new Bad(501, 'AIS er ikke sat til'); const id = q.get('mmsi') ?? ''; if (!/^\d{9}$/.test(id)) throw new Bad(400, 'MMSI skal have ni cifre');
    const [f, t] = await Promise.all([look(`/${id}`, 30_000), (async () => look(`/${id}/track`, 5 * MIN, 10))().catch(() => null)]);
    const p = f?.properties ?? {}, known = met.get(id), extra = p.particulars && typeof p.particulars === 'object' ? p.particulars : {}, ship = f ? meet(readShips({ features: [{ ...f, properties: { mmsi: id, kind: 'vessel', ...extra, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null && v !== '')) } }] }))[0] : null;
    if (!ship && !known) throw new Bad(404, 'Skibet er ikke fundet');
    const g = t?.geometry, line = g?.type === 'LineString' ? g.coordinates : []; return { ship: mark(ship && met.get(id) ? met.get(id) : ship ?? known), track: line.filter(c => Array.isArray(c) && num(c[0]) !== null && num(c[1]) !== null).map(([x, y]) => [y, x]) };
  }
  async function ships(q) {
    if (!contact) throw new Bad(501, 'AIS er ikke sat til'); // Open Waters kræver en kontakt i hvert kald
    const [w, s, e, n] = ['w', 's', 'e', 'n'].map(k => (q.get(k) ? Number(q.get(k)) : NaN));
    if (![w, s, e, n].every(Number.isFinite) || w >= e || s >= n || Math.abs(w) > 180 || Math.abs(e) > 180 || Math.abs(s) > 90 || Math.abs(n) > 90 || Math.ceil(e - w + 1) * Math.ceil(n - s + 1) > ROOM) throw new Bad(400, 'Udsnittet er for stort');
    // Udsnittet rundes ud, så små flytninger af kortet ikke giver nye spørgsmål.
    const b = { w: Math.floor(w * 2) / 2, s: Math.floor(s * 2) / 2, e: Math.ceil(e * 2) / 2, n: Math.ceil(n * 2) / 2 }, key = Object.values(b).join(), old = seen.get(key);
    seen.set(key, { ...b, at: now(), done: old?.done ?? 0 }); if (seen.size > 500) seen.delete(seen.keys().next().value);
    // Et nyt udsnit må spørge med det samme, dog højst hvert femte sekund.
    if (now() - asked > (old?.done ? REST : 5000)) await poll(); else if (busy) await busy;
    if (failed && !fleet.size) throw new Bad(502, 'Skibene kan ikke hentes lige nu');
    await Promise.race([lists(), new Promise(r => setTimeout(r, 6000))]);
    const few = q.get('skygge') === '1';
    const cx = (w + e) / 2, cy = (s + n) / 2;
    return [...fleet.values()].filter(x => x.lon >= w && x.lon <= e && x.lat >= s && x.lat <= n).map(mark).filter(x => !few || x.listed).sort((x, y) => !!y.listed - !!x.listed || Math.hypot(x.lon - cx, x.lat - cy) - Math.hypot(y.lon - cx, y.lat - cy)).slice(0, 250);
  }
  // Spisesteder gemmes i en uge, og en server, der har travlt, får fred i ti minutter.
  const meals = new Map(), tired = new Map(); let mealsAsked = [];
  async function eat(q) {
    const [lat, lon] = ['lat', 'lon'].map(k => (q.get(k) ? Math.round(Number(q.get(k)) * 200) / 200 : NaN)); if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 34 || lat > 72 || lon < -25 || lon > 45) throw new Bad(400, 'Stedet er uden for Europa');
    const key = `${lat},${lon}`, old = meals.get(key); if (old && (old.busy || now() - old.at < 7 * 24 * HOUR)) return old.got;
    if (!room()) { if (old) return old.got; throw new Bad(429, 'Der søges meget lige nu. Vent et minut.'); }
    const o = { at: now(), busy: true }; o.got = osm(eatQuery(lat, lon), body => readEat(body, lat, lon)).catch(e => { if (old) return old.got; throw e; });
    o.got.then(() => { o.busy = false; }, () => { if (meals.get(key) === o) meals.delete(key); }); meals.set(key, o); if (meals.size > 400) meals.delete(meals.keys().next().value); return o.got;
  }
  /** Højst tolv opslag i minuttet for alle brugere tilsammen. */
  const room = () => { mealsAsked = mealsAsked.filter(t => now() - t < MIN); if (mealsAsked.length >= 12) return false; mealsAsked.push(now()); return true; };
  async function osm(query, read) {
    for (const u of EAT) {
      if (now() - (tired.get(u) ?? -Infinity) < 10 * MIN) continue;
      try {
        const r = await fetcher(u, { method: 'POST', body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(28_000), headers: { 'User-Agent': `Sejlads/1.0 ${contact || 'dk.skjaerven.sejlads'}` } });
        if (!r.ok) throw new Error(`svarede ${r.status}`); return read(await r.json());
      } catch (e) { tired.set(u, now()); console.error('OpenStreetMap:', new URL(u).hostname, e.message); }
    }
    throw new Bad(502, 'OpenStreetMap kan ikke svare lige nu');
  }
  /** Små byer og bydele, der ikke står på appens egen liste. Kun når brugeren selv beder om det. */
  const spots = new Map();
  async function town(q) {
    const name = (q.get('q') ?? '').trim().replace(/\s+/g, ' '); if (!/^[\p{L}][\p{L}\p{M} .'’-]{1,49}$/u.test(name)) throw new Bad(400, 'Skriv navnet på en by');
    const key = name.toLowerCase(), old = spots.get(key); if (old && now() - old.at < 7 * 24 * HOUR) return old.got;
    if (!room()) throw new Bad(429, 'Der søges meget lige nu. Vent et minut.');
    const o = { at: now(), got: osm(townQuery(name), readTowns) }; o.got.catch(() => { if (spots.get(key) === o) spots.delete(key); }); spots.set(key, o); if (spots.size > 500) spots.delete(spots.keys().next().value); return o.got;
  }
  /** Spørger hver kilde om et sted i Øresund og viser, om svaret kan bruges. */
  async function check() {
    const json = async u => JSON.parse(gunzipSync(await get(u)));
    const count = (list, word) => { if (!Array.isArray(list)) throw new Error('uventet svar'); return `${list.length} ${word}`; };
    const all = [
      ['Vind fra Sverige (SMHI)', async () => count((await json('https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/12.60/lat/55.90/data.json')).timeSeries, 'tidspunkter')],
      ['Vind fra Norge (MET Norge)', async () => count((await json('https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=55.90&lon=12.60')).properties?.timeseries, 'tidspunkter')],
      ['Advarsler (Søfartsstyrelsen)', async () => count(await json('https://niord.dma.dk/rest/public/v1/messages?lang=da&domain=niord-nw&domain=niord-fe'), 'advarsler')],
      ['Skibe i Øresund (Open Waters)', async () => { const l = await ships(new URLSearchParams({ w: 12.4, s: 55.7, e: 12.9, n: 56.1 })); if (!l.length) throw new Error('ingen skibe'); return `${l.length} skibe`; }],
      ['Skibssøgning (Open Waters)', async () => { const l = (await find(new URLSearchParams({ q: 'NORDIC PEARL' }))).ships; if (!l.length) throw new Error('fandt ikke Nordic Pearl'); return `${l[0].name} set ${new Date(l[0].t).toLocaleString('da-DK', { timeZone: 'Europe/Copenhagen', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}`; }],
      ['Spisesteder i Ebeltoft (OpenStreetMap)', async () => { const l = await eat(new URLSearchParams({ lat: 56.195, lon: 10.675 })); if (!l.places.length) throw new Error('ingen steder'); return `${l.places.length} steder ved ${l.harbours.length} havne`; }],
      ['Små byer: Virum (OpenStreetMap)', async () => { const l = (await town(new URLSearchParams({ q: 'Virum' }))).towns; if (!l.length) throw new Error('fandt ikke Virum'); return `${l[0].name} fundet`; }],
      ['Skyggeflåden (OpenSanctions)', async () => { await lists(); if (!list) throw new Error('listen kunne ikke hentes'); const all = [...list.values()], n = all.filter(x => x.shadow).length; if (!n) throw new Error('ingen skibe er mærket som skyggeflåde'); return `${n} skibe i skyggeflåden og ${all.length - n} andre sanktionerede`; }],
    ];
    const rows = await Promise.all(all.map(async ([name, f]) => { try { return [name, true, await f()]; } catch (e) { return [name, false, String(e.message)]; } })), esc = t => t.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`), bad = rows.filter(x => !x[1]).length;
    return `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tjek af Sejlads</title><style>body{margin:0;background:#EDF2F5;color:#10263B;font:17px/1.45 system-ui,sans-serif;padding:20px}main{max-width:560px;margin:auto}h1{font-size:24px}ul{list-style:none;margin:0;padding:0 16px;background:#fff;border-radius:16px}li{padding:12px 0;border-top:1px solid #D8E1E8}li:first-child{border:0}b{color:#1F6B3B}.x b{color:#B4231C}small{display:block;color:#4C6375;font-size:15px;overflow-wrap:anywhere}a{color:#0B4F7D;font-weight:600}</style></head>
<body><main data-bad="${bad}"><h1>Tjekker kilderne</h1><ul>${rows.map(([n, k, t]) => `<li${k ? '' : ' class="x"'}><b>${k ? 'Virker' : 'Fejl'}</b> ${n}<small>${esc(t)}</small></li>`).join('')}</ul><p><a href="/">Åbn appen</a></p></main><script src="/tjek.js"></script></body></html>`;
  }
  // Fælles adgangskode. Cookien er en underskrift og ikke selve koden, og den dør, når koden skiftes.
  const pass = password && createHmac('sha256', password).update('sejlads-adgang').digest('hex'); let tries = [];
  const inside = req => !pass || (req.headers.cookie ?? '').split(/;\s*/).some(c => c.startsWith('adgang=') && same(c.slice(7), pass));
  const typed = async req => { let t = ''; for await (const c of req) { t += c; if (t.length > 2000) throw new Bad(413, 'For stor'); } return new URLSearchParams(t).get('kode') ?? ''; };
  return createServer(async (req, res) => {
    const send = (status, type, data, extra = {}) => { res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Cache-Control': 'no-store', ...extra }); res.end(req.method === 'HEAD' ? undefined : data); };
    const zipped = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
    try {
      const u = new URL(req.url, 'http://x'), page = (status, wrong) => send(status, TYPES.html, loginPage(wrong), { 'Content-Security-Policy': CSP });
      if (pass && req.method === 'POST' && u.pathname === '/login') {
        const code = await typed(req); tries = tries.filter(t => now() - t < MIN); if (tries.length >= 20) return page(429, 'For mange forsøg. Vent et minut.');
        if (!same(code.trim(), password)) { tries.push(now()); return page(401, 'Koden er forkert.'); }
        return send(303, TYPES.html, '', { Location: '/', 'Set-Cookie': `adgang=${pass}; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new Bad(405, 'Ikke tilladt');
      if (u.pathname === '/health') return send(200, TYPES.json, '{"ok":true}');
      if (!inside(req) && !['/icon.png', '/app.webmanifest'].includes(u.pathname)) { if (u.pathname === '/') return page(200); if (u.pathname === '/login') return send(303, TYPES.html, '', { Location: '/' }); throw new Bad(401, 'Log ind først'); }
      if (u.pathname === '/login') return send(303, TYPES.html, '', { Location: '/' });
      if (u.pathname.startsWith('/api/') && !['same-origin', undefined].includes(req.headers['sec-fetch-site'])) throw new Bad(403, 'Kun for appen');
      if (u.pathname === '/api/hent') { const zip = await get(u.searchParams.get('u') ?? ''); return zipped ? send(200, TYPES.json, zip, { 'Content-Encoding': 'gzip' }) : send(200, TYPES.json, gunzipSync(zip)); }
      if (u.pathname === '/api/skibe') return send(200, TYPES.json, await ships(u.searchParams).then(l => JSON.stringify({ ships: l, list: listState() })));
      if (u.pathname === '/api/mad') return send(200, TYPES.json, JSON.stringify(await eat(u.searchParams)));
      if (u.pathname === '/api/by') return send(200, TYPES.json, JSON.stringify(await town(u.searchParams)));
      if (u.pathname === '/api/find') return send(200, TYPES.json, JSON.stringify(await find(u.searchParams)));
      if (u.pathname === '/api/top') return send(200, TYPES.json, JSON.stringify(await best(u.searchParams)));
      if (u.pathname === '/api/skygge') return send(200, TYPES.json, JSON.stringify(await shadow()));
      if (u.pathname === '/api/skib') return send(200, TYPES.json, JSON.stringify(await vessel(u.searchParams)));
      if (u.pathname === '/tjek') return send(200, TYPES.html, await check(), { 'Content-Security-Policy': CSP });
      const f = files.get(u.pathname === '/' ? '/index.html' : u.pathname); if (!f) throw new Bad(404, 'Findes ikke');
      // Browseren spørger, om filen er den samme som sidst. Er den det, sendes den ikke igen.
      const keep = { 'Cache-Control': 'no-cache', ETag: f.tag, Vary: 'Accept-Encoding' };
      if ((req.headers['if-none-match'] ?? '').split(/,\s*/).some(t => t.replace(/^W\//, '') === f.tag.slice(2))) return send(304, f.type, '', keep);
      const z = zipped && f.zip; send(200, f.type, z || f.data, { ...keep, 'Content-Security-Policy': CSP, 'Permissions-Policy': 'geolocation=(self)', ...(z ? { 'Content-Encoding': 'gzip' } : {}) });
    } catch (e) {
      if (!(e instanceof Bad)) console.error(e.message);
      if (!res.headersSent) send(e.status || 502, TYPES.json, JSON.stringify({ error: e instanceof Bad ? e.message : 'Kan ikke hentes lige nu' }));
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PASSWORD = '', AIS_TOKEN = '', CONTACT = '', PORT = '8080' } = process.env;
  createWeb({ password: PASSWORD.trim(), aisToken: AIS_TOKEN.trim(), contact: CONTACT }).listen(Number(PORT), () => console.log(`Webudgaven kører på port ${PORT}. Skibe: ${CONTACT ? 'til' : 'fra (CONTACT mangler)'}. Adgangskode: ${PASSWORD ? 'til' : 'FRA, alle kan åbne siden'}`));
}
