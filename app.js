/* =========================================================================
   Album ascoltati — logica della pagina
   -------------------------------------------------------------------------
   Dati in ingresso (caricati prima di questo file da index.html):
     DATA    (albums.js)  elenco degli album, nell'ordine in cui sono stati
                          ascoltati. Ogni album ha questi campi:
                            t = titolo        a = artista     y = anno
                            g = genere        n = nazione     v = voto (o null)
     FLAGS   (albums.js)  { "Nazione": "data:image/svg+xml;..." } bandiere
     COVERS  (covers.js)  { "Artista|Titolo": "covers/file.jpg" } copertine,
                          generato da tools/fetch-covers.mjs
   ========================================================================= */


/* -------------------------------------------------------------------------
   Utilità generiche
   ------------------------------------------------------------------------- */

const $ = id => document.getElementById(id);

/** Decennio di un anno: 1987 → 1980 */
const decade = year => Math.floor(year / 10) * 10;

/** Escape dei caratteri speciali per inserire testo nell'HTML in sicurezza */
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Testo → slug per gli URL: "Fabrizio De Andrè" → "fabrizio-de-andre" */
const slugify = s => s.toLowerCase()
  .normalize('NFD').replace(/[̀-ͯ]/g, '')   // toglie gli accenti
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '');

