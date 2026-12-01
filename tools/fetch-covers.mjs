// Scarica le copertine degli album da iTunes Search API.
// Uso: node tools/fetch-covers.mjs        (riprende da dove si era fermato)
//      node tools/fetch-covers.mjs --retry (riprova anche gli album non trovati)
//
// Output:
//   covers/<slug>.jpg      immagini 500x500
//   covers.js              const COVERS = { "artista|titolo": "covers/slug.jpg", ... }
//   tools/covers-cache.json  risultati delle ricerche (per riprendere)
//   tools/covers-report.txt  album non trovati o con abbinamento incerto
//
// Correzioni manuali in tools/covers-overrides.json:
//   { "Artista|Titolo": "https://url-immagine.jpg" }   usa quell'immagine
//   { "Artista|Titolo": 123456789 }                    usa quel collectionId iTunes
//   { "Artista|Titolo": null }                         nessuna copertina
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'covers');
const CACHE = path.join(ROOT, 'tools', 'covers-cache.json');
const OVERRIDES = path.join(ROOT, 'tools', 'covers-overrides.json');
const REPORT = path.join(ROOT, 'tools', 'covers-report.txt');
const SIZE = 500;
const DELAY = 3200; // iTunes limita a ~20 richieste al minuto
const RETRY = process.argv.includes('--retry');

const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'albums.js'), 'utf8') + ';this.DATA=DATA;', ctx);
const DATA = ctx.DATA;

const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};
const overrides = fs.existsSync(OVERRIDES) ? JSON.parse(fs.readFileSync(OVERRIDES, 'utf8')) : {};
fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const key = d => `${d.a}|${d.t}`;
const norm = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|and|e)\b/g, ' ').replace(/\s+/g, ' ').trim();
const slug = s => norm(s).replace(/ /g, '-').slice(0, 80) || 'x';
const words = s => new Set(norm(s).split(' ').filter(Boolean));
const overlap = (a, b) => { const A = words(a), B = words(b); if (!A.size || !B.size) return 0;
  let n = 0; A.forEach(w => B.has(w) && n++); return n / Math.min(A.size, B.size); };

function titleScore(want, got) {
  const truncated = /\.\.$|\.$/.test(want.trim());
  const w = norm(want), g = norm(got);
  if (w === g) return 1;
  if (truncated && g.startsWith(w)) return 0.95;
  if (g.startsWith(w) || w.startsWith(g)) return 0.85;
  return overlap(want, got) * 0.8;
}
function artistScore(want, got) {
  const w = norm(want), g = norm(got);
  if (w === g) return 1;
  if (g.includes(w) || w.includes(g)) return 0.85;
  return overlap(want, got) * 0.8;
}

let last = 0;
async function itunes(params) {
  const wait = last + DELAY - Date.now(); if (wait > 0) await sleep(wait);
  last = Date.now();
  const url = 'https://itunes.apple.com/search?' + new URLSearchParams({ entity: 'album', limit: '25', ...params });
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url);
    if (r.ok) return (await r.json()).results || [];
    if (r.status === 403 || r.status === 429) { console.log(`  limite raggiunto, attendo ${30 * (i + 1)}s…`); await sleep(30000 * (i + 1)); continue; }
    throw new Error(`HTTP ${r.status}`);
  }
  throw new Error('troppi tentativi');
}

function best(d, results) {
  let top = null;
  for (const r of results) {
    if (!r.artworkUrl100) continue;
    const a = artistScore(d.a, r.artistName), t = titleScore(d.t.replace(/\.+$/, ''), r.collectionName);
    let s = a * 0.45 + t * 0.55;
    const y = r.releaseDate ? +r.releaseDate.slice(0, 4) : null;
    if (y === d.y) s += 0.05;
    if (/live|karaoke|tribute|instrumental/i.test(r.collectionName) && !/live|karaoke|tribute|instrumental/i.test(d.t)) s -= 0.1;
    if (a < 0.5) s -= 0.3;
    if (!top || s > top.score) top = { score: +s.toFixed(3), id: r.collectionId, artist: r.artistName, title: r.collectionName, year: y, art: r.artworkUrl100 };
  }
  return top;
}

async function search(d) {
  const t = d.t.replace(/\.+$/, '');
  const tries = [
    { term: `${d.a} ${t}`, country: 'it' },
    { term: `${d.a} ${t}`, country: 'us' },
    { term: t, country: 'it' },
    { term: t, country: 'us' },
  ];
  let top = null;
  for (const p of tries) {
    const b = best(d, await itunes(p));
    if (b && (!top || b.score > top.score)) top = b;
    if (top && top.score >= 0.8) break;
  }
  return top;
}

async function lookup(id) {
  const wait = last + DELAY - Date.now(); if (wait > 0) await sleep(wait);
  last = Date.now();
  const r = await fetch(`https://itunes.apple.com/lookup?id=${id}`);
  const j = await r.json(); const x = j.results?.[0];
  return x ? { score: 1, id: x.collectionId, artist: x.artistName, title: x.collectionName, art: x.artworkUrl100, manual: true } : null;
}

async function download(url, file) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download HTTP ${r.status}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}

const MIN = 0.62;
const used = new Set();
const covers = {};
const report = [];
let i = 0;
for (const d of DATA) {
  i++;
  const k = key(d);
  let file = slug(`${d.a} ${d.t}`);
  while (used.has(file)) file += '-2';
  used.add(file);
  const rel = `covers/${file}.jpg`, abs = path.join(ROOT, rel);

  try {
    let m;
    if (k in overrides) {
      const o = overrides[k];
      if (o === null) { report.push(`ESCLUSO     ${k}`); continue; }
      m = typeof o === 'number' ? await lookup(o) : { score: 1, art: o, manual: true, direct: true };
      if (cache[k]?.art !== m?.art && fs.existsSync(abs)) fs.unlinkSync(abs);
      cache[k] = m;
    } else if (k in cache && !(RETRY && (!cache[k] || cache[k].score < MIN))) {
      m = cache[k];
    } else {
      process.stdout.write(`[${i}/${DATA.length}] ${k} … `);
      m = await search(d);
      cache[k] = m;
      fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1));
      console.log(m ? `${m.score} → ${m.artist} – ${m.title}` : 'nessun risultato');
    }

    if (!m || m.score < MIN) {
      report.push(`NON TROVATO ${k}${m ? `   (migliore: ${m.artist} – ${m.title}, ${m.score})` : ''}`);
      continue;
    }
    if (!m.manual && m.score < 0.85) report.push(`DA VERIFICARE ${k}   → ${m.artist} – ${m.title} (${m.score}) [${rel}]`);
    if (!fs.existsSync(abs)) {
      const url = m.direct ? m.art : m.art.replace(/\/\d+x\d+bb\.jpg$/, `/${SIZE}x${SIZE}bb.jpg`);
      await download(url, abs);
    }
    covers[k] = rel;
  } catch (e) {
    console.log(`  errore su ${k}: ${e.message}`);
    report.push(`ERRORE      ${k}: ${e.message}`);
  }
}

fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1));
fs.writeFileSync(path.join(ROOT, 'covers.js'),
  '// Generato da tools/fetch-covers.mjs\nconst COVERS = ' + JSON.stringify(covers, null, 1) + ';\n');
fs.writeFileSync(REPORT, report.sort().join('\n') + '\n');
console.log(`\nCopertine: ${Object.keys(covers).length}/${DATA.length}. Report: tools/covers-report.txt`);
