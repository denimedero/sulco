/* Sulco — catálogo de LPs com integração ao Spotify.
   Tudo roda no navegador: dados ficam no IndexedDB do aparelho e o login no
   Spotify usa Authorization Code + PKCE (sem servidor e sem client secret). */
'use strict';

// ---------- utilidades ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const view = () => $('#view');

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')            // remove "(Remastered 2011)", "[Deluxe]"
    .replace(/\s+-\s+(remaster|deluxe|expanded|edition|live|mono|stereo).*$/g, '')
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const CONDITIONS = ['M', 'NM', 'VG+', 'VG', 'G+', 'G', 'F/P'];

// ---------- banco local (IndexedDB) ----------
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('sulco', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('records', { keyPath: 'id' });
      req.onsuccess = () => { this.db = req.result; res(); };
      req.onerror = () => rej(req.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('records', mode);
      const store = t.objectStore('records');
      const out = fn(store);
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(r) { return this.tx('readwrite', (s) => s.put(r)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  clear() { return this.tx('readwrite', (s) => s.clear()); },
};

let RECORDS = [];
async function loadRecords() { RECORDS = await DB.all(); }
async function saveRecord(r) {
  r.updatedAt = Date.now();
  await DB.put(r);
  const i = RECORDS.findIndex((x) => x.id === r.id);
  if (i >= 0) RECORDS[i] = r; else RECORDS.push(r);
}
const byId = (id) => RECORDS.find((r) => r.id === id);

// ---------- preferências ----------
const PREF_KEY = 'sulco.prefs';
const prefs = Object.assign({
  shelfView: 'grid', sort: 'artist', filter: 'owned', genre: '',
  clientId: '',
  playlistMode: 'full', tracksPerAlbum: 3,
  byGenre: false, byDecade: false, includeWish: false,
  playlists: {},           // chave -> id da playlist no Spotify
  autoMatch: true,
}, JSON.parse(localStorage.getItem(PREF_KEY) || '{}'));
const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));

// ---------- Spotify (PKCE) ----------
const SP = {
  scopes: 'playlist-modify-private playlist-modify-public user-library-modify',
  redirectUri() { return location.origin + location.pathname; },
  get tok() { return JSON.parse(localStorage.getItem('sulco.sp') || 'null'); },
  set tok(v) { v ? localStorage.setItem('sulco.sp', JSON.stringify(v)) : localStorage.removeItem('sulco.sp'); },
  connected() { return !!(this.tok && this.tok.refresh_token); },

  async login() {
    if (!prefs.clientId) { toast('Cole o Client ID primeiro'); return; }
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
    localStorage.setItem('sulco.pkce', JSON.stringify({ verifier, state }));
    const p = new URLSearchParams({
      response_type: 'code', client_id: prefs.clientId, scope: this.scopes,
      redirect_uri: this.redirectUri(), code_challenge_method: 'S256', code_challenge: challenge, state,
    });
    location.href = 'https://accounts.spotify.com/authorize?' + p;
  },

  async handleRedirect() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return false;
    const saved = JSON.parse(localStorage.getItem('sulco.pkce') || 'null');
    history.replaceState(null, '', location.pathname + '#/spotify');
    if (q.get('error')) { toast('Login no Spotify cancelado'); return true; }
    if (!saved || saved.state !== q.get('state')) { toast('Login inválido, tente de novo'); return true; }
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: q.get('code'), redirect_uri: this.redirectUri(),
      client_id: prefs.clientId, code_verifier: saved.verifier,
    });
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    localStorage.removeItem('sulco.pkce');
    if (!r.ok) { toast('Não consegui concluir o login (' + r.status + ')'); return true; }
    const j = await r.json();
    this.tok = { ...j, expires_at: Date.now() + j.expires_in * 1000 - 60000 };
    try { const me = await this.api('/me'); localStorage.setItem('sulco.spme', JSON.stringify({ name: me.display_name || me.id })); } catch (e) { /* ok */ }
    toast('Spotify conectado');
    return true;
  },

  async token() {
    const t = this.tok;
    if (!t) throw new Error('not_connected');
    if (Date.now() < t.expires_at) return t.access_token;
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: prefs.clientId });
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!r.ok) { this.tok = null; throw new Error('not_connected'); }
    const j = await r.json();
    this.tok = { ...t, ...j, refresh_token: j.refresh_token || t.refresh_token, expires_at: Date.now() + j.expires_in * 1000 - 60000 };
    return this.tok.access_token;
  },

  async api(path, opts = {}, tries = 0) {
    const token = await this.token();
    const r = await fetch('https://api.spotify.com/v1' + path, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    });
    if (r.status === 429 && tries < 5) {
      const wait = (parseInt(r.headers.get('Retry-After') || '2', 10) + 1) * 1000;
      await sleep(wait);
      return this.api(path, opts, tries + 1);
    }
    if (r.status === 401 && tries < 1) {
      const t = this.tok; if (t) { t.expires_at = 0; this.tok = t; }
      return this.api(path, opts, tries + 1);
    }
    if (!r.ok) {
      let msg = r.status + '';
      try { msg += ' ' + ((await r.json()).error?.message || ''); } catch (e) { /* ok */ }
      const err = new Error(msg); err.status = r.status; throw err;
    }
    const txt = await r.text();
    return txt ? JSON.parse(txt) : {};
  },

  logout() { this.tok = null; localStorage.removeItem('sulco.spme'); },
};

