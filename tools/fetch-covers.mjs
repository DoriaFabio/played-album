// Scarica le copertine degli album da iTunes Search API e, per gli album che
// iTunes non trova o abbina male, da Deezer (API pubblica, senza chiavi).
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
//   { "Artista|Titolo": "deezer:123456" }              usa quell'album Deezer
//                                                      (l'ID è nell'URL deezer.com/album/<id>)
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
const DELAY = 3200;        // iTunes limita a ~20 richieste al minuto
const DEEZER_DELAY = 250;  // Deezer limita a 50 richieste ogni 5 secondi
const GOOD = 0.85;         // sotto questo punteggio l'abbinamento è "da verificare"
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
// Versione per i confronti: se norm() svuota il testo (titoli tutti tra
// parentesi come "(((Ultrasound)))", o fatti di simboli come "+" e "="),
// ripiega su una normalizzazione più leggera, e infine sul testo così com'è.
// Testi in alfabeti non latini (cirillico, giapponese…) restano vuoti per
// chi scrive in latino, così non vengono abbinati per sbaglio.
const loose = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const cmp = s => norm(s) || loose(s) || (/^[\x20-\x7e]+$/.test(s.trim()) ? s.trim() : '');
const words = s => new Set(cmp(s).split(' ').filter(Boolean));
const overlap = (a, b) => { const A = words(a), B = words(b); if (!A.size || !B.size) return 0;
  let n = 0; A.forEach(w => B.has(w) && n++); return n / Math.min(A.size, B.size); };

