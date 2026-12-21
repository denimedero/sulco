/* Vinyl shelf app with Spotify integration.
   Runs fully in the browser: records live in IndexedDB on the device and Spotify
   login uses Authorization Code + PKCE (no server, no client secret). */
'use strict';

const BRAND = window.BRAND || { name: 'Sulco', tagline: '', playlistPrefix: 'Sulco' };

// ---------- utils ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const view = () => $('#view');

function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')
    .replace(/\s+-\s+(remaster|deluxe|expanded|edition|live|mono|stereo).*$/g, '')
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); };
const CONDITIONS = ['M', 'NM', 'VG+', 'VG', 'G+', 'G', 'F/P'];

// ---------- prefs ----------
const PREF_KEY = 'sulco.prefs';
const prefs = Object.assign({
  shelfView: 'grid', sort: 'artist', filter: 'owned', genre: '',
  clientId: '', lang: 'auto', sound: true,
  playlistMode: 'full', tracksPerAlbum: 3,
  byGenre: false, byDecade: false, includeWish: false,
  playlists: {}, autoMatch: true, insertKind: 'back',
}, JSON.parse(localStorage.getItem(PREF_KEY) || '{}'));
const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));

// ---------- i18n ----------
function lang() {
  if (prefs.lang !== 'auto' && window.STRINGS[prefs.lang]) return prefs.lang;
  const nav = (navigator.languages || [navigator.language || 'en']).map((l) => l.slice(0, 2));
  return nav.find((l) => window.STRINGS[l]) || 'en';
}
function t(key, vars = {}) {
  const s = (window.STRINGS[lang()] || {})[key] ?? window.STRINGS.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => (k === 'app' ? BRAND.name : vars[k] ?? ''));
}
const locale = () => (lang() === 'pt' ? 'pt-BR' : 'en-US');
const fmtDate = (ms) => new Date(ms).toLocaleDateString(locale());
function decadeLabel(d) { return t('decade_label', { d: d < 2000 ? String(d).slice(-2) : String(d) }); }
function applyChrome() {
  document.documentElement.lang = lang();
  document.title = BRAND.name + (BRAND.tagline ? ' · ' + BRAND.tagline : '');
  $('#brandname').textContent = BRAND.name;
  const tabs = { shelf: 'tab_shelf', add: 'tab_add', spotify: 'tab_spotify', more: 'tab_more' };
  $$('.tabbar a').forEach((a) => { a.lastChild.textContent = t(tabs[a.dataset.tab]); });
}

// ---------- local DB (IndexedDB) ----------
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
      const tr = this.db.transaction('records', mode);
      const out = fn(tr.objectStore('records'));
      tr.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      tr.onerror = () => rej(tr.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(r) { return this.tx('readwrite', (s) => s.put(r)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
};

let RECORDS = [];
async function saveRecord(r) {
  r.updatedAt = Date.now();
  await DB.put(r);
  const i = RECORDS.findIndex((x) => x.id === r.id);
  if (i >= 0) RECORDS[i] = r; else RECORDS.push(r);
}
const byId = (id) => RECORDS.find((r) => r.id === id);
const owned = () => RECORDS.filter((r) => r.status !== 'wish');

// ---------- sound: needle drop crackle (generated, no audio files) ----------
let audioCtx = null;
function crackle() {
  if (!prefs.sound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const ctx = audioCtx, len = ctx.sampleRate * 1.6;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      let v = (Math.random() * 2 - 1) * 0.018;                       // surface hiss
      if (Math.random() < 0.0009) v += (Math.random() * 2 - 1) * 0.6;  // pops
      d[i] = v;
    }
    for (let i = 0; i < 900; i++) d[i] += Math.sin(i / 9) * (1 - i / 900) * 0.35; // needle touch
    const src = ctx.createBufferSource(); src.buffer = buf;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 5200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.5, ctx.currentTime + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 1.6);
    src.connect(lp).connect(g).connect(ctx.destination);
    src.start();
  } catch (e) { /* no audio */ }
}

// ---------- Spotify (PKCE) ----------
const SP = {
  scopes: 'playlist-modify-private playlist-modify-public user-library-modify',
  redirectUri() { return location.origin + location.pathname; },
  get tok() { return JSON.parse(localStorage.getItem('sulco.sp') || 'null'); },
  set tok(v) { v ? localStorage.setItem('sulco.sp', JSON.stringify(v)) : localStorage.removeItem('sulco.sp'); },
  connected() { return !!(this.tok && this.tok.refresh_token); },

  async login() {
    if (!prefs.clientId) { toast(t('paste_id')); return; }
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
    if (q.get('error')) { toast(t('login_cancel')); return true; }
    if (!saved || saved.state !== q.get('state')) { toast(t('login_bad')); return true; }
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: q.get('code'), redirect_uri: this.redirectUri(),
      client_id: prefs.clientId, code_verifier: saved.verifier,
    });
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    localStorage.removeItem('sulco.pkce');
    if (!r.ok) { toast(t('login_fail', { s: r.status })); return true; }
    const j = await r.json();
    this.tok = { ...j, expires_at: Date.now() + j.expires_in * 1000 - 60000 };
    try { const me = await this.api('/me'); localStorage.setItem('sulco.spme', JSON.stringify({ name: me.display_name || me.id })); } catch (e) { /* ok */ }
    toast(t('connected'));
    return true;
  },

  async token() {
    const tk = this.tok;
    if (!tk) throw new Error('not_connected');
    if (Date.now() < tk.expires_at) return tk.access_token;
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tk.refresh_token, client_id: prefs.clientId });
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!r.ok) { this.tok = null; throw new Error('not_connected'); }
    const j = await r.json();
    this.tok = { ...tk, ...j, refresh_token: j.refresh_token || tk.refresh_token, expires_at: Date.now() + j.expires_in * 1000 - 60000 };
    return this.tok.access_token;
  },

  async api(path, opts = {}, tries = 0) {
    const token = await this.token();
    const r = await fetch('https://api.spotify.com/v1' + path, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    });
    if (r.status === 429 && tries < 5) {
      await sleep((parseInt(r.headers.get('Retry-After') || '2', 10) + 1) * 1000);
      return this.api(path, opts, tries + 1);
    }
    if (r.status === 401 && tries < 1) {
      const tk = this.tok; if (tk) { tk.expires_at = 0; this.tok = tk; }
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

// ---------- matching LP ↔ Spotify ----------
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
  if (ranked.length && ranked[0].s >= 4) rec.spotify = { state: 'matched', ...spAlbumSummary(ranked[0].al), candidates, matchedAt: Date.now() };
  else if (ranked.length) rec.spotify = { state: 'review', candidates };
  else rec.spotify = { state: 'none', candidates: [] };
  if (rec.spotify.state === 'matched' && !rec.cover && !rec.photo) rec.cover = rec.spotify.image;
  await saveRecord(rec);
  return rec.spotify.state;
}