function b64url(bytes) {
  let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- casamento LP ↔ Spotify ----------
function scoreAlbum(rec, al) {
  const ra = norm(rec.artist), rt = norm(rec.title);
  const artists = (al.artists || []).map((a) => norm(a.name));
  const artistOk = artists.some((a) => a === ra || (a && ra && (a.includes(ra) || ra.includes(a))))
    || (/various|varios/.test(ra) && artists.some((a) => /various/.test(a)));
  const at = norm(al.name);
  let s = 0;
  if (artistOk) s += 2;
  if (at === rt) s += 3; else if (at && rt && (at.startsWith(rt) || rt.startsWith(at))) s += 2;
  if (al.album_type === 'album') s += 0.5;
  if (rec.year && al.release_date && al.release_date.slice(0, 4) === String(rec.year)) s += 0.5;
  return s;
}

async function searchSpotifyAlbums(q) {
  const j = await SP.api('/search?' + new URLSearchParams({ q, type: 'album', limit: '10' }));
  return (j.albums && j.albums.items) || [];
}

function spAlbumSummary(al) {
  return {
    id: al.id, uri: al.uri, url: (al.external_urls && al.external_urls.spotify) || ('https://open.spotify.com/album/' + al.id),
    name: al.name, artist: (al.artists || []).map((a) => a.name).join(', '),
    image: (al.images && al.images[0] && al.images[0].url) || '', year: (al.release_date || '').slice(0, 4),
    total: al.total_tracks,
  };
}

async function matchRecord(rec) {
  let items = await searchSpotifyAlbums(`album:${rec.title} artist:${rec.artist}`);
  if (!items.length) items = await searchSpotifyAlbums(`${rec.artist} ${rec.title}`);
  const ranked = items.map((al) => ({ al, s: scoreAlbum(rec, al) })).sort((a, b) => b.s - a.s);
  const candidates = ranked.slice(0, 6).map((x) => spAlbumSummary(x.al));
  if (ranked.length && ranked[0].s >= 4) {
    rec.spotify = { state: 'matched', ...spAlbumSummary(ranked[0].al), candidates, matchedAt: Date.now() };
  } else if (ranked.length) {
    rec.spotify = { state: 'review', candidates };
  } else {
    rec.spotify = { state: 'none', candidates: [] };
  }
  if (rec.spotify.state === 'matched' && !rec.cover && !rec.photo) rec.cover = rec.spotify.image;
  await saveRecord(rec);
  return rec.spotify.state;
}

async function albumTrackUris(rec) {
  const sp = rec.spotify;
  if (sp.tracks && sp.tracks.length) return sp.tracks;
  const uris = [];
  let url = `/albums/${sp.id}/tracks?limit=50`;
  while (url) {
    const j = await SP.api(url);
    (j.items || []).forEach((t) => uris.push(t.uri));
    url = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
  }
  sp.tracks = uris;
  await saveRecord(rec);
  return uris;
}

// ---------- MusicBrainz (busca sem login) ----------
let mbLast = 0;
async function mb(path) {
  const wait = 1100 - (Date.now() - mbLast);
  if (wait > 0) await sleep(wait);
  mbLast = Date.now();
  const r = await fetch('https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json');
  if (!r.ok) throw new Error('MusicBrainz ' + r.status);
  return r.json();
}

async function mbSearch(text) {
  const j = await mb('release-group?' + new URLSearchParams({ query: text, limit: '12' }));
  return (j['release-groups'] || [])
    .filter((g) => !g['primary-type'] || ['Album', 'EP'].includes(g['primary-type']))
    .map((g) => ({
      source: 'mb',
      title: g.title,
      artist: (g['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join('') || '',
      year: (g['first-release-date'] || '').slice(0, 4),
      genre: titleCase((g.tags || []).sort((a, b) => b.count - a.count)[0]?.name || ''),
      cover: `https://coverartarchive.org/release-group/${g.id}/front-250`,
      mbid: g.id,
    }));
}

async function mbBarcode(code) {
  const j = await mb('release?' + new URLSearchParams({ query: 'barcode:' + code, limit: '5' }));
  return (j.releases || []).map((r) => ({
    source: 'mb',
    title: r.title,
    artist: (r['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join(''),
    year: (r.date || '').slice(0, 4),
    label: r['label-info']?.[0]?.label?.name || '',
    catalogNo: r['label-info']?.[0]?.['catalog-number'] || '',
    barcode: code,
    cover: `https://coverartarchive.org/release/${r.id}/front-250`,
    mbid: r['release-group']?.id || '',
  }));
}

function titleCase(s) { return s.length <= 3 ? s.toUpperCase() : s.replace(/\b\w/g, (c) => c.toUpperCase()); }

// ---------- roteador ----------
const routes = [
  [/^#?\/?$/, renderShelf, 'shelf'],
  [/^#\/add$/, renderAdd, 'add'],
  [/^#\/lp\/([\w-]+)$/, renderDetail, 'shelf'],
  [/^#\/edit\/([\w-]+)$/, renderEdit, 'shelf'],
  [/^#\/spotify$/, renderSpotify, 'spotify'],
  [/^#\/more$/, renderMore, 'more'],
];
function route() {
  const h = location.hash || '#/';
  for (const [re, fn, tab] of routes) {
    const m = h.match(re);
    if (m) {
      $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
      $('#topbar-extra').innerHTML = '';
      fn(...m.slice(1));
      window.scrollTo(0, 0);
      return;
    }
  }
  location.hash = '#/';
}

// ---------- Estante ----------
function coverHtml(r, cls = '') {
  const src = r.photo || r.cover;
  const ph = `<div class="ph">${esc(r.title)}</div>`;
  const img = src ? `<img loading="lazy" src="${esc(src)}" alt="" onerror="this.remove()">` : '';
  const sp = r.spotify?.state === 'matched' ? '<span class="badge matched" title="No Spotify">♫</span>'
    : r.spotify?.state === 'review' ? '<span class="badge review" title="Revisar no Spotify">?</span>' : '';
  const wish = r.status === 'wish' ? '<span class="badge wish" title="Lista de desejos">♥</span>' : '';
  return `<div class="cover ${cls}">${ph}${img}${cls === 'nobadge' ? '' : sp + wish}</div>`;
}

function filteredRecords(q = '') {
  const nq = norm(q);
  let list = RECORDS.filter((r) => (prefs.filter === 'all' ? true : prefs.filter === 'wish' ? r.status === 'wish' : r.status !== 'wish'));
  if (prefs.genre) list = list.filter((r) => (r.genre || 'Sem gênero') === prefs.genre);
  if (nq) list = list.filter((r) => norm([r.artist, r.title, r.genre, r.label, r.year, r.catalogNo].join(' ')).includes(nq));
  const cmp = {
    artist: (a, b) => norm(a.artist).localeCompare(norm(b.artist)) || (a.year || 0) - (b.year || 0),
    title: (a, b) => norm(a.title).localeCompare(norm(b.title)),
    year: (a, b) => (a.year || 9999) - (b.year || 9999),
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
  }[prefs.sort];
  return list.sort(cmp);
}

function renderShelf() {
  const owned = RECORDS.filter((r) => r.status !== 'wish');
  const genres = [...new Set(RECORDS.map((r) => r.genre || 'Sem gênero'))].sort();
  const matched = owned.filter((r) => r.spotify?.state === 'matched').length;
  view().innerHTML = `
    <div class="toolbar">
      <input type="search" id="q" placeholder="Buscar artista, disco, selo…" autocomplete="off">
      <select id="sort" aria-label="Ordenar">
        <option value="artist">Artista</option><option value="title">Título</option>
        <option value="year">Ano</option><option value="added">Recentes</option>
      </select>
      <button class="iconbtn" id="viewtoggle" aria-label="Alternar grade/lista">${prefs.shelfView === 'grid' ? '☰' : '▦'}</button>
    </div>
    <div class="chips" id="chips">
      <button class="chip ${prefs.filter === 'owned' ? 'on' : ''}" data-f="owned">Coleção</button>
      <button class="chip ${prefs.filter === 'wish' ? 'on' : ''}" data-f="wish">Desejos</button>
      <button class="chip ${prefs.filter === 'all' ? 'on' : ''}" data-f="all">Tudo</button>
      ${genres.map((g) => `<button class="chip ${prefs.genre === g ? 'on' : ''}" data-g="${esc(g)}">${esc(g)}</button>`).join('')}
    </div>
    <div class="stats"><span><b>${owned.length}</b> discos</span><span><b>${matched}</b> no Spotify</span>
      <span><b>${RECORDS.length - owned.length}</b> desejos</span></div>
    <div id="shelf"></div>`;
  $('#sort').value = prefs.sort;
  const draw = () => {
    const list = filteredRecords($('#q').value);
    const el = $('#shelf');
    if (!RECORDS.length) {
      el.innerHTML = `<div class="empty"><div class="bigdisc"></div><h2>Sua estante está vazia</h2>
        <p>Adicione o primeiro LP buscando pelo nome ou pelo código de barras.</p>
        <a class="btn" href="#/add">Adicionar disco</a></div>`;
      return;
    }
    if (!list.length) { el.innerHTML = '<p class="empty">Nada encontrado.</p>'; return; }
    el.className = prefs.shelfView === 'grid' ? 'shelf' : 'list';
    el.innerHTML = list.map((r) => prefs.shelfView === 'grid'
      ? `<a class="lp" href="#/lp/${r.id}">${coverHtml(r)}<div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}</div></a>`
      : `<a class="item" href="#/lp/${r.id}">${coverHtml(r, 'nobadge')}<div class="meta"><div class="t"><b>${esc(r.title)}</b></div><div class="a muted">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}${r.genre ? ' · ' + esc(r.genre) : ''}</div></div>
         <span>${r.spotify?.state === 'matched' ? '<span class="badge matched">♫</span>' : r.spotify?.state === 'review' ? '<span class="badge review">?</span>' : ''}</span></a>`).join('');
  };
  $('#q').addEventListener('input', draw);
  $('#sort').addEventListener('change', (e) => { prefs.sort = e.target.value; savePrefs(); draw(); });
  $('#viewtoggle').addEventListener('click', () => { prefs.shelfView = prefs.shelfView === 'grid' ? 'list' : 'grid'; savePrefs(); renderShelf(); });
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    if (b.dataset.f) prefs.filter = b.dataset.f;
    if (b.dataset.g !== undefined) prefs.genre = prefs.genre === b.dataset.g ? '' : b.dataset.g;
    savePrefs(); renderShelf();
  });
  draw();
}

// ---------- Adicionar ----------
let addMode = 'search';
let draft = null;

function renderAdd() {
  if (draft) return renderForm(draft, true);
  view().innerHTML = `
    <h1>Adicionar disco</h1>
    <div class="seg" id="seg">
      <button data-m="search" class="${addMode === 'search' ? 'on' : ''}">Buscar</button>
      <button data-m="barcode" class="${addMode === 'barcode' ? 'on' : ''}">Código de barras</button>
      <button data-m="manual" class="${addMode === 'manual' ? 'on' : ''}">Manual</button>
    </div>
    <div id="addbody"></div>`;
  $('#seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { addMode = b.dataset.m; renderAdd(); } });
  const body = $('#addbody');
  if (addMode === 'manual') { draft = null; return renderForm(newRecord({}), true, body); }
  if (addMode === 'search') {
    body.innerHTML = `<form id="sf" class="row"><input type="search" id="sq" placeholder="Ex.: Clube da Esquina, Milton Nascimento" style="flex:1" autocomplete="off">
      <button class="btn">Buscar</button></form>
      <p class="muted"><small>Busca no MusicBrainz${SP.connected() ? ' e no Spotify' : ' (conecte o Spotify para resultados com capa oficial)'}.</small></p>
      <div class="results" id="res"></div>`;
    $('#sq').focus();
    $('#sf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = $('#sq').value.trim(); if (!text) return;
      const res = $('#res'); res.innerHTML = '<p class="muted">Buscando…</p>';
      const [sp, mbr] = await Promise.all([
        SP.connected() ? searchSpotifyAlbums(text).then((xs) => xs.map((al) => ({
          source: 'sp', title: al.name, artist: al.artists.map((a) => a.name).join(', '),
          year: (al.release_date || '').slice(0, 4), cover: al.images?.[0]?.url || '', spAlbum: al,
        }))).catch(() => []) : [],
        mbSearch(text).catch(() => []),
      ]);
      showResults(res, [...sp, ...mbr]);
    });
  } else {
    body.innerHTML = `<form id="bf" class="row"><input type="text" inputmode="numeric" id="bq" placeholder="Número do código de barras (EAN/UPC)" style="flex:1">
      <button class="btn">Procurar</button></form>
      <p class="muted"><small>Digite os números que aparecem embaixo do código de barras na contracapa.</small></p>
      <div class="results" id="res"></div>`;
    $('#bf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('#bq').value.replace(/\D/g, ''); if (!code) return;
      const res = $('#res'); res.innerHTML = '<p class="muted">Procurando…</p>';
      const items = await mbBarcode(code).catch(() => []);
      if (!items.length) { res.innerHTML = '<p class="muted">Não encontrei esse código. Tente pela busca ou adicione manualmente.</p>'; return; }
      showResults(res, items);
    });
  }
}

function showResults(el, items) {
  if (!items.length) { el.innerHTML = '<p class="muted">Nenhum resultado. Tente outro termo ou adicione manualmente.</p>'; return; }
  el.innerHTML = items.map((it, i) => `<button class="result" data-i="${i}">
      ${it.cover ? `<img src="${esc(it.cover)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'noimg'}))">` : '<div class="noimg"></div>'}
      <div><b>${esc(it.title)}</b><br><span class="muted">${esc(it.artist)}${it.year ? ' · ' + esc(it.year) : ''}</span></div>
      <span class="src ${it.source === 'sp' ? 'sp' : ''}">${it.source === 'sp' ? 'Spotify' : 'MusicBrainz'}</span></button>`).join('');
  el.onclick = (e) => {
    const b = e.target.closest('.result'); if (!b) return;
    const it = items[+b.dataset.i];
    draft = newRecord({
      title: it.title, artist: it.artist, year: it.year ? +it.year : '', genre: it.genre || '',
      label: it.label || '', catalogNo: it.catalogNo || '', barcode: it.barcode || '', cover: it.cover || '', mbid: it.mbid || '',
    });
    if (it.spAlbum) draft.spotify = { state: 'matched', ...spAlbumSummary(it.spAlbum), matchedAt: Date.now() };
    renderForm(draft, true);
  };
}

function newRecord(o) {
  return Object.assign({ id: uid(), artist: '', title: '', year: '', genre: '', label: '', catalogNo: '', barcode: '',
    condition: 'VG+', status: 'owned', notes: '', cover: '', photo: '', addedAt: Date.now(), spotify: null }, o);
}

function renderEdit(id) { const r = byId(id); if (!r) { location.hash = '#/'; return; } renderForm(structuredClone(r), false); }

function renderForm(r, isNew, container = view()) {
  const genres = [...new Set(RECORDS.map((x) => x.genre).filter(Boolean))].sort();
  container.innerHTML = `
    ${container === view() ? `<h1>${isNew ? 'Novo disco' : 'Editar disco'}</h1>` : ''}
    <form id="f" class="stack">
      <div class="row" style="align-items:flex-start">
        <div style="width:120px">${coverHtml(r, 'nobadge')}</div>
        <div class="stack" style="flex:1">
          <label class="btn secondary small">📷 Foto da capa<input type="file" accept="image/*" id="photo" hidden></label>
          ${r.photo ? '<button type="button" class="btn secondary small" id="rmphoto">Remover foto</button>' : ''}
        </div>
      </div>
      <label class="field"><span>Título *</span><input type="text" name="title" required value="${esc(r.title)}"></label>
      <label class="field"><span>Artista *</span><input type="text" name="artist" required value="${esc(r.artist)}"></label>
      <div class="grid2">
        <label class="field"><span>Ano</span><input type="number" name="year" value="${esc(r.year)}" min="1900" max="2100"></label>
        <label class="field"><span>Gênero</span><input type="text" name="genre" list="genres" value="${esc(r.genre)}"></label>
      </div>
      <datalist id="genres">${genres.map((g) => `<option value="${esc(g)}">`).join('')}</datalist>
      <div class="grid2">
        <label class="field"><span>Selo</span><input type="text" name="label" value="${esc(r.label)}"></label>
        <label class="field"><span>Nº de catálogo</span><input type="text" name="catalogNo" value="${esc(r.catalogNo)}"></label>
      </div>
      <div class="grid2">
        <label class="field"><span>Estado do disco</span><select name="condition">${CONDITIONS.map((c) => `<option ${c === r.condition ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
        <label class="field"><span>Onde fica</span><select name="status">
          <option value="owned" ${r.status !== 'wish' ? 'selected' : ''}>Na coleção</option>
          <option value="wish" ${r.status === 'wish' ? 'selected' : ''}>Lista de desejos</option></select></label>
      </div>
      <label class="field"><span>Código de barras</span><input type="text" inputmode="numeric" name="barcode" value="${esc(r.barcode)}"></label>
      <label class="field"><span>Notas (prensagem, onde comprou, preço…)</span><textarea name="notes">${esc(r.notes)}</textarea></label>
      <div class="row end">
        <button type="button" class="btn secondary" id="cancel">Cancelar</button>
        <button class="btn">Salvar</button>
      </div>
    </form>`;
  $('#cancel').onclick = () => { draft = null; if (isNew) { addMode = 'search'; location.hash = '#/'; } else history.back(); };
  if ($('#rmphoto')) $('#rmphoto').onclick = () => { syncForm(r); r.photo = ''; renderForm(r, isNew, container); };
  $('#photo').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    syncForm(r); r.photo = await downscale(f, 600); renderForm(r, isNew, container);
  };
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    const before = byId(r.id);
    syncForm(r);
    // se artista/título mudaram, refaz a busca no Spotify
    if (before && (before.artist !== r.artist || before.title !== r.title) && r.spotify?.state !== 'manual') r.spotify = null;
    await saveRecord(r);
    draft = null;
    toast(isNew ? 'Disco adicionado' : 'Alterações salvas');
    location.hash = '#/lp/' + r.id;
    if (!r.spotify && SP.connected() && prefs.autoMatch) {
      matchRecord(r).then((s) => { if (location.hash === '#/lp/' + r.id) renderDetail(r.id); if (s === 'matched') toast('Encontrado no Spotify'); }).catch(() => {});
    }
  };
}

function syncForm(r) {
  const fd = new FormData($('#f'));
  for (const [k, v] of fd.entries()) r[k] = typeof v === 'string' ? v.trim() : v;
  r.year = r.year ? parseInt(r.year, 10) : '';
}

function downscale(file, max) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      res(c.toDataURL('image/jpeg', 0.82));
    };
    img.src = URL.createObjectURL(file);
  });
}

// ---------- Detalhe ----------
function renderDetail(id) {
  const r = byId(id);
  if (!r) { location.hash = '#/'; return; }
  const sp = r.spotify;
  let spHtml;
  if (!SP.connected() && !(sp && sp.state === 'matched')) {
    spHtml = `<p class="muted">Conecte o Spotify para encontrar este disco automaticamente.</p><a class="btn spotify small" href="#/spotify">Conectar Spotify</a>`;
  } else if (sp && (sp.state === 'matched' || sp.state === 'manual')) {
    spHtml = `<div class="result" style="cursor:default">${sp.image ? `<img src="${esc(sp.image)}" alt="">` : '<div class="noimg"></div>'}
        <div><b>${esc(sp.name)}</b><br><span class="muted">${esc(sp.artist)}${sp.year ? ' · ' + esc(sp.year) : ''}</span></div><span class="src sp">✓</span></div>
      <div class="row" style="margin-top:10px"><a class="btn spotify small" href="${esc(sp.url)}" target="_blank" rel="noopener">Abrir no Spotify</a>
        <button class="btn secondary small" id="rematch">Trocar versão</button>
        <button class="btn secondary small" id="unmatch">Desvincular</button></div>`;
  } else if (sp && sp.state === 'review') {
    spHtml = `<p class="muted">Achei versões parecidas. Qual é o seu disco?</p><div class="results" id="cands"></div>
      <div class="row" style="margin-top:8px"><button class="btn secondary small" id="nomatch">Não está no Spotify</button></div>`;
  } else if (sp && sp.state === 'none') {
    spHtml = `<p class="muted">Não encontrei no Spotify.</p><div class="row"><button class="btn secondary small" id="rematch">Buscar de novo</button></div>`;
  } else {
    spHtml = `<button class="btn spotify small" id="rematch">Procurar no Spotify</button>`;
  }
  view().innerHTML = `
    <p><a href="#/">‹ Estante</a></p>
    <div class="detail">
      <div>${coverHtml(r)}</div>
      <div>
        <h1 style="margin-bottom:2px">${esc(r.title)}</h1>
        <div class="muted" style="font-size:18px">${esc(r.artist)}</div>
        <dl class="facts">
          ${r.year ? `<dt>Ano</dt><dd>${esc(r.year)}</dd>` : ''}
          ${r.genre ? `<dt>Gênero</dt><dd>${esc(r.genre)}</dd>` : ''}
          ${r.label ? `<dt>Selo</dt><dd>${esc(r.label)}${r.catalogNo ? ' · ' + esc(r.catalogNo) : ''}</dd>` : ''}
          <dt>Estado</dt><dd>${esc(r.condition)}</dd>
          <dt>Lista</dt><dd>${r.status === 'wish' ? 'Desejos' : 'Coleção'}</dd>
          ${r.barcode ? `<dt>Código</dt><dd>${esc(r.barcode)}</dd>` : ''}
          <dt>Adicionado</dt><dd>${new Date(r.addedAt).toLocaleDateString('pt-BR')}</dd>
        </dl>
        ${r.notes ? `<p style="white-space:pre-wrap">${esc(r.notes)}</p>` : ''}
        <div class="row">
          <a class="btn secondary small" href="#/edit/${r.id}">Editar</a>
          ${r.status === 'wish' ? '<button class="btn small" id="gotit">Comprei! Mover para coleção</button>' : ''}
          <button class="btn danger small" id="del">Excluir</button>
        </div>
        <h2>Spotify</h2>
        <div id="sp">${spHtml}</div>
      </div>
    </div>`;
  $('#del').onclick = async () => {
    if (!confirm(`Excluir "${r.title}" da estante?`)) return;
    await DB.del(r.id); RECORDS = RECORDS.filter((x) => x.id !== r.id);
    toast('Disco excluído'); location.hash = '#/';
  };
  if ($('#gotit')) $('#gotit').onclick = async () => { r.status = 'owned'; await saveRecord(r); toast('Movido para a coleção'); renderDetail(id); };
  if ($('#rematch')) $('#rematch').onclick = async (e) => {
    if (!SP.connected()) { location.hash = '#/spotify'; return; }
    e.target.disabled = true; e.target.textContent = 'Procurando…';
    try {
      const prev = r.spotify;
      await matchRecord(r);
      // "Trocar versão": mostra a lista para escolher
      if (prev && prev.state === 'matched' && r.spotify.candidates?.length) r.spotify = { state: 'review', candidates: r.spotify.candidates };
      await saveRecord(r);
    } catch (err) { toast('Erro no Spotify: ' + err.message); }
    renderDetail(id);
  };
  if ($('#unmatch')) $('#unmatch').onclick = async () => { r.spotify = { state: 'none', candidates: [] }; await saveRecord(r); renderDetail(id); };
  if ($('#nomatch')) $('#nomatch').onclick = async () => { r.spotify = { state: 'none', candidates: [] }; await saveRecord(r); renderDetail(id); };
  if ($('#cands')) {
    const c = sp.candidates || [];
    $('#cands').innerHTML = c.map((a, i) => `<button class="result" data-i="${i}">${a.image ? `<img src="${esc(a.image)}" alt="">` : '<div class="noimg"></div>'}
      <div><b>${esc(a.name)}</b><br><span class="muted">${esc(a.artist)}${a.year ? ' · ' + esc(a.year) : ''}${a.total ? ' · ' + a.total + ' faixas' : ''}</span></div><span class="src sp">Escolher</span></button>`).join('');
    $('#cands').onclick = async (e) => {
      const b = e.target.closest('.result'); if (!b) return;
      const a = c[+b.dataset.i];
      r.spotify = { state: 'manual', ...a, candidates: c, matchedAt: Date.now() };
      if (!r.cover && !r.photo) r.cover = a.image;
      await saveRecord(r); toast('Vinculado ao Spotify'); renderDetail(id);
    };
  }
}

// ---------- Spotify: conexão, busca em lote, playlists ----------
const isMatched = (r) => r.spotify && (r.spotify.state === 'matched' || r.spotify.state === 'manual');

function renderSpotify() {
  const me = JSON.parse(localStorage.getItem('sulco.spme') || 'null');
  const pool = RECORDS.filter((r) => prefs.includeWish || r.status !== 'wish');
  const matched = pool.filter(isMatched);
  const pending = RECORDS.filter((r) => !r.spotify);
  const review = RECORDS.filter((r) => r.spotify?.state === 'review');

  if (!SP.connected()) {
    view().innerHTML = `
      <h1>Conectar ao Spotify</h1>
      <p>O Sulco encontra cada LP no Spotify e monta playlists com a sua coleção. Para isso, você cria uma chave gratuita no Spotify (leva uns 3 minutos, só uma vez).</p>
      <div class="card">
        <ol class="steps">
          <li>Abra o <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">painel de desenvolvedor do Spotify</a> e entre com sua conta (precisa ser Premium).</li>
          <li>Toque em <b>Create app</b>. Nome e descrição podem ser "Sulco".</li>
          <li>Em <b>Redirect URIs</b>, cole exatamente:<br><code id="ruri">${esc(SP.redirectUri())}</code>
            <button class="btn secondary small" id="copy" style="margin-top:6px">Copiar</button></li>
          <li>Marque <b>Web API</b>, aceite os termos e salve.</li>
          <li>Copie o <b>Client ID</b> do app e cole abaixo.</li>
        </ol>
        <label class="field"><span>Client ID</span><input type="text" id="cid" value="${esc(prefs.clientId)}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <button class="btn spotify block" id="login" style="margin-top:12px">Entrar com Spotify</button>
      </div>
      ${location.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname) ? '<p class="muted"><small>⚠️ O Spotify só aceita endereços https. Abra o app pelo endereço publicado.</small></p>' : ''}`;
    $('#copy').onclick = () => navigator.clipboard.writeText(SP.redirectUri()).then(() => toast('Copiado'));
    $('#login').onclick = () => { prefs.clientId = $('#cid').value.trim(); savePrefs(); SP.login(); };
    return;
  }

  view().innerHTML = `
    <h1>Spotify</h1>
    <div class="card row" style="justify-content:space-between">
      <div>Conectado${me ? ' como <b>' + esc(me.name) + '</b>' : ''}</div>
      <button class="btn secondary small" id="logout">Desconectar</button>
    </div>

    <h2>Encontrar discos no Spotify</h2>
    <p class="muted"><b>${RECORDS.filter(isMatched).length}</b> encontrados · <b>${pending.length}</b> ainda não procurados · <b>${review.length}</b> para revisar</p>
    <label class="switch"><span>Procurar automaticamente ao adicionar um disco</span><input type="checkbox" id="auto" ${prefs.autoMatch ? 'checked' : ''}></label>
    <div class="row" style="margin-top:10px">
      <button class="btn spotify" id="matchall" ${pending.length ? '' : 'disabled'}>Procurar ${pending.length} disco(s)</button>
    </div>
    <div id="mprog"></div>
    ${review.length ? `<div class="results">${review.map((r) => `<a class="result" href="#/lp/${r.id}" style="text-decoration:none;color:inherit">${coverHtml(r, 'nobadge').replace('class="cover nobadge"', 'class="cover nobadge" style="width:56px;height:56px"')}
      <div><b>${esc(r.title)}</b><br><span class="muted">${esc(r.artist)}</span></div><span class="src">Revisar</span></a>`).join('')}</div>` : ''}

    <h2>Playlists da coleção</h2>
    <p class="muted">Cria (ou atualiza) playlists privadas na sua conta com os ${matched.length} disco(s) encontrados.</p>
    <div class="card">
      <label class="field"><span>O que entra na playlist</span>
        <select id="pmode"><option value="full">Álbuns completos</option><option value="n">Algumas faixas de cada disco</option></select></label>
      <label class="field" id="nwrap" style="margin-top:10px;${prefs.playlistMode === 'n' ? '' : 'display:none'}"><span>Faixas por disco</span>
        <input type="number" id="pn" min="1" max="10" value="${prefs.tracksPerAlbum}"></label>
      <label class="switch"><span>Também uma playlist por gênero</span><input type="checkbox" id="bygenre" ${prefs.byGenre ? 'checked' : ''}></label>
      <label class="switch"><span>Também uma playlist por década</span><input type="checkbox" id="bydecade" ${prefs.byDecade ? 'checked' : ''}></label>
      <label class="switch"><span>Incluir a lista de desejos</span><input type="checkbox" id="incwish" ${prefs.includeWish ? 'checked' : ''}></label>
      <button class="btn spotify block" id="sync" style="margin-top:12px" ${matched.length ? '' : 'disabled'}>Criar / atualizar playlists</button>
      <div id="pprog"></div>
    </div>

    <h2>Biblioteca</h2>
    <p class="muted">Salva os álbuns encontrados na sua Biblioteca do Spotify (aba "Álbuns").</p>
    <button class="btn secondary" id="savelib" ${matched.length ? '' : 'disabled'}>Salvar ${matched.length} álbum(ns) na biblioteca</button>`;

  $('#pmode').value = prefs.playlistMode;
  $('#logout').onclick = () => { SP.logout(); renderSpotify(); };
  $('#auto').onchange = (e) => { prefs.autoMatch = e.target.checked; savePrefs(); };
  $('#pmode').onchange = (e) => { prefs.playlistMode = e.target.value; savePrefs(); $('#nwrap').style.display = e.target.value === 'n' ? '' : 'none'; };
  $('#pn').onchange = (e) => { prefs.tracksPerAlbum = Math.max(1, Math.min(10, +e.target.value || 3)); savePrefs(); };
  $('#bygenre').onchange = (e) => { prefs.byGenre = e.target.checked; savePrefs(); };
  $('#bydecade').onchange = (e) => { prefs.byDecade = e.target.checked; savePrefs(); };
  $('#incwish').onchange = (e) => { prefs.includeWish = e.target.checked; savePrefs(); renderSpotify(); };

  $('#matchall').onclick = async (e) => {
    e.target.disabled = true;
    const box = $('#mprog');
    let done = 0; const counts = { matched: 0, review: 0, none: 0 };
    for (const r of pending) {
      box.innerHTML = `<div class="progress"><div style="width:${(done / pending.length) * 100}%"></div></div><small>${esc(r.artist)} — ${esc(r.title)}</small>`;
      try { counts[await matchRecord(r)]++; } catch (err) {
        if (err.message === 'not_connected') { toast('Sessão do Spotify expirou'); return renderSpotify(); }
      }
      done++;
    }
    toast(`${counts.matched} encontrados, ${counts.review} para revisar, ${counts.none} sem resultado`, 4000);
    renderSpotify();
  };

  $('#sync').onclick = async (e) => {
    e.target.disabled = true;
    try { await syncPlaylists($('#pprog')); } catch (err) { toast('Erro: ' + err.message, 5000); }
    e.target.disabled = false;
  };

  $('#savelib').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const uris = matched.map((r) => r.spotify.uri || 'spotify:album:' + r.spotify.id);
      for (let i = 0; i < uris.length; i += 40) {
        await SP.api('/me/library?' + new URLSearchParams({ uris: uris.slice(i, i + 40).join(',') }), { method: 'PUT' });
      }
      toast('Álbuns salvos na sua biblioteca');
    } catch (err) { toast('Erro: ' + err.message, 5000); }
    e.target.disabled = false;
  };
}

function decadeOf(y) { return y ? Math.floor(y / 10) * 10 : null; }

async function syncPlaylists(box) {
  const pool = RECORDS.filter((r) => isMatched(r) && (prefs.includeWish || r.status !== 'wish'))
    .sort((a, b) => norm(a.artist).localeCompare(norm(b.artist)) || (a.year || 0) - (b.year || 0));
  const groups = [{ key: 'all', name: 'Sulco · Minha coleção de vinil', recs: pool }];
  if (prefs.byGenre) {
    const m = new Map(); pool.forEach((r) => { if (r.genre) { if (!m.has(r.genre)) m.set(r.genre, []); m.get(r.genre).push(r); } });
    for (const [g, recs] of m) groups.push({ key: 'g:' + norm(g), name: 'Sulco · ' + g, recs });
  }
  if (prefs.byDecade) {
    const m = new Map(); pool.forEach((r) => { const d = decadeOf(r.year); if (d) { if (!m.has(d)) m.set(d, []); m.get(d).push(r); } });
    for (const [d, recs] of [...m].sort((a, b) => a[0] - b[0])) groups.push({ key: 'd:' + d, name: `Sulco · Anos ${String(d).slice(-2)}${d < 2000 ? '' : ` (${d})`}`, recs });
  }

  const set = (pct, msg) => { box.innerHTML = `<div class="progress"><div style="width:${pct}%"></div></div><small>${esc(msg)}</small>`; };
  // 1) faixas de cada álbum
  for (let i = 0; i < pool.length; i++) {
    set((i / pool.length) * 60, `Lendo faixas: ${pool[i].title}`);
    await albumTrackUris(pool[i]);
  }
  const tracksFor = (r) => (prefs.playlistMode === 'full' ? r.spotify.tracks : r.spotify.tracks.slice(0, prefs.tracksPerAlbum));

  // 2) cria/atualiza cada playlist
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    set(60 + (gi / groups.length) * 40, `Atualizando "${g.name}"`);
    const uris = [...new Set(g.recs.flatMap(tracksFor))].slice(0, 10000);
    const desc = `Gerada pelo Sulco a partir de ${g.recs.length} LP(s) da coleção. Atualizada em ${new Date().toLocaleDateString('pt-BR')}.`;
    let pid = prefs.playlists[g.key];
    if (pid) {
      try { await SP.api(`/playlists/${pid}/items`, { method: 'PUT', body: JSON.stringify({ uris: uris.slice(0, 100) }) }); }
      catch (err) { if (err.status === 404 || err.status === 403) pid = null; else throw err; }
      if (pid) await SP.api(`/playlists/${pid}`, { method: 'PUT', body: JSON.stringify({ description: desc }) }).catch(() => {});
    }
    if (!pid) {
      const pl = await SP.api('/me/playlists', { method: 'POST', body: JSON.stringify({ name: g.name, description: desc, public: false }) });
      pid = pl.id; prefs.playlists[g.key] = pid; savePrefs();
      if (uris.length) await SP.api(`/playlists/${pid}/items`, { method: 'POST', body: JSON.stringify({ uris: uris.slice(0, 100) }) });
    }
    for (let i = 100; i < uris.length; i += 100) {
      await SP.api(`/playlists/${pid}/items`, { method: 'POST', body: JSON.stringify({ uris: uris.slice(i, i + 100) }) });
    }
  }
  set(100, `${groups.length} playlist(s) prontas no seu Spotify`);
  toast('Playlists atualizadas no Spotify', 3500);
}

// ---------- Mais: estatísticas e backup ----------
function renderMore() {
  const owned = RECORDS.filter((r) => r.status !== 'wish');
  const count = (fn) => { const m = new Map(); owned.forEach((r) => { const k = fn(r); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m].sort((a, b) => b[1] - a[1]); };
  const bars = (rows) => { const max = Math.max(1, ...rows.map((x) => x[1])); return rows.slice(0, 8).map(([k, v]) => `<div class="bar"><span>${esc(k)}</span><div class="b" style="width:${(v / max) * 100}%"></div><span>${v}</span></div>`).join('') || '<p class="muted">Sem dados ainda.</p>'; };
  const decades = count((r) => decadeOf(r.year) && 'Anos ' + String(decadeOf(r.year)).slice(-2)).sort((a, b) => a[0].localeCompare(b[0]));
  view().innerHTML = `
    <h1>Coleção em números</h1>
    <div class="stats"><span><b>${owned.length}</b> discos</span><span><b>${new Set(owned.map((r) => norm(r.artist))).size}</b> artistas</span></div>
    <h2>Gêneros</h2><div class="bars">${bars(count((r) => r.genre))}</div>
    <h2>Décadas</h2><div class="bars">${bars(decades)}</div>
    <h2>Artistas com mais discos</h2><div class="bars">${bars(count((r) => r.artist))}</div>

    <h2>Backup</h2>
    <p class="muted">Seus dados ficam só neste aparelho. Exporte de vez em quando para não perder nada.</p>
    <div class="row">
      <button class="btn secondary" id="exp">Exportar backup</button>
      <label class="btn secondary">Importar backup<input type="file" accept="application/json,.json" id="imp" hidden></label>
      <button class="btn secondary" id="csv">Exportar planilha (CSV)</button>
    </div>
    <h2>Sobre</h2>
    <p class="muted"><small>Sulco · dados de discos via MusicBrainz e Cover Art Archive; integração com a Web API do Spotify.</small></p>`;
  $('#exp').onclick = () => download(`sulco-backup-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ app: 'sulco', version: 1, exportedAt: new Date().toISOString(), records: RECORDS }, null, 1), 'application/json');
  $('#csv').onclick = () => {
    const cols = ['artist', 'title', 'year', 'genre', 'label', 'catalogNo', 'barcode', 'condition', 'status', 'notes'];
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const lines = [cols.concat('spotify').join(','), ...RECORDS.map((r) => cols.map((c) => q(r[c])).concat(q(isMatched(r) ? r.spotify.url : '')).join(','))];
    download(`sulco-${new Date().toISOString().slice(0, 10)}.csv`, '\ufeff' + lines.join('\n'), 'text/csv');
  };
  $('#imp').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const recs = Array.isArray(j) ? j : j.records;
      if (!Array.isArray(recs)) throw new Error('formato');
      let n = 0;
      for (const r of recs) { if (r && r.id && r.title) { await saveRecord(r); n++; } }
      toast(`${n} disco(s) importados`);
      renderMore();
    } catch (err) { toast('Arquivo de backup inválido'); }
  };
}

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- início ----------
(async function start() {
  await DB.open();
  await loadRecords();
  try { await SP.handleRedirect(); } catch (e) { toast('Erro no login do Spotify'); }
  window.addEventListener('hashchange', () => { draft = null; route(); });
  route();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