function titleScore(want, got) {
  const truncated = /\.\.$|\.$/.test(want.trim());
  const w = cmp(want), g = cmp(got);
  if (!w || !g) return 0;   // es. titolo in cirillico o giapponese: resta vuoto
  if (w === g) return 1;
  if (truncated && g.startsWith(w)) return 0.95;
  if (g.startsWith(w) || w.startsWith(g)) return 0.85;
  return overlap(want, got) * 0.8;
}
function artistScore(want, got) {
  const w = cmp(want), g = cmp(got);
  if (!w || !g) return 0;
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

// Converte i risultati delle due API nello stesso formato
const fromItunes = r => ({ source: 'itunes', id: r.collectionId, artist: r.artistName, title: r.collectionName,
  year: r.releaseDate ? +r.releaseDate.slice(0, 4) : null, art: r.artworkUrl100 });
const fromDeezer = r => ({ source: 'deezer', id: r.id, artist: r.artist?.name || '', title: r.title,
  year: r.release_date ? +r.release_date.slice(0, 4) : null, art: r.cover_xl, type: r.record_type });

// Singoli, EP, remix e riedizioni: quasi mai sono l'album cercato
const NOT_ALBUM = /(\s-\s|\()(single|ep)\)?$|\bremix(es)?\b|\banniversary\b/i;
const notAlbum = c => c.type === 'single' || c.type === 'ep' || NOT_ALBUM.test(c.title);

// Sceglie il candidato più simile all'album cercato (null se nessuno)
function best(d, candidates) {
  let top = null;
  for (const c of candidates) {
    if (!c.art) continue;
    const a = artistScore(d.a, c.artist), t = titleScore(d.t.replace(/\.+$/, ''), c.title);
    let s = a * 0.45 + t * 0.55;
    if (c.year === d.y) s += 0.05;
    if (/live|karaoke|tribute|instrumental/i.test(c.title) && !/live|karaoke|tribute|instrumental/i.test(d.t)) s -= 0.1;
    if (a < 0.5) s -= 0.3;
    if (notAlbum(c) && !NOT_ALBUM.test(d.t)) s -= 0.15;
    if (!top || s > top.score) top = { ...c, score: +s.toFixed(3) };
  }
  return top;
}

async function searchItunes(d) {
  const t = d.t.replace(/\.+$/, '');
  const tries = [
    { term: `${d.a} ${t}`, country: 'it' },
    { term: `${d.a} ${t}`, country: 'us' },
    { term: t, country: 'it' },
    { term: t, country: 'us' },
  ];
  let top = null;
  for (const p of tries) {
    const b = best(d, (await itunes(p)).map(fromItunes));
    if (b && (!top || b.score > top.score)) top = b;
    if (top && top.score >= 0.8) break;
  }
  return top;
}

let lastDeezer = 0;
async function deezer(pathAndQuery) {
  for (let i = 0; i < 4; i++) {
    const wait = lastDeezer + DEEZER_DELAY - Date.now(); if (wait > 0) await sleep(wait);
    lastDeezer = Date.now();
    const r = await fetch('https://api.deezer.com/' + pathAndQuery);
    if (!r.ok) throw new Error(`Deezer HTTP ${r.status}`);
    const j = await r.json();
    if (j.error?.code === 4) { console.log('  limite Deezer, attendo 5s…'); await sleep(5000); continue; }
    if (j.error) throw new Error(`Deezer: ${j.error.message}`);
    return j;
  }
  throw new Error('Deezer: troppi tentativi');
}

async function searchDeezer(d) {
  const t = d.t.replace(/\.+$/, '');
  const q = s => 'search/album?limit=25&q=' + encodeURIComponent(s);
  const tries = [q(`artist:"${d.a}" album:"${t}"`), q(`${d.a} ${t}`), q(t)];
  let top = null;
  for (const p of tries) {
    const b = best(d, ((await deezer(p)).data || []).map(fromDeezer));
    if (b && (!top || b.score > top.score)) top = b;
    if (top && top.score >= GOOD) break;
  }
  return top;
}

async function lookupDeezer(id) {
  const x = await deezer(`album/${id}`);
  return { ...fromDeezer(x), score: 1, manual: true };
}

// Cerca un album iTunes per ID: prima nel catalogo italiano, poi in quello USA
// (alcuni album esistono solo in uno dei due)
async function lookup(id) {
  for (const country of ['it', 'us']) {
    const wait = last + DELAY - Date.now(); if (wait > 0) await sleep(wait);
    last = Date.now();
    const r = await fetch(`https://itunes.apple.com/lookup?id=${id}&country=${country}`);
    const x = (await r.json()).results?.[0];
    if (x) return { ...fromItunes(x), score: 1, manual: true };
  }
  throw new Error(`album iTunes ${id} non trovato`);
}

function downloadUrl(m) {
  if (m.direct) return m.art;
  if (m.source === 'deezer') return m.art.replace(/\/\d+x\d+-/, `/${SIZE}x${SIZE}-`);
  return m.art.replace(/\/\d+x\d+bb\.jpg$/, `/${SIZE}x${SIZE}bb.jpg`);   // iTunes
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
      if (o === null) {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
        report.push(`ESCLUSO     ${k}`);
        continue;
      }
      m = typeof o === 'number' ? await lookup(o)
        : /^deezer:\d+$/.test(o) ? await lookupDeezer(o.slice(7))
        : { score: 1, art: o, manual: true, direct: true };
      if (cache[k]?.art !== m?.art && fs.existsSync(abs)) fs.unlinkSync(abs);
      cache[k] = m;
    } else {
      m = cache[k];
      const weak = x => !x?.art || x.score < GOOD;
      if (!(k in cache) || (RETRY && weak(m) && !m?.deezerTried)) {
        process.stdout.write(`[${i}/${DATA.length}] iTunes  ${k} … `);
        m = await searchItunes(d);
        console.log(m ? `${m.score} → ${m.artist} – ${m.title}` : 'nessun risultato');
      }
      // Seconda fonte: Deezer, una volta sola per album
      if (weak(m) && !m?.deezerTried) {
        process.stdout.write(`[${i}/${DATA.length}] Deezer  ${k} … `);
        const z = await searchDeezer(d);
        console.log(z ? `${z.score} → ${z.artist} – ${z.title}` : 'nessun risultato');
        if (z && z.score > (m?.art ? m.score + 0.05 : -Infinity)) {
          if (fs.existsSync(abs)) fs.unlinkSync(abs);   // sostituisce la copertina di iTunes
          m = z;
        }
        m = { ...(m || { score: 0 }), deezerTried: true };
      }
      cache[k] = m;
      fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1));
    }

    if (!m?.art || m.score < MIN) {
      report.push(`NON TROVATO ${k}${m?.art ? `   (migliore: ${m.artist} – ${m.title}, ${m.score})` : ''}`);
      continue;
    }
    if (!m.manual && m.score < GOOD) report.push(`DA VERIFICARE ${k}   → ${m.artist} – ${m.title} (${m.score}, ${m.source || 'itunes'}) [${rel}]`);
    if (!fs.existsSync(abs)) {
      await download(downloadUrl(m), abs);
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