// Tracks (names + durations + uris), cached on the record.
async function albumTracks(rec) {
  const sp = rec.spotify;
  if (sp.trackList && sp.trackList.length) return sp.trackList;
  const list = [];
  let url = `/albums/${sp.id}/tracks?limit=50`;
  while (url) {
    const j = await SP.api(url);
    (j.items || []).forEach((tr) => list.push({ uri: tr.uri, name: tr.name, ms: tr.duration_ms, n: tr.track_number, disc: tr.disc_number || 1 }));
    url = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
  }
  sp.trackList = list;
  sp.tracks = list.map((x) => x.uri);
  await saveRecord(rec);
  return list;
}

// ---------- MusicBrainz + Cover Art Archive ----------
let mbLast = 0;
async function mb(path) {
  const wait = 1100 - (Date.now() - mbLast);
  if (wait > 0) await sleep(wait);
  mbLast = Date.now();
  const r = await fetch('https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json');
  if (!r.ok) throw new Error('MusicBrainz ' + r.status);
  return r.json();
}
const credit = (ac) => (ac || []).map((c) => c.name + (c.joinphrase || '')).join('');
function titleCase(s) { return s.length <= 3 ? s.toUpperCase() : s.replace(/\b\w/g, (c) => c.toUpperCase()); }

async function mbSearch(text) {
  const j = await mb('release-group?' + new URLSearchParams({ query: text, limit: '12' }));
  return (j['release-groups'] || [])
    .filter((g) => !g['primary-type'] || ['Album', 'EP'].includes(g['primary-type']))
    .map((g) => ({
      source: 'mb', title: g.title, artist: credit(g['artist-credit']),
      year: (g['first-release-date'] || '').slice(0, 4),
      genre: titleCase((g.tags || []).sort((a, b) => b.count - a.count)[0]?.name || ''),
      cover: `https://coverartarchive.org/release-group/${g.id}/front-250`, mbid: g.id,
    }));
}

async function mbBarcode(code) {
  const j = await mb('release?' + new URLSearchParams({ query: 'barcode:' + code, limit: '5' }));
  return (j.releases || []).map((r) => ({
    source: 'mb', title: r.title, artist: credit(r['artist-credit']), year: (r.date || '').slice(0, 4),
    label: r['label-info']?.[0]?.label?.name || '', catalogNo: r['label-info']?.[0]?.['catalog-number'] || '',
    barcode: code, cover: `https://coverartarchive.org/release/${r.id}/front-250`,
    mbid: r['release-group']?.id || '', mbRelease: r.id,
  }));
}

const CAA_KIND = { Back: 'back', Booklet: 'booklet', Medium: 'label_a', Liner: 'insert', Tray: 'other', Obi: 'other', Spine: 'other', Track: 'other', Poster: 'insert', Sticker: 'other' };

// Finds scanned back covers, inserts and labels on the Cover Art Archive.
async function findScans(rec) {
  let releases = [];
  if (rec.mbRelease) releases = [{ id: rec.mbRelease, 'cover-art-archive': { count: 99 } }];
  let rg = rec.mbid;
  if (!rg) {
    const q = `releasegroup:"${rec.title.replace(/"/g, '')}" AND artist:"${rec.artist.replace(/"/g, '')}"`;
    const j = await mb('release-group?' + new URLSearchParams({ query: q, limit: '1' }));
    rg = j['release-groups']?.[0]?.id;
    if (rg) { rec.mbid = rg; }
  }
  if (rg) {
    const j = await mb('release?' + new URLSearchParams({ 'release-group': rg, limit: '100' }));
    const vinylFirst = (r) => ((r.media || []).some((m) => /vinyl/i.test(m.format || '')) ? 1 : 0);
    releases = releases.concat((j.releases || [])
      .filter((r) => (r['cover-art-archive']?.count || 0) > 1)
      .sort((a, b) => vinylFirst(b) - vinylFirst(a) || b['cover-art-archive'].count - a['cover-art-archive'].count));
  }
  for (const rel of releases.slice(0, 3)) {
    const r = await fetch('https://coverartarchive.org/release/' + rel.id);
    if (!r.ok) continue;
    const j = await r.json();
    const imgs = (j.images || []).filter((im) => !im.front);
    if (!imgs.length) continue;
    return imgs.slice(0, 16).map((im) => ({
      id: uid(), online: true,
      kind: CAA_KIND[(im.types || [])[0]] || 'other',
      src: im.thumbnails?.['1200'] || im.thumbnails?.large || im.image,
      caption: im.comment || '',
    }));
  }
  return [];
}

// ---------- router ----------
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
      fn(...m.slice(1));
      window.scrollTo(0, 0);
      return;
    }
  }
  location.hash = '#/';
}

// ---------- shared pieces ----------
function coverHtml(r, opts = {}) {
  const src = r.photo || r.cover;
  const tone = ['', 'alt', 'alt2'][hash(r.id) % 3];
  const ph = `<div class="ph"><b>${esc(r.title)}</b><i>${esc(r.artist)}</i></div>`;
  const img = src ? `<img loading="lazy" src="${esc(src)}" alt="" onerror="this.remove()">` : '';
  let marks = '';
  if (!opts.plain) {
    if (r.spotify?.state === 'matched' || r.spotify?.state === 'manual') marks += '<span class="dot matched" title="Spotify">♫</span>';
    else if (r.spotify?.state === 'review') marks += '<span class="dot review">?</span>';
    if (r.status === 'wish') marks += `<span class="tag-wish">${esc(t('f_wish'))}</span>`;
  }
  return `<div class="cover ${tone}">${ph}${img}${marks}</div>`;
}
function vinylHtml(r, cls = '') {
  const src = r.photo || r.cover;
  return `<div class="vinyl ${cls}"><div class="label" style="${src ? `background-image:url('${esc(src).replace(/'/g, '%27')}')` : ''}"></div></div>`;
}
const isMatched = (r) => r.spotify && (r.spotify.state === 'matched' || r.spotify.state === 'manual');
function decadeOf(y) { return y ? Math.floor(y / 10) * 10 : null; }

// ---------- Shelf (home) ----------
let todayPick = null;
function pickToday(shuffle) {
  const pool = owned();
  if (!pool.length) return null;
  if (shuffle) {
    let next; do { next = pool[Math.floor(Math.random() * pool.length)]; } while (pool.length > 1 && next.id === todayPick);
    todayPick = next.id;
  } else if (!todayPick || !byId(todayPick)) {
    todayPick = pool[hash(new Date().toDateString()) % pool.length].id;
  }
  return byId(todayPick);
}