/** Conta gli elementi raggruppandoli per chiave: restituisce una Map chiave → quantità */
function countBy(items, getKey) {
  const counts = new Map();
  for (const item of items) {
    const k = getKey(item);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}

/** Le n voci più frequenti di una Map di conteggi, come array [chiave, quantità] */
const topN = (counts, n = Infinity) => [...counts]
  .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
  .slice(0, n);

/** Voto medio degli album votati (null se nessuno ha un voto) */
function averageRating(albums) {
  const rated = albums.filter(x => x.v != null);
  return rated.length ? rated.reduce((sum, x) => sum + x.v, 0) / rated.length : null;
}

/** Voto da mostrare: 8 → "8", 8.5 → "8.5" */
const formatRating = v => v.toFixed(1).replace(/\.0$/, '');

/* -------------------------------------------------------------------------
   Preparazione dei dati
   ------------------------------------------------------------------------- */

const COVER_FOR = typeof COVERS !== 'undefined' ? COVERS : {};   // covers.js è facoltativo
const coverOf = album => COVER_FOR[album.a + '|' + album.t];

// Ogni album riceve:
//   i = posizione nell'ordine di ascolto
//   k = chiave univoca usata negli URL (#album-<k>)
const ALBUM_BY_KEY = {};
DATA.forEach((album, i) => {
  album.i = i;
  let key = slugify(album.a + ' ' + album.t) || 'album';
  while (ALBUM_BY_KEY[key]) key += '-2';   // evita doppioni
  album.k = key;
  ALBUM_BY_KEY[key] = album;
});

// Generi dal più al meno frequente: decide anche il colore di ogni genere
const GENRES = topN(countBy(DATA, x => x.g)).map(([g]) => g);
const COUNTRIES = topN(countBy(DATA, x => x.n)).map(([n]) => n);
const DECADES = [...new Set(DATA.map(x => decade(x.y)))].sort((a, b) => b - a);

/** Tonalità (0–360) associata a un genere, usata per copertine e grafici */
const genreHue = genre => Math.round((GENRES.indexOf(genre) * 47 + 265) % 360);


/* -------------------------------------------------------------------------
   Filtri e ordinamento
   ------------------------------------------------------------------------- 
*/


// Riempie le tendine dei filtri
GENRES.forEach(g => $('fg').insertAdjacentHTML('beforeend', `<option>${esc(g)}</option>`));
COUNTRIES.forEach(n => $('fn').insertAdjacentHTML('beforeend', `<option>${esc(n)}</option>`));
DECADES.forEach(d => $('fd').insertAdjacentHTML('beforeend', `<option value="${d}">Anni ${d}</option>`));

// Criteri di ordinamento (le chiavi corrispondono ai value della tendina #so)
const SORTERS = {
  yd: (a, b) => b.y - a.y || a.i - b.i,                          // più recenti
  ya: (a, b) => a.y - b.y || a.i - b.i,                          // più vecchi
  vd: (a, b) => (b.v ?? -1) - (a.v ?? -1) || b.y - a.y,          // voto più alto (senza voto in fondo)
  va: (a, b) => (a.v ?? 99) - (b.v ?? 99) || b.y - a.y,          // voto più basso (senza voto in fondo)
  ta: (a, b) => a.t.localeCompare(b.t, 'it'),                    // titolo A→Z
  aa: (a, b) => a.a.localeCompare(b.a, 'it') || a.y - b.y,       // artista A→Z
  o:  (a, b) => a.i - b.i,                                       // ordine di ascolto
};

/** Album che passano i filtri attivi, già ordinati */
function filteredAlbums() {
  const query = $('q').value.trim().toLowerCase();
  const genre = $('fg').value;
  const country = $('fn').value;
  const dec = $('fd').value;
  const onlyRated = $('fv').checked;

  return DATA
    .filter(x =>
      (!query || x.t.toLowerCase().includes(query) || x.a.toLowerCase().includes(query)) &&
      (!genre || x.g === genre) &&
      (!country || x.n === country) &&
      (!dec || decade(x.y) === +dec) &&
      (!onlyRated || x.v != null))
    .sort(SORTERS[$('so').value]);
}

function hasActiveFilters() {
  return Boolean($('q').value || $('fg').value || $('fn').value || $('fd').value || $('fv').checked);
}

/** Azzera tutti i filtri (l'ordinamento solo se richiesto) */
function clearFilters({ resetSort = false } = {}) {
  $('q').value = '';
  $('fg').value = $('fn').value = $('fd').value = '';
  $('fv').checked = false;
  if (resetSort) $('so').value = 'yd';
}


/* -------------------------------------------------------------------------
   Copertine e card della griglia
   ------------------------------------------------------------------------- */

/**
 * HTML di una copertina. Se esiste l'immagine vera la mostra, altrimenti
 * (o se l'immagine non si carica) resta la copertina generata con l'anno.
 *   extraClass  classi aggiuntive (es. "d-cover", "mini")
 *   overlay     HTML da sovrapporre in alto (badge del voto)
 *   footer      HTML da mostrare in basso (etichetta del genere)
 *   lazy        caricamento differito, utile nella griglia
 */
function coverHTML(album, { extraClass = '', overlay = '', footer = '', lazy = false } = {}) {
  const src = coverOf(album);
  const img = src
    ? `<img class="art" src="${esc(src)}" alt="Copertina di ${esc(album.t)}"${lazy ? ' loading="lazy" decoding="async"' : ''}
         onerror="this.parentNode.classList.remove('has-art');this.remove()">`
    : '';
  return `<div class="cover ${extraClass}${src ? ' has-art' : ''}" style="--h:${genreHue(album.g)}">
    ${img}${overlay}<div class="yr">${album.y}</div>${footer}</div>`;
}

function cardHTML(album) {
  const rating = album.v != null
    ? `<span class="rate">★ ${formatRating(album.v)}</span>`
    : `<span class="rate none">n.d.</span>`;
  const genre = `<span class="tag">${esc(album.g)}</span>`;

  return `<article class="card" style="--h:${genreHue(album.g)}" data-k="${album.k}"
      tabindex="0" role="button" aria-label="${esc(album.t)} di ${esc(album.a)}">
    ${coverHTML(album, { lazy: true, overlay: rating, footer: genre })}
    <div class="info">
      <h4>${esc(album.t)}</h4>
      <p>${esc(album.a)}</p>
      <div class="meta">
        <span class="fl" title="${esc(album.n)}"><img src="${FLAGS[album.n]}" alt="${esc(album.n)}" loading="lazy"></span>
        <span>${album.y}</span>
      </div>
    </div>
  </article>`;
}


/* -------------------------------------------------------------------------
   Griglia e KPI
   ------------------------------------------------------------------------- */

const PAGE_SIZE = 48;     // card mostrate a ogni "Mostra altri"
let shown = PAGE_SIZE;    // quante card sono visibili adesso
let current = [];         // album filtrati e ordinati

function renderGrid() {
  $('grid').innerHTML = current.length
    ? current.slice(0, shown).map(cardHTML).join('')
    : '<div class="empty">Nessun album trovato. Prova ad allentare i filtri.</div>';

  const remaining = current.length - shown;
  $('more').style.display = remaining > 0 ? 'block' : 'none';
  $('more').textContent = `Mostra altri (${Math.min(PAGE_SIZE, remaining)})`;
  $('count').textContent = `${current.length} album${current.length === DATA.length ? '' : ' su ' + DATA.length}`;
}

function renderKpis(albums) {
  const rated = albums.filter(x => x.v != null);
  const avg = averageRating(albums);
  const [topGenre] = topN(countBy(albums, x => x.g), 1)[0] || [];
  const best = rated.reduce((top, x) => (!top || x.v > top.v ? x : top), null);

  const kpi = (value, label, small = false) =>
    `<div class="kpi"><b${small ? ' class="sm"' : ''}>${value}</b><small>${label}</small></div>`;

  $('kpis').innerHTML = [
    kpi(albums.length, 'album'),
    kpi(new Set(albums.map(x => x.a)).size, 'artisti'),
    kpi(new Set(albums.map(x => x.n)).size, 'nazioni'),
    kpi(avg != null ? avg.toFixed(2) : '-', `voto medio (${rated.length} votati)`),
    kpi(topGenre ? esc(topGenre) : '-', 'genere più ascoltato', true),
    kpi(best ? esc(best.t) : '-', `voto più alto · ${best ? best.v : ''}`, true),
  ].join('');
}


/* -------------------------------------------------------------------------
   Grafici (Chart.js)
   ------------------------------------------------------------------------- */

const COLORS = { text: '#ecebf3', label: '#c9c8d8', grid: '#1d1d29', border: '#262634', bg: '#0b0b10' };

Chart.defaults.color = '#8b8aa0';
Chart.defaults.font.family = 'Inter';
Chart.defaults.borderColor = COLORS.border;

// Opzioni comuni a tutti i grafici
const BASE_OPTIONS = {
  responsive: true,
  maintainAspectRatio: false,
  animation: { duration: 350 },
  plugins: {
    legend: { display: false },
    tooltip: {
      backgroundColor: COLORS.bg, borderColor: COLORS.border, borderWidth: 1, padding: 10,
      titleColor: COLORS.text, bodyColor: COLORS.text,
    },
  },
};

// Asse con griglia orizzontale e soli numeri interi
const countAxis = { grid: { color: COLORS.grid }, ticks: { precision: 0 } };
const noGrid = { grid: { display: false } };

/** Plugin: scrive il valore accanto a ogni barra orizzontale (grafico generi) */
const valueLabelsPlugin = {
  id: 'valueLabels',
  afterDatasetsDraw(chart) {
    const { ctx } = chart;
    const values = chart.data.datasets[0].data;
    ctx.save();
    ctx.fillStyle = COLORS.text;
    ctx.font = '500 11px Inter';
    ctx.textBaseline = 'middle';
    chart.getDatasetMeta(0).data.forEach((bar, i) => ctx.fillText(values[i], bar.x + 6, bar.y));
    ctx.restore();
  },
};

// Bandiere precaricate come immagini, per disegnarle sul canvas del grafico nazioni
const FLAG_IMAGES = {};
for (const [country, src] of Object.entries(FLAGS)) {
  const img = new Image();
  img.onload = () => charts.cNaz?.draw();   // ridisegna quando la bandiera è pronta
  img.src = src;
  FLAG_IMAGES[country] = img;
}

/** Plugin: disegna la bandiera al posto dell'etichetta sull'asse Y (grafico nazioni) */
const flagsPlugin = {
  id: 'flags',
  afterDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    chart.data.labels.forEach((country, i) => {
      const img = FLAG_IMAGES[country];
      if (img?.complete && img.naturalWidth) {
        ctx.drawImage(img, chartArea.left - 32, scales.y.getPixelForTick(i) - 9, 25, 19);
      }
    });
  },
};

