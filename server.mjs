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
  "img-src 'self' data: https://tile.openstreetmap.org https://tiles.openseamap.org https://ows.emodnet-bathymetry.eu; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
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

export function createWeb({ password = '', aisToken = '', contact: owner = '', pause = 1100, fetcher = fetch, now = Date.now, dir = new URL('./public/', import.meta.url) }) {
  const contact = owner.replace(/[^\x21-\x7e]/g, ''); // kun tegn, der må stå i en forespørgsel
  const files = new Map(readdirSync(dir).map(n => { const data = readFileSync(new URL(n, dir)), type = TYPES[n.split('.').pop()] ?? 'application/octet-stream'; return [`/${n}`, { type, data, zip: /png$/.test(n) ? null : gzipSync(data) }]; }));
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
  const met = new Map(), meet = l => { for (const s of l) { const o = met.get(s.id); if (!o || s.t >= o.t) { met.delete(s.id); met.set(s.id, { ...s, info: { ...o?.info, ...JSON.parse(JSON.stringify(s.info)) } }); } } while (met.size > 20000) met.delete(met.keys().next().value); return l; };
  const answers = new Map(); let spent = [];
  /** Højst 60 opslag i minuttet for alle brugere tilsammen, og det samme opslag gentages ikke med det samme. */
  function look(path, life, room = 60) {
    const old = answers.get(path); if (old && now() - old.at < life) return old.got;
    const kind = path.includes('/track') ? 'spor' : 'opslag'; spent = spent.filter(x => now() - x.at < MIN); if (spent.filter(x => x.kind === kind).length >= room) throw new Bad(429, 'Der søges meget lige nu. Vent et minut.');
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
  /** Spørger hver kilde om et sted i Øresund og viser, om svaret kan bruges. */
  async function check() {
    const json = async u => JSON.parse(gunzipSync(await get(u)));
    const count = (list, word) => { if (!Array.isArray(list)) throw new Error('uventet svar'); return `${list.length} ${word}`; };
    const all = [
      ['Vind fra Sverige (SMHI)', async () => count((await json('https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/12.60/lat/55.90/data.json')).timeSeries, 'tidspunkter')],
      ['Vind fra Norge (MET Norge)', async () => count((await json('https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=55.90&lon=12.60')).properties?.timeseries, 'tidspunkter')],
      ['Advarsler (Søfartsstyrelsen)', async () => count(await json('https://niord.dma.dk/rest/public/v1/messages?lang=da&domain=niord-nw&domain=niord-fe'), 'advarsler')],
      ['Skibe i Øresund (Open Waters)', async () => { const l = await ships(new URLSearchParams({ w: 12.4, s: 55.7, e: 12.9, n: 56.1 })); if (!l.length) throw new Error('ingen skibe'); return `${l.length} skibe`; }],
      ['Skibssøgning (Open Waters)', async () => { const l = (await find(new URLSearchParams({ q: 'PEARL SEAWAYS' }))).ships; if (!l.length) throw new Error('fandt ikke Pearl Seaways'); return `${l[0].name} set ${new Date(l[0].t).toLocaleString('da-DK', { timeZone: 'Europe/Copenhagen', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}`; }],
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
      if (u.pathname === '/api/find') return send(200, TYPES.json, JSON.stringify(await find(u.searchParams)));
      if (u.pathname === '/api/skib') return send(200, TYPES.json, JSON.stringify(await vessel(u.searchParams)));
      if (u.pathname === '/tjek') return send(200, TYPES.html, await check(), { 'Content-Security-Policy': CSP });
      const f = files.get(u.pathname === '/' ? '/index.html' : u.pathname); if (!f) throw new Bad(404, 'Findes ikke');
      const z = zipped && f.zip; send(200, f.type, z || f.data, { 'Cache-Control': 'no-cache', 'Content-Security-Policy': CSP, 'Permissions-Policy': 'geolocation=(self)', Vary: 'Accept-Encoding', ...(z ? { 'Content-Encoding': 'gzip' } : {}) });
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