function filteredRecords(q = '') {
  const nq = norm(q);
  let list = RECORDS.filter((r) => (prefs.filter === 'all' ? true : prefs.filter === 'wish' ? r.status === 'wish' : r.status !== 'wish'));
  if (prefs.genre) list = list.filter((r) => (r.genre || t('no_genre')) === prefs.genre);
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
  if (!RECORDS.length) {
    view().innerHTML = `<div class="empty"><div class="vinyl spinning"><div class="label"></div></div>
      <h1>${t('empty_title')}</h1><p>${t('empty_text')}</p><a class="btn" href="#/add">${t('empty_cta')}</a></div>`;
    return;
  }
  const o = owned();
  const genres = [...new Set(RECORDS.map((r) => r.genre || t('no_genre')))].sort();
  const matched = o.filter(isMatched).length;
  const pick = pickToday(false);
  const crate = [...o].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 30);

  view().innerHTML = `
    ${pick ? `<section class="today" id="today"></section>` : ''}
    ${crate.length > 2 ? `<div class="section-head"><h2>${t('crate_title')}</h2><span class="eyebrow">${t('crate_hint')}</span></div>
      <div class="crate" id="crate">${crate.map((r) => `<a href="#/lp/${r.id}" data-id="${r.id}">${coverHtml(r, { plain: true })}</a>`).join('')}</div>
      <div class="crate-caption" id="crateCap"></div>` : ''}
    <div class="section-head"><h2>${t('shelf_title')}</h2></div>
    <div class="toolbar">
      <input type="search" id="q" placeholder="${esc(t('search_ph'))}" autocomplete="off">
      <select id="sort" aria-label="Sort">
        ${['artist', 'title', 'year', 'added'].map((k) => `<option value="${k}">${t('sort_' + k)}</option>`).join('')}
      </select>
      <button class="iconbtn" id="viewtoggle" aria-label="Grid / list">${prefs.shelfView === 'grid' ? '☰' : '▦'}</button>
    </div>
    <div class="chips" id="chips">
      ${['owned', 'wish', 'all'].map((f) => `<button class="chip ${prefs.filter === f ? 'on' : ''}" data-f="${f}">${t('f_' + f)}</button>`).join('')}
      ${genres.map((g) => `<button class="chip ${prefs.genre === g ? 'on' : ''}" data-g="${esc(g)}">${esc(g)}</button>`).join('')}
    </div>
    <div class="stats"><span><b>${o.length}</b> ${t('st_records')}</span><span><b>${matched}</b> ${t('st_spotify')}</span>
      <span><b>${RECORDS.length - o.length}</b> ${t('st_wish')}</span></div>
    <div id="shelf"></div>`;

  if (pick) drawToday(pick);
  if ($('#crate')) setupCrate();
  $('#sort').value = prefs.sort;
  const draw = () => {
    const list = filteredRecords($('#q').value);
    const el = $('#shelf');
    if (!list.length) { el.className = ''; el.innerHTML = `<p class="empty">${t('nothing_found')}</p>`; return; }
    el.className = prefs.shelfView === 'grid' ? 'shelf' : 'list';
    el.innerHTML = list.map((r) => prefs.shelfView === 'grid'
      ? `<a class="lp" href="#/lp/${r.id}">${coverHtml(r)}<div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}</div></a>`
      : `<a class="item" href="#/lp/${r.id}">${coverHtml(r, { plain: true })}<div><div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}${r.genre ? ' · ' + esc(r.genre) : ''}</div></div>
         <span>${isMatched(r) ? '<span class="dot matched">♫</span>' : r.spotify?.state === 'review' ? '<span class="dot review">?</span>' : ''}</span></a>`).join('');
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

function drawToday(r) {
  const el = $('#today');
  el.innerHTML = `
    <div class="stage">${vinylHtml(r, 'spinning')}<a href="#/lp/${r.id}">${coverHtml(r, { plain: true })}</a></div>
    <div class="txt">
      <span class="eyebrow">${t('today_eyebrow')}</span>
      <h3>${esc(r.title)}</h3>
      <p>${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}</p>
      <div class="actions">
        <a class="btn small" href="#/lp/${r.id}">${t('today_open')}</a>
        <button class="btn small ghost" id="shuffle">${t('today_shuffle')}</button>
      </div>
    </div>`;
  $('#shuffle').onclick = () => { crackle(); drawToday(pickToday(true)); };
}

function setupCrate() {
  const crate = $('#crate');
  const items = $$('a', crate);
  const cap = $('#crateCap');
  let raf = 0, current = null;
  const update = () => {
    raf = 0;
    const box = crate.getBoundingClientRect();
    const mid = box.left + box.width / 2;
    let best = null, bestD = 1e9;
    items.forEach((a, i) => {
      const r = a.getBoundingClientRect();
      const off = (r.left + r.width / 2 - mid) / r.width;   // -1 … 1 around the centre
      const c = Math.max(-2.2, Math.min(2.2, off));
      a.style.transform = `translateZ(${-Math.abs(c) * 90}px) rotateY(${-c * 38}deg) scale(${1 - Math.min(Math.abs(c), 1) * 0.08})`;
      a.style.zIndex = String(100 - Math.round(Math.abs(off) * 10));
      a.style.opacity = String(1 - Math.min(Math.abs(c) / 2.2, 1) * 0.5);
      if (Math.abs(off) < bestD) { bestD = Math.abs(off); best = a; }
    });
    if (best && best !== current) {
      current = best;
      const r = byId(best.dataset.id);
      cap.innerHTML = `<b>${esc(r.title)}</b><span>${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}</span>`;
    }
  };
  crate.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(update); }, { passive: true });
  // start in the middle of the crate
  const start = items[Math.min(1, items.length - 1)];
  crate.scrollLeft = start.offsetLeft - crate.clientWidth / 2 + start.offsetWidth / 2;
  update();
}

// ---------- Add ----------
let addMode = 'search';
let draft = null;