const charts = {};

/** Crea un grafico a barre vuoto sul canvas con l'id indicato */
function createBarChart(id, options, plugins = []) {
  charts[id] = new Chart($(id), {
    type: 'bar',
    data: { labels: [], datasets: [{ data: [] }] },
    options: { ...BASE_OPTIONS, ...options },
    plugins,
  });
}

createBarChart('cGen', {
  indexAxis: 'y',
  layout: { padding: { right: 28 } },   // spazio per i numeri a destra delle barre
  scales: {
    x: { display: false, ...noGrid },
    y: { ...noGrid, ticks: { autoSkip: false, font: { size: 11.5 }, color: COLORS.label } },
  },
}, [valueLabelsPlugin]);

createBarChart('cYear', { scales: { x: { ...noGrid, ticks: { maxTicksLimit: 14 } }, y: countAxis } });

createBarChart('cDec', { scales: { x: noGrid, y: countAxis } });

createBarChart('cNaz', {
  indexAxis: 'y',
  layout: { padding: { left: 34 } },    // spazio per le bandiere
  scales: { x: countAxis, y: { ...noGrid, ticks: { display: false } } },
}, [flagsPlugin]);

createBarChart('cVal', { scales: { x: noGrid, y: countAxis } });

createBarChart('cArt', {
  scales: {
    x: { ...noGrid, ticks: { autoSkip: false, maxRotation: 40, minRotation: 0, font: { size: 11 } } },
    y: countAxis,
  },
});