function renderAdd() {
  if (draft) return renderForm(draft, true);
  view().innerHTML = `
    <h1>${t('add_title')}</h1>
    <div class="seg" id="seg">
      ${['search', 'barcode', 'manual'].map((m) => `<button data-m="${m}" class="${addMode === m ? 'on' : ''}">${t('add_' + m)}</button>`).join('')}
    </div>
    <div id="addbody"></div>`;
  $('#seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { addMode = b.dataset.m; renderAdd(); } });
  const body = $('#addbody');
  if (addMode === 'manual') return renderForm(newRecord({}), true, body);
  if (addMode === 'search') {
    body.innerHTML = `<form id="sf" class="row"><input type="search" id="sq" placeholder="${esc(t('add_search_ph'))}" style="flex:1" autocomplete="off">
      <button class="btn">${t('add_search_btn')}</button></form>
      <p><small>${t('add_search_note', { sp: SP.connected() ? t('add_search_note_sp') : t('add_search_note_nosp') })}</small></p>
      <div class="results" id="res"></div>`;
    $('#sq').focus();
    $('#sf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = $('#sq').value.trim(); if (!text) return;
      const res = $('#res'); res.innerHTML = `<p class="muted">${t('searching')}</p>`;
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
    body.innerHTML = `<form id="bf" class="row"><input type="text" inputmode="numeric" id="bq" placeholder="${esc(t('add_barcode_ph'))}" style="flex:1">
      <button class="btn">${t('add_barcode_btn')}</button></form>
      <p><small>${t('add_barcode_note')}</small></p>
      <div class="results" id="res"></div>`;
    $('#bf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('#bq').value.replace(/\D/g, ''); if (!code) return;
      const res = $('#res'); res.innerHTML = `<p class="muted">${t('searching')}</p>`;
      const items = await mbBarcode(code).catch(() => []);
      if (!items.length) { res.innerHTML = `<p class="muted">${t('barcode_none')}</p>`; return; }
      showResults(res, items);
    });
  }
}

function showResults(el, items) {
  if (!items.length) { el.innerHTML = `<p class="muted">${t('no_results')}</p>`; return; }
  el.innerHTML = items.map((it, i) => `<button class="result" data-i="${i}">
      ${it.cover ? `<img src="${esc(it.cover)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'noimg'}))">` : '<div class="noimg"></div>'}
      <div><b>${esc(it.title)}</b><br><span class="muted">${esc(it.artist)}${it.year ? ' · ' + esc(it.year) : ''}</span></div>
      <span class="src ${it.source === 'sp' ? 'sp' : ''}">${it.source === 'sp' ? 'Spotify' : 'MusicBrainz'}</span></button>`).join('');
  el.onclick = (e) => {
    const b = e.target.closest('.result'); if (!b) return;
    const it = items[+b.dataset.i];
    draft = newRecord({
      title: it.title, artist: it.artist, year: it.year ? +it.year : '', genre: it.genre || '',
      label: it.label || '', catalogNo: it.catalogNo || '', barcode: it.barcode || '', cover: it.cover || '',
      mbid: it.mbid || '', mbRelease: it.mbRelease || '',
    });
    if (it.spAlbum) draft.spotify = { state: 'matched', ...spAlbumSummary(it.spAlbum), matchedAt: Date.now() };
    renderForm(draft, true);
  };
}

function newRecord(o) {
  return Object.assign({ id: uid(), artist: '', title: '', year: '', genre: '', label: '', catalogNo: '', barcode: '',
    condition: 'VG+', status: 'owned', notes: '', liner: '', cover: '', photo: '', inserts: [], addedAt: Date.now(), spotify: null }, o);
}

function renderEdit(id) { const r = byId(id); if (!r) { location.hash = '#/'; return; } renderForm(structuredClone(r), false); }

function renderForm(r, isNew, container = view()) {
  const genres = [...new Set(RECORDS.map((x) => x.genre).filter(Boolean))].sort();
  container.innerHTML = `
    ${container === view() ? `<h1>${isNew ? t('new_record') : t('edit_record')}</h1>` : ''}
    <form id="f" class="stack">
      <div class="row" style="align-items:flex-start;gap:16px">
        <div style="width:128px">${coverHtml(r, { plain: true })}</div>
        <div class="stack" style="flex:1">
          <label class="btn secondary small">${t('photo_cover')}<input type="file" accept="image/*" id="photo" hidden></label>
          ${r.photo ? `<button type="button" class="btn ghost small" id="rmphoto">${t('remove_photo')}</button>` : ''}
        </div>
      </div>
      <label class="field"><span>${t('f_title')} *</span><input type="text" name="title" required value="${esc(r.title)}"></label>
      <label class="field"><span>${t('f_artist')} *</span><input type="text" name="artist" required value="${esc(r.artist)}"></label>
      <div class="grid2">
        <label class="field"><span>${t('f_year')}</span><input type="number" name="year" value="${esc(r.year)}" min="1900" max="2100"></label>
        <label class="field"><span>${t('f_genre')}</span><input type="text" name="genre" list="genres" value="${esc(r.genre)}"></label>
      </div>
      <datalist id="genres">${genres.map((g) => `<option value="${esc(g)}">`).join('')}</datalist>
      <div class="grid2">
        <label class="field"><span>${t('f_label')}</span><input type="text" name="label" value="${esc(r.label)}"></label>
        <label class="field"><span>${t('f_catno')}</span><input type="text" name="catalogNo" value="${esc(r.catalogNo)}"></label>
      </div>
      <div class="grid2">
        <label class="field"><span>${t('f_condition')}</span><select name="condition">${CONDITIONS.map((c) => `<option ${c === r.condition ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
        <label class="field"><span>${t('f_where')}</span><select name="status">
          <option value="owned" ${r.status !== 'wish' ? 'selected' : ''}>${t('f_in_collection')}</option>
          <option value="wish" ${r.status === 'wish' ? 'selected' : ''}>${t('f_in_wish')}</option></select></label>
      </div>
      <label class="field"><span>${t('f_barcode')}</span><input type="text" inputmode="numeric" name="barcode" value="${esc(r.barcode)}"></label>
      <label class="field"><span>${t('f_liner')}</span><textarea name="liner">${esc(r.liner || '')}</textarea></label>
      <label class="field"><span>${t('f_notes')}</span><textarea name="notes">${esc(r.notes)}</textarea></label>
      <div class="row end">
        <button type="button" class="btn secondary" id="cancel">${t('cancel')}</button>
        <button class="btn">${t('save')}</button>
      </div>
    </form>`;
  $('#cancel').onclick = () => { draft = null; if (isNew) { addMode = 'search'; location.hash = '#/'; } else history.back(); };
  if ($('#rmphoto')) $('#rmphoto').onclick = () => { syncForm(r); r.photo = ''; renderForm(r, isNew, container); };
  $('#photo').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    syncForm(r); r.photo = await downscale(f, 900, 0.85); renderForm(r, isNew, container);
  };
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    const before = byId(r.id);
    syncForm(r);
    if (before && (before.artist !== r.artist || before.title !== r.title) && r.spotify?.state !== 'manual') r.spotify = null;
    await saveRecord(r);
    draft = null;
    toast(isNew ? t('added') : t('saved'));
    location.hash = '#/lp/' + r.id;
    if (!r.spotify && SP.connected() && prefs.autoMatch) {
      matchRecord(r).then((s) => { if (location.hash === '#/lp/' + r.id) renderDetail(r.id); if (s === 'matched') toast(t('found_spotify')); }).catch(() => {});
    }
  };
}

function syncForm(r) {
  const fd = new FormData($('#f'));
  for (const [k, v] of fd.entries()) r[k] = typeof v === 'string' ? v.trim() : v;
  r.year = r.year ? parseInt(r.year, 10) : '';
}

function downscale(file, max, q = 0.82) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      res(c.toDataURL('image/jpeg', q));
    };
    img.src = URL.createObjectURL(file);
  });
}

// ---------- Record detail ----------
const INSERT_KINDS = ['back', 'sleeve', 'insert', 'booklet', 'label_a', 'other'];
const kindLabel = (k) => t({ back: 'k_back', sleeve: 'k_sleeve', insert: 'k_insert', booklet: 'k_booklet', label_a: 'k_label_a', other: 'k_other', front: 'k_front' }[k] || 'k_other');
const fmtMs = (ms) => { const s = Math.round((ms || 0) / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

function tracklistHtml(list) {
  const discs = new Map();
  list.forEach((tr) => { if (!discs.has(tr.disc)) discs.set(tr.disc, []); discs.get(tr.disc).push(tr); });
  let side = 0;
  const sides = [];
  for (const tracks of discs.values()) {
    const half = Math.ceil(tracks.length / 2);
    [tracks.slice(0, half), tracks.slice(half)].forEach((part) => { if (part.length) sides.push({ s: String.fromCharCode(65 + side++), part }); });
  }
  return sides.map(({ s, part }) => `<div class="side"><h4>${t('side', { s })}</h4><ol>${part.map((tr, i) =>
    `<li><span class="n">${s}${i + 1}</span><span>${esc(tr.name)}</span><span class="d">${fmtMs(tr.ms)}</span></li>`).join('')}</ol></div>`).join('');
}

function renderDetail(id) {
  const r = byId(id);
  if (!r) { location.hash = '#/'; return; }
  r.inserts = r.inserts || [];
  const sp = r.spotify;
  let spHtml;
  if (!SP.connected() && !isMatched(r)) {
    spHtml = `<p class="muted">${t('sp_connect_hint')}</p><a class="btn spotify small" href="#/spotify">${t('sp_connect')}</a>`;
  } else if (isMatched(r)) {
    spHtml = `<div class="result" style="cursor:default">${sp.image ? `<img src="${esc(sp.image)}" alt="">` : '<div class="noimg"></div>'}
        <div><b>${esc(sp.name)}</b><br><span class="muted">${esc(sp.artist)}${sp.year ? ' · ' + esc(sp.year) : ''}</span></div><span class="src sp">✓</span></div>
      <div class="row" style="margin-top:12px"><a class="btn spotify small" href="${esc(sp.url)}" target="_blank" rel="noopener">▶ ${t('sp_open')}</a>
        <button class="btn ghost small" id="rematch">${t('sp_change')}</button>
        <button class="btn ghost small" id="unmatch">${t('sp_unlink')}</button></div>`;
  } else if (sp && sp.state === 'review') {
    spHtml = `<p class="muted">${t('sp_which')}</p><div class="results" id="cands"></div>
      <div class="row" style="margin-top:10px"><button class="btn ghost small" id="nomatch">${t('sp_not_there')}</button></div>`;
  } else if (sp && sp.state === 'none') {
    spHtml = `<p class="muted">${t('sp_none')}</p><button class="btn ghost small" id="rematch">${t('sp_retry')}</button>`;
  } else {
    spHtml = `<button class="btn spotify small" id="rematch">${t('sp_search')}</button>`;
  }
  const facts = [
    r.year && ['k_year', r.year], r.genre && ['k_genre', r.genre],
    r.label && ['k_label', r.label + (r.catalogNo ? ' · ' + r.catalogNo : '')],
    ['k_condition', r.condition], ['k_list', r.status === 'wish' ? t('f_wish') : t('f_owned')],
    r.barcode && ['k_barcode', r.barcode], ['k_added', fmtDate(r.addedAt)],
  ].filter(Boolean);

  view().innerHTML = `
    <a class="back" href="#/">‹ ${t('back_shelf')}</a>
    <div class="detail-grid">
      <div>
        <div class="sleeve-stage" id="stage">
          ${vinylHtml(r)}
          ${coverHtml(r, { plain: true })}
          <span class="hint">${t('tap_disc')}</span>
        </div>
      </div>
      <div>
        <div class="detail-head"><h1>${esc(r.title)}</h1><div class="artist">${esc(r.artist)}</div></div>
        <dl class="facts">${facts.map(([k, v]) => `<div><dt>${t(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
        ${r.notes ? `<p style="white-space:pre-wrap">${esc(r.notes)}</p>` : ''}
        <div class="row">
          ${isMatched(r) ? `<a class="btn spotify small" href="${esc(sp.url)}" target="_blank" rel="noopener">▶ ${t('sp_open')}</a>` : ''}
          <a class="btn secondary small" href="#/edit/${r.id}">${t('edit')}</a>
          ${r.status === 'wish' ? `<button class="btn small" id="gotit">${t('got_it')}</button>` : ''}
          <button class="btn danger small" id="del">${t('delete')}</button>
        </div>
      </div>
    </div>

    <div class="section-head"><h2>${t('inserts')}</h2></div>
    <p class="muted" style="margin-top:-4px">${t('inserts_note')}</p>
    <div class="gallery" id="gallery"></div>
    <div class="row">
      <label class="field" style="flex:1;min-width:180px"><span>${t('add_as')}</span>
        <select id="ikind">${INSERT_KINDS.map((k) => `<option value="${k}" ${k === prefs.insertKind ? 'selected' : ''}>${kindLabel(k)}</option>`).join('')}</select></label>
      <button class="btn ghost small" id="findscans" style="align-self:flex-end">${t('find_online')}</button>
    </div>

    <div class="detail-grid" style="margin-top:8px">
      <div>
        <div class="section-head"><h2>${t('tracklist')}</h2></div>
        <div class="insert-paper" id="tracks">${isMatched(r) && sp.trackList ? tracklistHtml(sp.trackList) : `<p class="muted" style="margin:0">${isMatched(r) ? t('searching') : t('tracklist_empty')}</p>`}</div>
      </div>
      <div>
        ${r.liner ? `<div class="section-head"><h2>${t('liner_title')}</h2></div><div class="insert-paper"><div class="liner">${esc(r.liner)}</div></div>` : ''}
        <div class="section-head"><h2>${t('sp_title')}</h2></div>
        <div id="sp">${spHtml}</div>
      </div>
    </div>`;

  // sleeve: record slides out, tap to spin
  const stage = $('#stage');
  requestAnimationFrame(() => setTimeout(() => { stage.classList.add('out'); }, 120));
  $('.vinyl', stage).onclick = (e) => {
    const v = e.currentTarget;
    v.classList.toggle('spinning');
    if (v.classList.contains('spinning')) crackle();
  };
  $('.cover', stage).onclick = () => openViewer(r, 0);

  drawGallery(r);
  $('#ikind').onchange = (e) => { prefs.insertKind = e.target.value; savePrefs(); };
  $('#findscans').onclick = async (e) => {
    const b = e.target; b.disabled = true; b.textContent = t('finding');
    try {
      const found = await findScans(r);
      const known = new Set(r.inserts.map((x) => x.src));
      const fresh = found.filter((x) => !known.has(x.src));
      r.inserts.push(...fresh);
      await saveRecord(r);
      toast(fresh.length ? t('inserts_found', { n: fresh.length }) : t('inserts_none'));
      drawGallery(r);
    } catch (err) { toast(t('err', { m: err.message })); }
    b.disabled = false; b.textContent = t('find_online');
  };

  if (isMatched(r) && !sp.trackList && SP.connected()) {
    albumTracks(r).then((list) => { if ($('#tracks')) $('#tracks').innerHTML = tracklistHtml(list); })
      .catch(() => { if ($('#tracks')) $('#tracks').innerHTML = `<p class="muted" style="margin:0">${t('tracklist_empty')}</p>`; });
  } else if (isMatched(r) && !sp.trackList) {
    $('#tracks').innerHTML = `<p class="muted" style="margin:0">${t('tracklist_empty')}</p>`;
  }

  $('#del').onclick = async () => {
    if (!confirm(t('confirm_delete', { t: r.title }))) return;
    await DB.del(r.id); RECORDS = RECORDS.filter((x) => x.id !== r.id);
    toast(t('deleted')); location.hash = '#/';
  };
  if ($('#gotit')) $('#gotit').onclick = async () => { r.status = 'owned'; await saveRecord(r); toast(t('moved')); renderDetail(id); };
  if ($('#rematch')) $('#rematch').onclick = async (e) => {
    if (!SP.connected()) { location.hash = '#/spotify'; return; }
    e.target.disabled = true; e.target.textContent = t('searching');
    try {
      const prev = r.spotify;
      await matchRecord(r);
      if (prev && isMatched({ spotify: prev }) && r.spotify.candidates?.length) r.spotify = { state: 'review', candidates: r.spotify.candidates };
      await saveRecord(r);
    } catch (err) { toast(t('sp_error', { m: err.message })); }
    renderDetail(id);
  };
  const unlink = async () => { r.spotify = { state: 'none', candidates: [] }; await saveRecord(r); renderDetail(id); };
  if ($('#unmatch')) $('#unmatch').onclick = unlink;
  if ($('#nomatch')) $('#nomatch').onclick = unlink;
  if ($('#cands')) {
    const c = sp.candidates || [];
    $('#cands').innerHTML = c.map((a, i) => `<button class="result" data-i="${i}">${a.image ? `<img src="${esc(a.image)}" alt="">` : '<div class="noimg"></div>'}
      <div><b>${esc(a.name)}</b><br><span class="muted">${esc(a.artist)}${a.year ? ' · ' + esc(a.year) : ''}${a.total ? ' · ' + t('sp_tracks', { n: a.total }) : ''}</span></div><span class="src sp">${t('sp_pick')}</span></button>`).join('');
    $('#cands').onclick = async (e) => {
      const b = e.target.closest('.result'); if (!b) return;
      const a = c[+b.dataset.i];
      r.spotify = { state: 'manual', ...a, candidates: c, matchedAt: Date.now() };
      if (!r.cover && !r.photo) r.cover = a.image;
      await saveRecord(r); toast(t('sp_linked')); renderDetail(id);
    };
  }
}

function drawGallery(r) {
  const g = $('#gallery');
  g.innerHTML = r.inserts.map((x, i) => `<figure data-i="${i}"><img loading="lazy" src="${esc(x.src)}" alt=""><figcaption>${esc(kindLabel(x.kind))}${x.caption ? ' · ' + esc(x.caption) : ''}</figcaption></figure>`).join('')
    + `<label class="add">＋<br>${t('add_photo')}<input type="file" accept="image/*" id="ifile" hidden multiple></label>`;
  g.onclick = (e) => { const f = e.target.closest('figure'); if (f) openViewer(r, +f.dataset.i + 1); };
  $('#ifile').onchange = async (e) => {
    for (const f of e.target.files) {
      r.inserts.push({ id: uid(), kind: $('#ikind').value, src: await downscale(f, 2000, 0.85), caption: '' });
    }
    await saveRecord(r); drawGallery(r);
  };
}

// ---------- Viewer: read covers and inserts with pinch-zoom ----------
function openViewer(r, start) {
  const pages = [];
  if (r.photo || r.cover) pages.push({ src: (r.photo || r.cover).replace(/front-250$/, 'front-1200'), kind: 'front' });
  (r.inserts || []).forEach((x) => pages.push(x));
  if (!pages.length) return;
  let idx = Math.max(0, Math.min(start - (r.photo || r.cover ? 0 : 1), pages.length - 1));
  const v = $('#viewer');
  v.hidden = false;
  document.body.style.overflow = 'hidden';
  let s = 1, x = 0, y = 0;
  const ptrs = new Map();
  let g0 = null, lastTap = 0, swipeStart = null;

  const draw = () => {
    const p = pages[idx];
    v.innerHTML = `<div class="vtop"><span>${esc(kindLabel(p.kind))}${p.caption ? ' · ' + esc(p.caption) : ''} — ${idx + 1} ${t('of')} ${pages.length}</span>
        <button class="vbtn" id="vclose">${t('close')}</button></div>
      <div class="vstage" id="vstage"><img src="${esc(p.src)}" alt="" draggable="false"></div>
      <div class="vnav"><button class="vbtn" id="vprev" ${idx ? '' : 'disabled'}>‹</button>
        ${p.id ? `<button class="vbtn" id="vdel">${t('remove')}</button>` : ''}
        <button class="vbtn" id="vnext" ${idx < pages.length - 1 ? '' : 'disabled'}>›</button></div>`;
    s = 1; x = 0; y = 0; apply();
    $('#vclose').onclick = close;
    $('#vprev').onclick = () => go(-1);
    $('#vnext').onclick = () => go(1);
    if ($('#vdel')) $('#vdel').onclick = async () => {
      r.inserts = r.inserts.filter((it) => it.id !== p.id);
      await saveRecord(r); close(); renderDetail(r.id);
    };
    const st = $('#vstage');
    st.onpointerdown = (e) => {
      st.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; g0 = { d: Math.hypot(a.x - b.x, a.y - b.y), s, x, y }; }
      else { g0 = { px: e.clientX, py: e.clientY, x, y }; swipeStart = { x: e.clientX, t: Date.now() }; }
    };
    st.onpointermove = (e) => {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 2 && g0 && g0.d) {
        const [a, b] = [...ptrs.values()];
        s = Math.max(1, Math.min(5, g0.s * Math.hypot(a.x - b.x, a.y - b.y) / g0.d)); apply();
      } else if (ptrs.size === 1 && g0 && s > 1) {
        x = g0.x + (e.clientX - g0.px); y = g0.y + (e.clientY - g0.py); apply();
      }
    };
    st.onpointerup = st.onpointercancel = (e) => {
      ptrs.delete(e.pointerId);
      if (ptrs.size === 0) {
        const now = Date.now();
        if (swipeStart && s === 1) {
          const dx = e.clientX - swipeStart.x;
          if (Math.abs(dx) > 60 && now - swipeStart.t < 600) { go(dx < 0 ? 1 : -1); return; }
        }
        if (now - lastTap < 300) { s = s > 1 ? 1 : 2.5; x = 0; y = 0; apply(); lastTap = 0; } else lastTap = now;
        if (s === 1) { x = 0; y = 0; apply(); }
        swipeStart = null;
      }
    };
  };
  const apply = () => { const img = $('#vstage img'); if (img) img.style.transform = `translate(${x}px, ${y}px) scale(${s})`; };
  const go = (d) => { const n = idx + d; if (n >= 0 && n < pages.length) { idx = n; draw(); } };
  const onKey = (e) => { if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1); };
  function close() { v.hidden = true; v.innerHTML = ''; document.body.style.overflow = ''; document.removeEventListener('keydown', onKey); }
  document.addEventListener('keydown', onKey);
  draw();
}

// ---------- Spotify screen ----------
function renderSpotify() {
  const me = JSON.parse(localStorage.getItem('sulco.spme') || 'null');
  const pool = RECORDS.filter((r) => prefs.includeWish || r.status !== 'wish');
  const matched = pool.filter(isMatched);
  const pending = RECORDS.filter((r) => !r.spotify);
  const review = RECORDS.filter((r) => r.spotify?.state === 'review');

  if (!SP.connected()) {
    view().innerHTML = `
      <h1>${t('connect_title')}</h1>
      <p>${t('connect_intro')}</p>
      <div class="card">
        <ol class="steps">
          <li>${t('step1')}</li>
          <li>${t('step2')}</li>
          <li>${t('step3')}<br><code>${esc(SP.redirectUri())}</code>
            <button class="btn ghost small" id="copy" style="margin-top:8px">${t('copy')}</button></li>
          <li>${t('step4')}</li>
          <li>${t('step5')}</li>
        </ol>
        <label class="field"><span>${t('client_id')}</span><input type="text" id="cid" value="${esc(prefs.clientId)}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <button class="btn spotify block" id="login" style="margin-top:14px">${t('login_sp')}</button>
      </div>
      ${location.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname) ? `<p><small>⚠️ ${t('https_warn')}</small></p>` : ''}`;
    $('#copy').onclick = () => navigator.clipboard.writeText(SP.redirectUri()).then(() => toast(t('copied')));
    $('#login').onclick = () => { prefs.clientId = $('#cid').value.trim(); savePrefs(); SP.login(); };
    return;
  }

  view().innerHTML = `
    <h1>${t('sp_title')}</h1>
    <div class="card row" style="justify-content:space-between">
      <div>${me ? t('connected_as', { n: esc(me.name) }) : t('connected_plain')}</div>
      <button class="btn ghost small" id="logout">${t('disconnect')}</button>
    </div>

    <h2>${t('match_title')}</h2>
    <p class="muted">${t('match_stats', { a: RECORDS.filter(isMatched).length, b: pending.length, c: review.length })}</p>
    <label class="switch"><span>${t('auto_match')}</span><input type="checkbox" id="auto" ${prefs.autoMatch ? 'checked' : ''}></label>
    ${pending.length ? `<div class="row" style="margin-top:12px"><button class="btn spotify" id="matchall">${t('match_btn', { n: pending.length })}</button></div>` : ''}
    <div id="mprog"></div>
    ${review.length ? `<div class="results">${review.map((r) => `<a class="result" href="#/lp/${r.id}">${coverHtml(r, { plain: true })}
      <div><b>${esc(r.title)}</b><br><span class="muted">${esc(r.artist)}</span></div><span class="src">${t('review')}</span></a>`).join('')}</div>` : ''}

    <h2>${t('pl_title')}</h2>
    <p class="muted">${t('pl_intro', { n: matched.length })}</p>
    <div class="card">
      <label class="field"><span>${t('pl_what')}</span>
        <select id="pmode"><option value="full">${t('pl_full')}</option><option value="n">${t('pl_some')}</option></select></label>
      <label class="field" id="nwrap" style="margin-top:12px;${prefs.playlistMode === 'n' ? '' : 'display:none'}"><span>${t('pl_n')}</span>
        <input type="number" id="pn" min="1" max="10" value="${prefs.tracksPerAlbum}"></label>
      <label class="switch"><span>${t('pl_genre')}</span><input type="checkbox" id="bygenre" ${prefs.byGenre ? 'checked' : ''}></label>
      <label class="switch"><span>${t('pl_decade')}</span><input type="checkbox" id="bydecade" ${prefs.byDecade ? 'checked' : ''}></label>
      <label class="switch"><span>${t('pl_wish')}</span><input type="checkbox" id="incwish" ${prefs.includeWish ? 'checked' : ''}></label>
      <button class="btn spotify block" id="sync" style="margin-top:14px" ${matched.length ? '' : 'disabled'}>${t('pl_btn')}</button>
      <div id="pprog"></div>
    </div>

    <h2>${t('lib_title')}</h2>
    <p class="muted">${t('lib_intro')}</p>
    <button class="btn secondary" id="savelib" ${matched.length ? '' : 'disabled'}>${t('lib_btn', { n: matched.length })}</button>`;

  $('#pmode').value = prefs.playlistMode;
  $('#logout').onclick = () => { SP.logout(); renderSpotify(); };
  $('#auto').onchange = (e) => { prefs.autoMatch = e.target.checked; savePrefs(); };
  $('#pmode').onchange = (e) => { prefs.playlistMode = e.target.value; savePrefs(); $('#nwrap').style.display = e.target.value === 'n' ? '' : 'none'; };
  $('#pn').onchange = (e) => { prefs.tracksPerAlbum = Math.max(1, Math.min(10, +e.target.value || 3)); savePrefs(); };
  $('#bygenre').onchange = (e) => { prefs.byGenre = e.target.checked; savePrefs(); };
  $('#bydecade').onchange = (e) => { prefs.byDecade = e.target.checked; savePrefs(); };
  $('#incwish').onchange = (e) => { prefs.includeWish = e.target.checked; savePrefs(); renderSpotify(); };

  if ($('#matchall')) $('#matchall').onclick = async (e) => {
    e.target.disabled = true;
    const box = $('#mprog');
    let done = 0; const counts = { matched: 0, review: 0, none: 0 };
    for (const r of pending) {
      box.innerHTML = `<div class="progress"><div style="width:${(done / pending.length) * 100}%"></div></div><small>${esc(r.artist)} — ${esc(r.title)}</small>`;
      try { counts[await matchRecord(r)]++; } catch (err) {
        if (err.message === 'not_connected') { toast(t('session_expired')); return renderSpotify(); }
      }
      done++;
    }
    toast(t('match_done', { a: counts.matched, b: counts.review, c: counts.none }), 4000);
    renderSpotify();
  };

  $('#sync').onclick = async (e) => {
    e.target.disabled = true;
    try { await syncPlaylists($('#pprog')); } catch (err) { toast(t('err', { m: err.message }), 5000); }
    e.target.disabled = false;
  };

  $('#savelib').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const uris = matched.map((r) => r.spotify.uri || 'spotify:album:' + r.spotify.id);
      for (let i = 0; i < uris.length; i += 40) {
        await SP.api('/me/library?' + new URLSearchParams({ uris: uris.slice(i, i + 40).join(',') }), { method: 'PUT' });
      }
      toast(t('lib_done'));
    } catch (err) { toast(t('err', { m: err.message }), 5000); }
    e.target.disabled = false;
  };
}

async function syncPlaylists(box) {
  const pool = RECORDS.filter((r) => isMatched(r) && (prefs.includeWish || r.status !== 'wish'))
    .sort((a, b) => norm(a.artist).localeCompare(norm(b.artist)) || (a.year || 0) - (b.year || 0));
  const pre = BRAND.playlistPrefix + ' · ';
  const groups = [{ key: 'all', name: pre + t('pl_all'), recs: pool }];
  if (prefs.byGenre) {
    const m = new Map(); pool.forEach((r) => { if (r.genre) { if (!m.has(r.genre)) m.set(r.genre, []); m.get(r.genre).push(r); } });
    for (const [g, recs] of m) groups.push({ key: 'g:' + norm(g), name: pre + g, recs });
  }
  if (prefs.byDecade) {
    const m = new Map(); pool.forEach((r) => { const d = decadeOf(r.year); if (d) { if (!m.has(d)) m.set(d, []); m.get(d).push(r); } });
    for (const [d, recs] of [...m].sort((a, b) => a[0] - b[0])) groups.push({ key: 'd:' + d, name: pre + decadeLabel(d), recs });
  }

  const set = (pct, msg) => { box.innerHTML = `<div class="progress"><div style="width:${pct}%"></div></div><small>${esc(msg)}</small>`; };
  for (let i = 0; i < pool.length; i++) {
    set((i / pool.length) * 60, t('pl_reading', { t: pool[i].title }));
    await albumTracks(pool[i]);
  }
  const tracksFor = (r) => (prefs.playlistMode === 'full' ? r.spotify.tracks : r.spotify.tracks.slice(0, prefs.tracksPerAlbum));

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    set(60 + (gi / groups.length) * 40, t('pl_updating', { t: g.name }));
    const uris = [...new Set(g.recs.flatMap(tracksFor))].slice(0, 10000);
    const desc = t('pl_desc', { n: g.recs.length, d: fmtDate(Date.now()) });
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
  set(100, t('pl_ready', { n: groups.length }));
  toast(t('pl_toast'), 3500);
}