/** Aggiorna dati e colori di un grafico */
function setChartData(id, labels, values, colors) {
  const chart = charts[id];
  chart.data.labels = labels;
  chart.data.datasets = [{
    data: values,
    backgroundColor: colors,
    borderWidth: 0,
    borderRadius: id === 'cGen' ? 0 : 5,
  }];
  chart.update();
}

// Fasce di voto per il grafico "Distribuzione voti"
const RATING_BUCKETS = [
  { label: '<4',  max: 4,        color: '#e57373' },
  { label: '4–5', max: 5,        color: '#ff8a65' },
  { label: '5–6', max: 6,        color: '#ffb74d' },
  { label: '6–7', max: 7,        color: '#ffd54f' },
  { label: '7–8', max: 8,        color: '#aed581' },
  { label: '8–9', max: 9,        color: '#5eead4' },
  { label: '9+',  max: Infinity, color: '#64b5f6' },
];

/** Ricalcola tutti i grafici sugli album passati */
function renderCharts(albums) {
  // Generi
  const genres = topN(countBy(albums, x => x.g));
  setChartData('cGen', genres.map(([g]) => g), genres.map(([, n]) => n),
    genres.map(([g]) => `hsl(${genreHue(g)} 70% 62%)`));
  $('genN').textContent = '· ' + genres.length;

  // Anni di uscita: include anche gli anni senza album, per non avere buchi nell'asse
  const byYear = countBy(albums, x => x.y);
  const years = [];
  if (byYear.size) {
    const first = Math.min(...byYear.keys()), last = Math.max(...byYear.keys());
    for (let y = first; y <= last; y++) years.push(y);
  }
  setChartData('cYear', years, years.map(y => byYear.get(y) || 0), '#b388ff');

  // Decenni
  const byDecade = countBy(albums, x => decade(x.y));
  const decades = [...byDecade.keys()].sort();
  setChartData('cDec', decades.map(d => d + 's'), decades.map(d => byDecade.get(d)), '#5eead4');

  // Nazioni (le prime 8)
  const countries = topN(countBy(albums, x => x.n), 8);
  setChartData('cNaz', countries.map(([n]) => n), countries.map(([, c]) => c), '#ff8a65');

  // Distribuzione voti
  const buckets = RATING_BUCKETS.map(() => 0);
  for (const x of albums) {
    if (x.v != null) buckets[RATING_BUCKETS.findIndex(b => x.v < b.max)]++;
  }
  setChartData('cVal', RATING_BUCKETS.map(b => b.label), buckets, RATING_BUCKETS.map(b => b.color));

  // Artisti più ascoltati (i primi 14)
  const artists = topN(countBy(albums, x => x.a), 14);
  setChartData('cArt', artists.map(([a]) => a), artists.map(([, n]) => n), '#ffd54f');
}