// ---------- Collection: stats, settings, install, backup ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function renderMore() {
  const o = owned();
  const count = (fn) => { const m = new Map(); o.forEach((r) => { const k = fn(r); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m].sort((a, b) => b[1] - a[1]); };
  const bars = (rows) => { const max = Math.max(1, ...rows.map((x) => x[1])); return rows.slice(0, 8).map(([k, v]) => `<div class="bar"><span>${esc(k)}</span><div class="b" style="width:${(v / max) * 100}%"></div><span class="mono">${v}</span></div>`).join('') || `<p class="muted">${t('no_data')}</p>`; };
  const decades = count((r) => decadeOf(r.year)).sort((a, b) => a[0] - b[0]).map(([d, v]) => [decadeLabel(d), v]);
  view().innerHTML = `
    <h1>${t('more_title')}</h1>
    <div class="stats"><span><b>${o.length}</b> ${t('st_records')}</span><span><b>${new Set(o.map((r) => norm(r.artist))).size}</b> ${t('artists')}</span></div>
    <h2>${t('genres')}</h2><div class="bars">${bars(count((r) => r.genre))}</div>
    <h2>${t('decades')}</h2><div class="bars">${bars(decades)}</div>
    <h2>${t('top_artists')}</h2><div class="bars">${bars(count((r) => r.artist))}</div>

    <h2>${t('install')}</h2>
    <div class="card">${isStandalone() ? `<p style="margin:0">${t('installed')}</p>` : `
      <p style="margin-top:0">${t('install_ios')}</p><p>${t('install_android')}</p>
      ${!isIOS() ? `<button class="btn" id="install" ${installEvt ? '' : 'disabled'}>${t('install_btn')}</button>` : ''}`}
    </div>

    <h2>${t('settings')}</h2>
    <label class="field"><span>${t('language')}</span><select id="lang">
      <option value="auto">${t('lang_auto')}</option>
      ${Object.entries(window.LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
    <label class="switch"><span>${t('sound')}</span><input type="checkbox" id="sound" ${prefs.sound ? 'checked' : ''}></label>

    <h2>${t('backup')}</h2>
    <p class="muted">${t('backup_note')}</p>
    <div class="row">
      <button class="btn secondary" id="exp">${t('export')}</button>
      <label class="btn secondary">${t('import')}<input type="file" accept="application/json,.json" id="imp" hidden></label>
      <button class="btn ghost" id="csv">${t('export_csv')}</button>
    </div>
    <p style="margin-top:28px"><small>${esc(BRAND.name)} · ${t('about')}</small></p>`;
  $('#lang').value = prefs.lang;
  $('#lang').onchange = (e) => { prefs.lang = e.target.value; savePrefs(); applyChrome(); renderMore(); };
  $('#sound').onchange = (e) => { prefs.sound = e.target.checked; savePrefs(); if (prefs.sound) crackle(); };
  if ($('#install')) $('#install').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; renderMore(); };
  $('#exp').onclick = () => download(`${BRAND.name.toLowerCase()}-backup-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ app: 'sulco', version: 2, exportedAt: new Date().toISOString(), records: RECORDS }, null, 1), 'application/json');
  $('#csv').onclick = () => {
    const cols = ['artist', 'title', 'year', 'genre', 'label', 'catalogNo', 'barcode', 'condition', 'status', 'notes'];
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const lines = [cols.concat('spotify').join(','), ...RECORDS.map((r) => cols.map((c) => q(r[c])).concat(q(isMatched(r) ? r.spotify.url : '')).join(','))];
    download(`${BRAND.name.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`, '\ufeff' + lines.join('\n'), 'text/csv');
  };
  $('#imp').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const recs = Array.isArray(j) ? j : j.records;
      if (!Array.isArray(recs)) throw new Error('format');
      let n = 0;
      for (const r of recs) { if (r && r.id && r.title) { await saveRecord(r); n++; } }
      toast(t('imported', { n }));
      renderMore();
    } catch (err) { toast(t('bad_backup')); }
  };
}

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- start ----------
(async function start() {
  applyChrome();
  await DB.open();
  RECORDS = await DB.all();
  try { await SP.handleRedirect(); } catch (e) { toast(t('login_bad')); }
  window.addEventListener('hashchange', () => { draft = null; route(); });
  route();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