/* -------------------------------------------------------------------------
   Aggiornamento generale della pagina
   ------------------------------------------------------------------------- */

// Chart.js misura le etichette la prima volta che le disegna e ricorda le
// misure: se Inter non è ancora caricato le misura col font di riserva (più
// stretto) e i nomi lunghi vengono tagliati. Quindi i grafici partono solo
// quando il font è pronto (o se il caricamento fallisce, ad es. offline).
let fontsReady = false;
Promise.all([document.fonts.load('400 12px Inter'), document.fonts.load('500 11px Inter')])
  .catch(() => {})
  .then(() => {
    fontsReady = true;
    renderCharts(current);
  });

function update() {
  current = filteredAlbums();
  shown = PAGE_SIZE;
  renderGrid();
  renderKpis(current);
  if (fontsReady) renderCharts(current);
  $('scope').textContent = hasActiveFilters()
    ? `sui ${current.length} album filtrati`
    : "sull'intera collezione";
}

$('q').addEventListener('input', update);
['fg', 'fn', 'fd', 'so', 'fv'].forEach(id => $(id).addEventListener('change', update));
$('rs').addEventListener('click', () => { clearFilters({ resetSort: true }); update(); });
$('more').addEventListener('click', () => { shown += PAGE_SIZE; renderGrid(); });

update();


/* -------------------------------------------------------------------------
   Dettaglio album
   -------------------------------------------------------------------------
   Il dettaglio si apre cambiando l'hash dell'URL in #album-<chiave>:
   così ogni album ha un link condivisibile e il tasto Indietro lo chiude.
   ------------------------------------------------------------------------- */

const dialog = $('dlg');

/** Riga di confronto "voto dell'album vs media" (vuota se manca un dato) */
function comparisonRow(album, label, avg) {
  if (avg == null || album.v == null) return '';
  const diff = album.v - avg;
  return `<li><span>${label}</span><b>${formatRating(avg)}</b>
    <em class="${diff >= 0 ? 'up' : 'down'}">${diff >= 0 ? '+' : '−'}${Math.abs(diff).toFixed(1)}</em></li>`;
}

/** Link di ricerca dell'album sui servizi di streaming */
function listenLinks(album) {
  const q = encodeURIComponent(album.a + ' ' + album.t.replace(/\.+$/, ''));   // toglie i ".." finali dei titoli troncati
  const links = [
    ['Spotify', `https://open.spotify.com/search/${q}`],
    ['YouTube Music', `https://music.youtube.com/search?q=${q}`],
    ['Apple Music', `https://music.apple.com/it/search?term=${q}`],
    ['Wikipedia', `https://it.wikipedia.org/w/index.php?search=${q}`],
  ];
  return links.map(([name, url]) => `<a href="${url}" target="_blank" rel="noopener">${name}</a>`).join('');
}

function showAlbum(album) {
  const rated = DATA.filter(x => x.v != null);
  const rank = album.v != null ? rated.filter(x => x.v > album.v).length + 1 : null;
  const others = DATA.filter(x => x.a === album.a && x !== album).sort((a, b) => a.y - b.y);
  const genreAvg = averageRating(DATA.filter(x => x.g === album.g && x !== album));
  const artistAvg = averageRating(others);

  const score = album.v != null
    ? `<b>★ ${formatRating(album.v)}</b><small>${rank}° su ${rated.length} album votati</small>`
    : `<b class="none">Da votare</b><small>Non hai ancora dato un voto</small>`;

  const otherAlbums = others.length ? `
    <h3 class="d-h3">Altri album di ${esc(album.a)} <span>· ${others.length}</span></h3>
    <div class="d-others">${others.map(o => `
      <a href="#album-${o.k}" class="d-other">
        ${coverHTML(o, { extraClass: 'mini' })}
        <span><b>${esc(o.t)}</b><small>${o.y} · ${o.v != null ? '★ ' + formatRating(o.v) : 'da votare'}</small></span>
      </a>`).join('')}
    </div>` : '';

  $('dBody').innerHTML = `
    <div class="d-main">
      ${coverHTML(album, { extraClass: 'd-cover' })}
      <div class="d-info">
        <span class="tag" style="--h:${genreHue(album.g)}">${esc(album.g)}</span>
        <h2 id="dTitle">${esc(album.t)}</h2>
        <button class="d-artist" data-artist="${esc(album.a)}" title="Mostra tutti gli album di ${esc(album.a)}">${esc(album.a)}</button>
        <div class="d-meta">
          <span>${album.y}</span>
          <span>Anni ${decade(album.y)}</span>
          <span class="fl"><img src="${FLAGS[album.n]}" alt="">${esc(album.n)}</span>
        </div>
        <div class="d-score">${score}</div>
        <ul class="d-cmp">
          ${comparisonRow(album, 'Media del genere', genreAvg)}
          ${comparisonRow(album, 'Media degli altri album di ' + esc(album.a), artistAvg)}
          <li><span>Ordine di ascolto</span><b>${album.i + 1}° di ${DATA.length}</b></li>
        </ul>
        <div class="d-links">${listenLinks(album)}</div>
      </div>
    </div>
    ${otherAlbums}`;

  // Frecce precedente/successivo: seguono i filtri e l'ordinamento attivi
  const pos = current.indexOf(album);
  $('dPrev').disabled = pos <= 0;
  $('dNext').disabled = pos < 0 || pos >= current.length - 1;

  dialog.dataset.k = album.k;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

/** Passa all'album precedente (-1) o successivo (+1) nella lista filtrata */
function stepAlbum(direction) {
  const i = current.findIndex(x => x.k === dialog.dataset.k);
  const next = i >= 0 && current[i + direction];
  if (next) location.replace('#album-' + next.k);   // replace: non riempie la cronologia
}

/** Apre o chiude il dettaglio in base all'hash dell'URL */
function syncWithHash() {
  const match = location.hash.match(/^#album-(.+)$/);
  const album = match && ALBUM_BY_KEY[decodeURIComponent(match[1])];
  if (album) showAlbum(album);
  else if (dialog.open) dialog.close();
}

// Apertura dalla griglia, con il mouse o con Invio/Spazio da tastiera
function openFromCard(e) {
  const card = e.target.closest('.card');
  if (card) location.hash = 'album-' + card.dataset.k;
}
$('grid').addEventListener('click', openFromCard);
$('grid').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('.card')) {
    e.preventDefault();
    openFromCard(e);
  }
});

// Controlli del dettaglio
$('dClose').addEventListener('click', () => dialog.close());
$('dPrev').addEventListener('click', () => stepAlbum(-1));
$('dNext').addEventListener('click', () => stepAlbum(1));
dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });   // clic sullo sfondo
dialog.addEventListener('keydown', e => {
  if (e.key === 'ArrowLeft') stepAlbum(-1);
  if (e.key === 'ArrowRight') stepAlbum(1);
});

// Alla chiusura: toglie l'hash dall'URL e rimette il focus sulla card di partenza
dialog.addEventListener('close', () => {
  if (location.hash.startsWith('#album-')) {
    history.replaceState(null, '', location.pathname + location.search);
  }
  document.querySelector(`.card[data-k="${dialog.dataset.k}"]`)?.focus({ preventScroll: true });
});

// Clic sul nome dell'artista: filtra la griglia su tutti i suoi album
$('dBody').addEventListener('click', e => {
  const button = e.target.closest('.d-artist');
  if (!button) return;
  clearFilters();
  $('q').value = button.dataset.artist;
  dialog.close();
  update();
  $('count').scrollIntoView({ behavior: 'smooth' });
});

window.addEventListener('hashchange', syncWithHash);
syncWithHash();   // apre subito il dettaglio se la pagina è stata aperta con un link #album-…
