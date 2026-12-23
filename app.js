/* Vinyl shelf app with Spotify integration.
   Runs fully in the browser: records live in IndexedDB on the device and Spotify
   login uses Authorization Code + PKCE (no server, no client secret). */
'use strict';

const BRAND = window.BRAND || { name: 'Longplayers', playlistPrefix: 'Longplayers' };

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
// Rough share of a near-mint copy's price that each grade fetches (Goldmine-style scale).
const GRADE_FACTOR = { M: 1, NM: 0.9, 'VG+': 0.6, VG: 0.35, 'G+': 0.2, G: 0.12, 'F/P': 0.05 };
function suggestedValue(r) {
  if (!(+r.marketNM > 0)) return 0;
  const m = GRADE_FACTOR[r.condition] ?? 0.6, sl = GRADE_FACTOR[r.sleeveGrade || r.condition] ?? 0.6;
  return Math.round(+r.marketNM * (m * 0.75 + sl * 0.25) * 100) / 100;
}
const recValue = (r) => (+r.value > 0 ? +r.value : suggestedValue(r));
function surnameKey(artist) {
  const a = String(artist || '').trim();
  const words = a.split(/\s+/);
  if (words.length < 2 || /^(the|os|as|los|las|les|die|la|le)\s/i.test(a)
    || /&|\band\b|\b(e|y|und)\b|band|orchestra|orquestra|quartet|quarteto|trio|quintet|brothers|group|ensemble|sisters|various|v[aá]rios|experience|family|crew|club/i.test(a)) return norm(a);
  return norm(words[words.length - 1] + ' ' + words.slice(0, -1).join(' '));
}

// ---------- prefs ----------
const PREF_KEY = 'sulco.prefs';
const prefs = Object.assign({
  shelfView: 'grid', sort: 'artist', filter: 'owned', genre: '',
  clientId: '', lang: 'en', sound: true,
  playlistMode: 'full', tracksPerAlbum: 3,
  byGenre: true, byDecade: false, includeWish: false,
  playlists: {}, playlistMeta: {}, autoMatch: true, autoMirror: true, insertKind: 'back',
  currency: '', lastSync: 0,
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
  document.title = BRAND.name + ' · ' + t('tagline');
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
  clientId() { return prefs.clientId || BRAND.spotifyClientId || ''; },
  scopes: 'playlist-modify-private playlist-modify-public user-library-modify user-modify-playback-state user-read-playback-state',
  can(scope) { const tk = this.tok; return !!(tk && (tk.scope || '').split(' ').includes(scope)); },
  redirectUri() { return location.origin + location.pathname; },
  get tok() { return JSON.parse(localStorage.getItem('sulco.sp') || 'null'); },
  set tok(v) { v ? localStorage.setItem('sulco.sp', JSON.stringify(v)) : localStorage.removeItem('sulco.sp'); },
  connected() { return !!(this.tok && this.tok.refresh_token); },

  async login() {
    if (!this.clientId()) { toast(t('paste_id')); return; }
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
    localStorage.setItem('sulco.pkce', JSON.stringify({ verifier, state }));
    const p = new URLSearchParams({
      response_type: 'code', client_id: this.clientId(), scope: this.scopes,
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
      client_id: this.clientId(), code_verifier: saved.verifier,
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
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tk.refresh_token, client_id: this.clientId() });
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
async function mb(path, tries = 0) {
  const wait = 1100 - (Date.now() - mbLast);
  if (wait > 0) await sleep(wait);
  mbLast = Date.now();
  const r = await fetch('https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json');
  if (r.status === 503 && tries < 3) { mbLast = Date.now() + 1500 * (tries + 1); return mb(path, tries + 1); } // busy: back off and retry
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
      genre: styleFromTags((g.tags || []).sort((a, b) => b.count - a.count).map((x) => x.name)),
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
    const q = `releasegroup:"${cleanTitle(rec.title).replace(/"/g, '')}" AND artist:"${rec.artist.replace(/"/g, '')}"`;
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

// ---------- Styles: map MusicBrainz genres/tags to a few broad shelves ----------
const STYLE_RULES = [
  ['Bossa Nova', /bossa/],
  ['MPB', /\bmpb\b|musica popular brasileira|tropicalia|clube da esquina/],
  ['Samba', /samba|pagode|choro/],
  ['Jazz', /jazz|bebop|swing|big band/],
  ['Classical', /classical|baroque|orchestral|symphon|opera|chamber|romantic era|concerto/],
  ['Soul & Funk', /soul|funk|\br and b\b|rhythm and blues|motown|gospel|disco/],
  ['Hip-Hop', /hip.?hop|\brap\b|trap/],
  ['Electronic', /electronic|house|techno|ambient|synth|trip.?hop|idm|downtempo|drum and bass/],
  ['Reggae', /reggae|\bdub\b|\bska\b|dancehall/],
  ['Blues', /blues/],
  ['Latin', /latin|salsa|bolero|tango|cumbia|bossa|son cubano|mambo/],
  ['Soundtrack', /soundtrack|score|musical/],
  ['Metal', /metal/],
  ['Punk', /punk|hardcore/],
  ['Folk', /folk|singer.?songwriter|acoustic/],
  ['Country', /country|bluegrass|americana/],
  ['Rock', /rock|psychedelic|progressive|grunge|shoegaze|new wave|post.punk/],
  ['Pop', /\bpop\b|yacht|soft rock|easy listening/],
  ['World', /world|afro|african|highlife|fado|flamenco/],
];
function styleFromTags(names) {
  const list = (names || []).map((n) => norm(n) || String(n).toLowerCase());
  for (const n of list) for (const [style, re] of STYLE_RULES) if (re.test(n)) return style;
  return '';
}

// ---------- Enrichment: vinyl cover, style, Discogs link (no login needed) ----------
const ENRICH_V = 3;
// "Nevermind (Remastered)", "Abbey Road - 2019 Mix", "Blue (Deluxe Edition)" → the album's own name.
const EDITION = /\s*(?:[-–—:]\s*|[(\[]\s*)(?:\d{4}\s+|\d+(?:st|nd|rd|th)\s+)?(?:remaster(?:ed)?|deluxe|expanded|anniversary|super deluxe|bonus|special|collector'?s|legacy|mono|stereo|\d{4}\s+mix|edition|version|reissue)\b[^)\]]*[)\]]?\s*$/i;
const cleanTitle = (ti) => { let x = String(ti || ''), y; while ((y = x.replace(EDITION, '')) !== x && y) x = y; return x.trim() || String(ti || ''); };
async function enrichRecord(rec, force = false) {
  if (rec.enrichedAt && (rec.enrichV || 1) >= ENRICH_V && !force) return false;
  if ((rec.enrichV || 1) < 3) {
    // v3: edition tags like "(Remastered)" hid many records from MusicBrainz; look again.
    if (cleanTitle(rec.title) !== rec.title) { rec.title = cleanTitle(rec.title); if (!rec.mbRelease) rec.mbid = ''; }
    if (!rec.labelArt && !rec.labelPhoto) rec.labelAt = 0;
  }
  let rg = rec.mbid;
  if (!rg) {
    const q = `releasegroup:"${cleanTitle(rec.title).replace(/"/g, '')}" AND artist:"${rec.artist.replace(/"/g, '')}"`;
    const j = await mb('release-group?' + new URLSearchParams({ query: q, limit: '3' }));
    const hit = (j['release-groups'] || []).find((g) => (g.score || 0) >= 80);
    rg = hit && hit.id;
  }
  rec.enrichedAt = Date.now();
  rec.enrichV = ENRICH_V;
  let changedStyle = false;
  if (rg) {
    rec.mbid = rg;
    const g = await mb(`release-group/${rg}?inc=genres+tags+url-rels`);
    const names = [...(g.genres || []), ...(g.tags || [])].sort((a, b) => (b.count || 0) - (a.count || 0)).map((x) => x.name);
    const style = styleFromTags(names);
    if (style && !rec.genre) { rec.genre = style; changedStyle = true; }
    const dm = (g.relations || []).map((r) => r.url?.resource || '').find((u) => /discogs\.com\/master\/\d+/.test(u));
    if (dm) rec.discogsMaster = dm.match(/master\/(\d+)/)[1];
    if (!rec.year && g['first-release-date']) rec.year = parseInt(g['first-release-date'], 10) || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(g['first-release-date'] || '')) rec.releaseDate = g['first-release-date'];
    // Vinyl pressings that have artwork, oldest first (the original LP sleeve).
    const rel = await mb('release?' + new URLSearchParams({ 'release-group': rg, inc: 'media', limit: '100' }));
    const vinyl = (rel.releases || [])
      .filter((r) => r['cover-art-archive']?.front && (r.media || []).some((m) => /vinyl/i.test(m.format || '')))
      .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'))
      .map((r) => ({ id: r.id, date: r.date || '', country: r.country || '' }));
    rec.vinylCovers = vinyl.slice(0, 30);
    if (vinyl.length && !rec.photo && !['user', 'photo'].includes(rec.coverSource)) {
      const pick = (rec.mbRelease && vinyl.find((v) => v.id === rec.mbRelease)) || vinyl[0];
      rec.cover = `https://coverartarchive.org/release/${pick.id}/front-500`;
      rec.coverSource = 'vinyl';
      if (!rec.mbRelease) rec.mbRelease = pick.id;
    }
  }
  await saveRecord(rec);
  if (changedStyle) scheduleMirror();
  return true;
}

// Musicians and other credits from MusicBrainz (release + recording relationships).
async function fetchCredits(rec) {
  if (!rec.mbRelease || rec.creditsAt) return false;
  const j = await mb(`release/${rec.mbRelease}?` + new URLSearchParams({ inc: 'artist-rels recordings recording-level-rels artist-credits' }));
  const people = new Map();
  const add = (rel) => {
    if (rel['target-type'] !== 'artist' || !rel.artist) return;
    let role = rel.type;
    if (role === 'instrument') role = (rel.attributes || []).filter((a) => !/additional|guest|solo/.test(a)).join(', ') || 'instrument';
    else if (role === 'vocal') role = (rel.attributes || []).join(', ') || 'vocals';
    if (/^(mix|recording|mastering|misc|editor|balance|tracking)/.test(role)) return;
    const k = rel.artist.id;
    if (!people.has(k)) people.set(k, { id: k, name: rel.artist.name, roles: new Set() });
    people.get(k).roles.add(role);
  };
  (j.relations || []).forEach(add);
  (j.media || []).forEach((m) => (m.tracks || []).forEach((tr) => (tr.recording?.relations || []).forEach(add)));
  rec.credits = [...people.values()].map((p) => ({ id: p.id, name: p.name, roles: [...p.roles].slice(0, 4) }));
  rec.creditsAt = Date.now();
  await saveRecord(rec);
  return true;
}

// The record's centre label: a photo of the original pressing's label (Cover Art Archive "Medium").
// Some archive photos show the whole record, not just the label. Look at the ring where the
// grooves would be: dark ring + lighter centre means a full disc, so zoom into the middle.
function labelZoomFor(src) {
  return new Promise((res) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const N = 64, c = document.createElement('canvas'); c.width = c.height = N;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0, N, N);
        const d = g.getImageData(0, 0, N, N).data;
        let ring = 0, rn = 0, mid = 0, mn = 0;
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
          const r = Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2);
          const i = (y * N + x) * 4, l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (r > 0.62 && r < 0.88) { ring += l; rn++; } else if (r < 0.3) { mid += l; mn++; }
        }
        ring /= rn; mid /= mn;
        res(ring < 60 && mid > ring + 35 ? 2.9 : 1);
      } catch (e) { res(1); } // image not readable here: leave it as it is
    };
    img.onerror = () => res(1);
    img.src = src;
  });
}

async function findLabelArt(rec) {
  if ((rec.labelArt || rec.labelPhoto) && rec.labelZoom === undefined) {
    rec.labelZoom = await labelZoomFor(rec.labelPhoto || rec.labelArt);
    await saveRecord(rec);
    return rec.labelZoom !== 1;
  }
  if (rec.labelAt || rec.labelPhoto) return false;
  const ids = [...new Set([rec.mbRelease, ...(rec.vinylCovers || []).map((v) => v.id)].filter(Boolean))].slice(0, 6);
  if (!ids.length) return false;
  let found = '';
  for (const id of ids) {
    try {
      const r = await fetch('https://coverartarchive.org/release/' + id);
      if (!r.ok) continue;
      const imgs = ((await r.json()).images || []).filter((im) => (im.types || []).includes('Medium'));
      const best = imgs.find((im) => /\b(a|1)\b|side a|label/i.test(im.comment || '')) || imgs[0];
      if (best) { found = (best.thumbnails?.['500'] || best.thumbnails?.large || best.image || '').replace(/^http:/, 'https:'); break; }
    } catch (e) { /* offline */ }
  }
  rec.labelArt = found || '';
  rec.labelAt = Date.now();
  if (found) rec.labelZoom = await labelZoomFor(found);
  await saveRecord(rec);
  return !!found;
}

let enrichBusy = false, enrichAgain = false;
async function enrichPending() {
  if (enrichBusy) { enrichAgain = true; return; }
  enrichBusy = true;
  const tried = new Set();
  try {
    let todo;
    do {
      enrichAgain = false;
      todo = RECORDS.filter((x) => !tried.has(x.id) && (!x.enrichedAt || (x.enrichV || 1) < ENRICH_V || (x.mbRelease && !x.creditsAt) || (x.mbRelease && !x.labelAt && !x.labelPhoto) || ((x.labelArt || x.labelPhoto) && x.labelZoom === undefined)));
    for (const r of todo) {
      tried.add(r.id);
      // Each step on its own: a busy MusicBrainz must not hold back the label photo, and so on.
      const needsEnrich = !r.enrichedAt || (r.enrichV || 1) < ENRICH_V;
      const did = needsEnrich ? await enrichRecord(r).catch(() => false) : false;
      const gotCredits = await fetchCredits(r).catch(() => false);
      const gotLabel = await findLabelArt(r).catch(() => false);
      if ((did || gotCredits || gotLabel) && location.hash === '#/lp/' + r.id) renderDetail(r.id);
    }
    } while (todo.length && enrichAgain);
  } finally { enrichBusy = false; }
}

// ---------- Money ----------
function currency() {
  if (prefs.currency) return prefs.currency;
  const l = (navigator.language || 'en-US');
  return /-BR$/i.test(l) || l === 'pt' ? 'BRL' : /^en-GB/i.test(l) ? 'GBP' : /^(de|fr|es|it|nl|pt-PT)/i.test(l) ? 'EUR' : /^ja/i.test(l) ? 'JPY' : 'USD';
}
const CURRENCIES = ['USD', 'EUR', 'GBP', 'BRL', 'JPY', 'CAD', 'AUD', 'MXN', 'ARS'];
function money(n) {
  try { return new Intl.NumberFormat(navigator.language || locale(), { style: 'currency', currency: currency(), maximumFractionDigits: n >= 1000 ? 0 : 2 }).format(n || 0); }
  catch (e) { return currency() + ' ' + (n || 0); }
}
function discogsUrl(r) {
  if (r.discogsMaster) return `https://www.discogs.com/sell/list?master_id=${r.discogsMaster}&format=Vinyl`;
  return 'https://www.discogs.com/search/?' + new URLSearchParams({ q: `${r.artist} ${r.title}`, type: 'all', format_exact: 'Vinyl' });
}

// ---------- Mirror: keep Spotify playlists in step with the shelf ----------
let mirrorTimer = 0, mirrorBusy = false;
function scheduleMirror(delay = 4000) {
  prefs.mirrorDirty = true; savePrefs();
  clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(runMirror, delay);
}
async function runMirror(opts = {}) {
  if (mirrorBusy || !SP.connected() || (!prefs.autoMirror && !opts.force) || (!prefs.mirrorDirty && !opts.force)) return;
  mirrorBusy = true;
  const box = opts.box || null;
  try {
    const pending = RECORDS.filter((r) => !r.spotify);
    for (let i = 0; i < pending.length; i++) {
      if (box) box.innerHTML = `<div class="progress"><div style="width:${(i / pending.length) * 40}%"></div></div><small>${esc(t('pl_finding', { t: pending[i].title }))}</small>`;
      try { await matchRecord(pending[i]); } catch (e) { if (e.message === 'not_connected') throw e; }
    }
    await syncPlaylists(box);
    prefs.mirrorDirty = false; prefs.lastSync = Date.now(); savePrefs();
    if (!box && !opts.silent) toast(t('mirror_done'));
  } catch (e) {
    if (box) box.innerHTML = `<small>${esc(t('err', { m: e.message }))}</small>`;
  } finally {
    mirrorBusy = false;
    if (location.hash === '#/spotify' && !box) renderSpotify();
  }
}

// ---------- router ----------
const routes = [
  [/^#?\/?$/, renderShelf, 'shelf'],
  [/^#\/add$/, renderAdd, 'add'],
  [/^#\/lp\/([\w-]+)$/, renderDetail, 'shelf'],
  [/^#\/edit\/([\w-]+)$/, renderEdit, 'shelf'],
  [/^#\/spotify$/, renderSpotify, 'spotify'],
  [/^#\/more$/, renderMore, 'more'],
  [/^#\/play\/([\w-]+)$/, renderPlayer, 'shelf'],
  [/^#\/dives$/, renderDives, 'more'],
  [/^#\/dive\/([\w-]+)$/, renderDive, 'more'],
  [/^#\/people$/, renderPeople, 'more'],
  [/^#\/person\/([\w-]+)$/, renderPerson, 'more'],
  [/^#\/print$/, renderPrint, 'more'],
];
function route() {
  const h = location.hash || '#/';
  for (const [re, fn, tab] of routes) {
    const m = h.match(re);
    if (m) {
      document.body.classList.remove('room', 'print-mode');
      stopPlayerPoll();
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
// Paper and ink pairs seen on real pressings (no label's logo copied: just colours and print layout).
const LABEL_TONES = [
  ['#e9e1cf', '#2a2522', '#9b2a22'], ['#b3271f', '#f4ead6', '#f4ead6'], ['#1d2c4d', '#e8dcc0', '#d6a03a'],
  ['#151312', '#d8d2c6', '#c9a44a'], ['#d9772b', '#241a14', '#241a14'], ['#2f5d3a', '#efe6d6', '#efe6d6'], ['#d8c9a3', '#3b2a1e', '#1f5f5b'],
];
function drawnLabelSvg(r) {
  const h = hash(r.id || r.title || '');
  const [paper, ink, accent] = LABEL_TONES[h % LABEL_TONES.length];
  const id = 'lb' + (h % 100000);
  const brand = esc((r.label || BRAND.name).toUpperCase());
  const cut = (x, n) => (x.length > n ? x.slice(0, n - 1) + '…' : x);
  const cat = esc(r.catalogNo || ('LP-' + String(1000 + (h % 9000))));
  return `<svg class="lsvg" viewBox="0 0 200 200" aria-hidden="true"><defs>
    <radialGradient id="${id}g" cx="42%" cy="38%" r="75%"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".22"/></radialGradient>
    <filter id="${id}n"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="${h % 50}"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .22 0"/><feComposite in2="SourceGraphic" operator="in"/></filter>
    <path id="${id}t" d="M 36 100 A 64 64 0 0 1 164 100"/><path id="${id}b" d="M 30 100 A 70 70 0 0 0 170 100"/></defs>
    <circle cx="100" cy="100" r="100" fill="${paper}"/>
    <circle cx="100" cy="100" r="92" fill="none" stroke="${accent}" stroke-width="1.4" opacity=".85"/>
    <circle cx="100" cy="100" r="88.5" fill="none" stroke="${accent}" stroke-width=".5" opacity=".7"/>
    <text font-family="DM Mono, monospace" font-size="11" font-weight="500" letter-spacing="3.2" fill="${accent}" text-anchor="middle"><textPath href="#${id}t" startOffset="50%">${cut(brand, 18)}</textPath></text>
    <text x="38" y="104" font-family="Fraunces, Georgia, serif" font-size="13" font-weight="600" fill="${ink}">A</text>
    <text x="162" y="98" font-family="DM Mono, monospace" font-size="6.5" fill="${ink}" text-anchor="end">33⅓</text>
    <text x="162" y="106" font-family="DM Mono, monospace" font-size="5" fill="${ink}" text-anchor="end" opacity=".75">RPM</text>
    <text x="100" y="126" font-family="Fraunces, Georgia, serif" font-size="12.5" font-weight="600" font-style="italic" fill="${ink}" text-anchor="middle">${esc(cut(r.title || '', 22))}</text>
    <text x="100" y="140" font-family="Fraunces, Georgia, serif" font-size="9.5" font-weight="300" font-style="italic" fill="${ink}" text-anchor="middle" opacity=".9">${esc(cut(r.artist || '', 28))}</text>
    <text font-family="DM Mono, monospace" font-size="5.2" letter-spacing="1.6" fill="${ink}" text-anchor="middle" opacity=".7"><textPath href="#${id}b" startOffset="50%">STEREO · ${cat}${r.year ? ' · ℗ ' + esc(r.year) : ''}</textPath></text>
    <circle cx="100" cy="100" r="100" filter="url(#${id}n)" fill="${paper}"/>
    <circle cx="100" cy="100" r="100" fill="url(#${id}g)"/>
  </svg>`;
}
function vinylHtml(r, cls = '') {
  const art = r.labelPhoto || r.labelArt;
  if (art) return `<div class="vinyl ${cls}"><div class="label photo" style="background-image:url('${esc(art).replace(/'/g, '%27')}');background-size:${(r.labelZoom || 1) * 100}%"></div></div>`;
  // No photo of the original label: a printed paper label in the app's own design.
  return `<div class="vinyl ${cls}"><div class="label drawn">${drawnLabelSvg(r)}</div></div>`;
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
  if (prefs.genre) list = list.filter((r) => (prefs.genre.startsWith('📁 ') ? (r.folders || []).includes(prefs.genre.slice(2)) : (r.genre || t('no_genre')) === prefs.genre));
  if (nq) list = list.filter((r) => norm([r.artist, r.title, r.genre, r.label, r.year, r.catalogNo].join(' ')).includes(nq));
  const cmp = {
    artist: (a, b) => norm(a.artist).localeCompare(norm(b.artist)) || (a.year || 0) - (b.year || 0),
    title: (a, b) => norm(a.title).localeCompare(norm(b.title)),
    year: (a, b) => (a.year || 9999) - (b.year || 9999),
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    surname: (a, b) => surnameKey(a.artist).localeCompare(surnameKey(b.artist)) || (a.year || 0) - (b.year || 0),
    label: (a, b) => norm(a.label || '~').localeCompare(norm(b.label || '~')) || String(a.catalogNo || '').localeCompare(String(b.catalogNo || '')),
    style: (a, b) => norm(a.genre || '~').localeCompare(norm(b.genre || '~')) || norm(a.artist).localeCompare(norm(b.artist)),
  }[prefs.sort] || ((a, b) => 0);
  list.sort(cmp);
  if (prefs.filter === 'wish') list.sort((a, b) => (b.priority || 0) - (a.priority || 0));
  return list;
}

function allFolders() { return [...new Set(RECORDS.flatMap((r) => r.folders || []))].sort((a, b) => a.localeCompare(b)); }
function anniversaries(days = 7) {
  const now = new Date(); now.setHours(0, 0, 0, 0);
  return owned().filter((r) => r.releaseDate).map((r) => {
    const [y, m, d] = r.releaseDate.split('-').map(Number);
    let next = new Date(now.getFullYear(), m - 1, d);
    if (next < now) next = new Date(now.getFullYear() + 1, m - 1, d);
    const diff = Math.round((next - now) / 864e5);
    return { r, days: diff, years: next.getFullYear() - y, date: next.toLocaleDateString(locale(), { month: 'short', day: 'numeric' }) };
  }).filter((x) => x.days <= days && x.years > 0).sort((a, b) => a.days - b.days).slice(0, 4);
}

const nextView = () => ({ grid: 'spines', spines: 'list', list: 'grid' }[prefs.shelfView] || 'grid');

// Records standing on a shelf, seen by their spines. Hover or first tap tilts one out to show
// its sleeve; a second tap (or a click on the sleeve) opens it.
function drawSpines(el, list) {
  el.className = 'spines';
  el.innerHTML = list.map((r) => {
    const src = r.photo || r.cover;
    const h = hash(r.id);
    return `<a class="sp" href="#/lp/${r.id}" data-id="${r.id}" style="--w:${22 + (h % 3) * 3}px;--hue:${h % 360}">
      <span class="edge"${src ? ` style="background-image:url('${esc(src).replace(/'/g, '%27')}')"` : ''}></span>
      <span class="txt"><b>${esc(r.title)}</b><i>${esc(r.artist)}</i></span>
      <span class="face">${coverHtml(r, { plain: true })}</span></a>`;
  }).join('');
  const pull = (a) => { el.querySelectorAll('.sp.out').forEach((x) => x !== a && x.classList.remove('out')); a.classList.add('out'); };
  el.querySelectorAll('.sp').forEach((a) => {
    a.addEventListener('mouseenter', () => pull(a));
    a.addEventListener('focus', () => pull(a));
    a.addEventListener('click', (e) => {
      if (!a.classList.contains('out')) { e.preventDefault(); pull(a); crackle(); a.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); }
    });
  });
  el.addEventListener('mouseleave', () => el.querySelectorAll('.sp.out').forEach((x) => x.classList.remove('out')));
}

function renderShelf() {
  if (!RECORDS.length) {
    view().innerHTML = `<div class="empty"><div class="vinyl spinning"><div class="label"></div></div>
      <h1>${t('empty_title')}</h1><p>${t('empty_text')}</p><a class="btn" href="#/add">${t('empty_cta')}</a></div>`;
    return;
  }
  const o = owned();
  const genres = [...new Set(RECORDS.map((r) => r.genre || t('no_genre')))].sort();
  const folders = allFolders();
  const matched = o.filter(isMatched).length;
  const annis = anniversaries();
  const pick = pickToday(false);
  const crate = [...o].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 30);

  view().innerHTML = `
    ${pick ? `<section class="today" id="today"></section>` : ''}
    ${annis.length ? `<section class="annis"><span class="eyebrow">${t('anni_title')}</span>${annis.map((x) => `
      <a href="#/lp/${x.r.id}" class="anni">${coverHtml(x.r, { plain: true })}<div><b>${esc(x.r.title)}</b>
      <span>${x.days === 0 ? t('anni_today', { n: x.years }) : t('anni_in', { n: x.years, d: x.date })}</span></div></a>`).join('')}</section>` : ''}
    ${crate.length > 2 ? `<div class="section-head"><h2>${t('crate_title')}</h2><span class="eyebrow">${t('crate_hint')}</span></div>
      <div class="crate" id="crate">${crate.map((r) => `<a href="#/lp/${r.id}" data-id="${r.id}">${coverHtml(r, { plain: true })}</a>`).join('')}</div>
      <div class="crate-caption" id="crateCap"></div>` : ''}
    <div class="section-head"><h2>${t('dives_title')}</h2><a class="eyebrow" href="#/dives">${t('see_all')} ›</a></div>
    <div class="chips">${Object.entries(DIVES).map(([k, d]) => `<a class="chip dive-chip" href="#/dive/${k}">${esc(d.name)}</a>`).join('')}</div>
    <div class="section-head"><h2>${t('shelf_title')}</h2></div>
    <div class="toolbar">
      <input type="search" id="q" placeholder="${esc(t('search_ph'))}" autocomplete="off">
      <select id="sort" aria-label="Sort">
        ${['artist', 'surname', 'title', 'year', 'label', 'style', 'added'].map((k) => `<option value="${k}">${t('sort_' + k)}</option>`).join('')}
      </select>
      <button class="iconbtn" id="viewtoggle" aria-label="${t('view_' + nextView())}" title="${t('view_' + nextView())}">${{ grid: '▥', spines: '☰', list: '▦' }[prefs.shelfView] || '▥'}</button>
    </div>
    <div class="chips" id="chips">
      ${['owned', 'wish', 'all'].map((f) => `<button class="chip ${prefs.filter === f ? 'on' : ''}" data-f="${f}">${t('f_' + f)}</button>`).join('')}
      ${folders.map((g) => `<button class="chip ${prefs.genre === '📁 ' + g ? 'on' : ''}" data-g="📁 ${esc(g)}">📁 ${esc(g)}</button>`).join('')}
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
    if (prefs.shelfView === 'spines') { drawSpines(el, list); return; }
    el.className = prefs.shelfView === 'grid' ? 'shelf' : 'list';
    el.innerHTML = list.map((r) => prefs.shelfView === 'grid'
      ? `<a class="lp" href="#/lp/${r.id}">${coverHtml(r)}<div class="t">${r.status === 'wish' && r.priority ? `<span class="stars">${'★'.repeat(r.priority)}</span> ` : ''}${esc(r.title)}</div><div class="a">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}</div></a>`
      : `<a class="item" href="#/lp/${r.id}">${coverHtml(r, { plain: true })}<div><div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}${r.year ? ' · ' + esc(r.year) : ''}${r.genre ? ' · ' + esc(r.genre) : ''}</div></div>
         <span>${isMatched(r) ? '<span class="dot matched">♫</span>' : r.spotify?.state === 'review' ? '<span class="dot review">?</span>' : ''}</span></a>`).join('');
  };
  $('#q').addEventListener('input', draw);
  $('#sort').addEventListener('change', (e) => { prefs.sort = e.target.value; savePrefs(); draw(); });
  $('#viewtoggle').addEventListener('click', () => { prefs.shelfView = nextView(); savePrefs(); renderShelf(); });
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
      <button class="btn secondary block" id="scanbtn" style="margin-top:12px">📷 ${t('scan_btn')}</button>
      <p><small>${t('add_barcode_note')}</small></p>
      <div class="results" id="res"></div>`;
    $('#scanbtn').onclick = async () => {
      const code = await scanBarcode();
      if (code) { $('#bq').value = code; $('#bf').requestSubmit(); }
    };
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
      title: cleanTitle(it.title), artist: it.artist, year: it.year ? +it.year : '', genre: it.genre || '',
      label: it.label || '', catalogNo: it.catalogNo || '', barcode: it.barcode || '', cover: it.cover || '',
      mbid: it.mbid || '', mbRelease: it.mbRelease || '',
    });
    draft.coverSource = it.source === 'sp' ? 'spotify' : 'mb';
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
        <label class="field"><span>${t('f_media_grade')}</span><select name="condition">${CONDITIONS.map((c) => `<option ${c === r.condition ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
        <label class="field"><span>${t('f_sleeve_grade')}</span><select name="sleeveGrade">${CONDITIONS.map((c) => `<option ${c === (r.sleeveGrade || r.condition) ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      </div>
      <div class="grid2">
        <label class="field"><span>${t('f_where')}</span><select name="status">
          <option value="owned" ${r.status !== 'wish' ? 'selected' : ''}>${t('f_in_collection')}</option>
          <option value="wish" ${r.status === 'wish' ? 'selected' : ''}>${t('f_in_wish')}</option></select></label>
        <label class="field"><span>${t('f_folders')}</span><input type="text" name="foldersText" list="folderlist" value="${esc((r.folders || []).join(', '))}" placeholder="${esc(t('f_folders_ph'))}"></label>
      </div>
      <datalist id="folderlist">${allFolders().map((g) => `<option value="${esc(g)}">`).join('')}</datalist>
      <label class="field"><span>${t('f_barcode')}</span><input type="text" inputmode="numeric" name="barcode" value="${esc(r.barcode)}"></label>
      <div class="grid2">
        <label class="field"><span>${t('f_market', { c: currency() })}</span><input type="number" inputmode="decimal" step="0.01" min="0" name="marketNM" value="${esc(r.marketNM || '')}"></label>
        <label class="field"><span>${t('f_value', { c: currency() })}</span><input type="number" inputmode="decimal" step="0.01" min="0" name="value" value="${esc(r.value || '')}"></label>
        <label class="field"><span>${t('f_paid', { c: currency() })}</span><input type="number" inputmode="decimal" step="0.01" min="0" name="pricePaid" value="${esc(r.pricePaid || '')}"></label>
      </div>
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
    syncForm(r); r.photo = await downscale(f, 900, 0.85); r.coverSource = 'photo'; renderForm(r, isNew, container);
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
      matchRecord(r).then((s) => { if (location.hash === '#/lp/' + r.id) renderDetail(r.id); if (s === 'matched') toast(t('found_spotify')); scheduleMirror(); }).catch(() => {});
    } else scheduleMirror();
    if (!r.enrichedAt || (before && (before.artist !== r.artist || before.title !== r.title))) {
      if (before && (before.artist !== r.artist || before.title !== r.title)) { r.mbid = ''; r.mbRelease = ''; }
      enrichRecord(r, true).then(() => fetchCredits(r).catch(() => {})).then(() => { if (location.hash === '#/lp/' + r.id) renderDetail(r.id); }).catch(() => {});
    }
  };
}

function syncForm(r) {
  const fd = new FormData($('#f'));
  for (const [k, v] of fd.entries()) r[k] = typeof v === 'string' ? v.trim() : v;
  r.year = r.year ? parseInt(r.year, 10) : '';
  r.value = r.value ? +r.value : '';
  r.pricePaid = r.pricePaid ? +r.pricePaid : '';
  r.marketNM = r.marketNM ? +r.marketNM : '';
  if ('foldersText' in r) { r.folders = [...new Set(String(r.foldersText).split(',').map((x) => x.trim()).filter(Boolean))]; delete r.foldersText; }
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
  return sidesOf(list).map(({ s: sd, part }) => `<div class="side"><h4>${t('side', { s: sd })}</h4><ol>${part.map((tr, i) =>
    `<li data-uri="${esc(tr.uri)}"><span class="n">${sd}${i + 1}</span><span>${esc(tr.name)}</span><span class="d">${fmtMs(tr.ms)}</span></li>`).join('')}</ol></div>`).join('');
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
    ['k_condition', `${r.condition} / ${r.sleeveGrade || r.condition}`], ['k_list', r.status === 'wish' ? t('f_wish') : t('f_owned')],
    r.barcode && ['k_barcode', r.barcode], ['k_added', fmtDate(r.addedAt)],
  ].filter(Boolean);
  const sug = suggestedValue(r);
  const lastPlay = (r.plays || []).slice(-1)[0];
  const valueHtml = `
    <div class="value-card card">
      <div class="value-top"><span class="eyebrow">${t('value_title')}</span><b>${recValue(r) ? money(recValue(r)) : '—'}</b></div>
      <div class="grid2">
        <label class="field"><span>${t('f_market', { c: currency() })}</span>
          <input type="number" inputmode="decimal" step="0.01" min="0" id="qmarket" value="${esc(r.marketNM || '')}" placeholder="0"></label>
        <label class="field"><span>${t('f_value_own', { c: currency() })}</span>
          <input type="number" inputmode="decimal" step="0.01" min="0" id="qvalue" value="${esc(r.value || '')}" placeholder="${sug ? esc(sug) : '0'}"></label>
      </div>
      <small>${sug ? t('value_sug', { v: money(sug), m: r.condition, s: r.sleeveGrade || r.condition }) : t('value_how')}</small>
      <div class="row" style="margin-top:10px">
        <a class="btn ghost small" href="${esc(discogsUrl(r))}" target="_blank" rel="noopener">${t('check_discogs')} ↗</a>
        <details class="grading"><summary>${t('grading_guide')}</summary>${CONDITIONS.map((c) => `<p><b>${c}</b> ${t('grade_' + c.replace(/\W/g, '_'))}</p>`).join('')}</details>
      </div>
      ${r.pricePaid ? `<small>${t('paid_was', { v: money(r.pricePaid) })}</small>` : ''}
      ${r.status !== 'wish' ? `<div class="sale">
        <label class="switch"><span>${t('for_sale')}</span><input type="checkbox" id="qsale" ${r.forSale ? 'checked' : ''}></label>
        <label class="switch"><span>${t('for_trade')}</span><input type="checkbox" id="qtrade" ${r.forTrade ? 'checked' : ''}></label>
        ${r.forSale ? `<label class="field" style="margin-top:8px"><span>${t('ask_price', { c: currency() })}</span><input type="number" inputmode="decimal" step="0.01" min="0" id="qask" value="${esc(r.askPrice || '')}"></label>` : ''}
      </div>` : `<div class="sale">
        <span class="eyebrow">${t('priority')}</span>
        <div class="stars-pick" id="qprio">${[1, 2, 3].map((n) => `<button data-p="${n}" class="${(r.priority || 0) >= n ? 'on' : ''}" aria-label="${n}">★</button>`).join('')}</div>
        <label class="field" style="margin-top:8px"><span>${t('target_price', { c: currency() })}</span><input type="number" inputmode="decimal" step="0.01" min="0" id="qtarget" value="${esc(r.targetPrice || '')}"></label>
      </div>`}
    </div>`;
  const creditsHtml = (r.credits || []).length ? `
    <div class="section-head"><h2>${t('musicians')}</h2><a class="eyebrow" href="#/people">${t('see_all')} ›</a></div>
    <div class="people">${r.credits.slice(0, 18).map((c) => { const n = RECORDS.filter((x) => x.id !== r.id && (x.credits || []).some((y) => y.id === c.id)).length;
      return `<a href="#/person/${esc(c.id)}" class="person"><b>${esc(c.name)}</b><span>${esc(c.roles.join(', '))}</span>${n ? `<em>${t('also_on', { n })}</em>` : ''}</a>`; }).join('')}</div>` : '';

  view().innerHTML = `
    <section class="hero">
      <div class="hero-bg" aria-hidden="true">${(r.photo || r.cover) ? `<img src="${esc(r.photo || r.cover)}" alt="">` : ''}</div>
      <div class="hero-in">
        <a class="back" href="#/">‹ ${t('back_shelf')}</a>
        <div class="hero-grid">
          <div class="sleeve-stage" id="stage">
            ${vinylHtml(r)}
            ${coverHtml(r, { plain: true })}
            <span class="hint">${t('tap_disc')}</span>
          </div>
          <div class="detail-head"><h1>${esc(r.title)}</h1><div class="artist">${esc(r.artist)}${r.year ? ` <span class="yr">· ${esc(r.year)}</span>` : ''}</div></div>
        </div>
      </div>
    </section>
    <div class="detail-grid">
      <div>
        <div class="row" style="justify-content:center"><button class="btn ghost small" id="pickcover">${t('change_cover')}</button>
          <label class="btn ghost small">${t('label_photo')}<input type="file" accept="image/*" capture="environment" id="labelfile" hidden></label></div>
        <div id="coverpicker"></div>
      </div>
      <div>
        <dl class="facts">${facts.map(([k, v]) => `<div><dt>${t(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
        ${r.notes ? `<p style="white-space:pre-wrap">${esc(r.notes)}</p>` : ''}
        <a class="btn block turntable-btn" href="#/play/${r.id}"><span class="disc"></span>${t('turntable_mode')}</a>
        <div class="plays"><span>${(r.plays || []).length ? t('played_n', { n: r.plays.length, d: fmtDate(lastPlay) }) : t('never_played')}</span>
          <button class="btn ghost small" id="logplay">${t('log_play')}</button></div>
        ${(r.folders || []).length ? `<div class="chips">${r.folders.map((f) => `<span class="chip">📁 ${esc(f)}</span>`).join('')}</div>` : ''}
        <div class="row">
          ${isMatched(r) ? `<a class="btn spotify small" href="${esc(sp.url)}" target="_blank" rel="noopener">▶ ${t('sp_open')}</a>` : ''}
          <a class="btn secondary small" href="#/edit/${r.id}">${t('edit')}</a>
          ${r.status === 'wish' ? `<button class="btn small" id="gotit">${t('got_it')}</button>` : ''}
          <button class="btn danger small" id="del">${t('delete')}</button>
        </div>
        ${valueHtml}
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
    </div>
    ${creditsHtml}`;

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
  const qsave = async (patch, rerender = true) => { Object.assign(r, patch); await saveRecord(r); toast(t('saved')); if (rerender) renderDetail(id); };
  $('#qvalue').onchange = (e) => qsave({ value: e.target.value ? +e.target.value : '' });
  $('#qmarket').onchange = (e) => qsave({ marketNM: e.target.value ? +e.target.value : '' });
  if ($('#qsale')) $('#qsale').onchange = (e) => qsave({ forSale: e.target.checked });
  if ($('#qtrade')) $('#qtrade').onchange = (e) => qsave({ forTrade: e.target.checked });
  if ($('#qask')) $('#qask').onchange = (e) => qsave({ askPrice: e.target.value ? +e.target.value : '' }, false);
  if ($('#qtarget')) $('#qtarget').onchange = (e) => qsave({ targetPrice: e.target.value ? +e.target.value : '' }, false);
  if ($('#qprio')) $('#qprio').onclick = (e) => { const b = e.target.closest('button'); if (b) qsave({ priority: (r.priority || 0) === +b.dataset.p ? 0 : +b.dataset.p }); };
  $('#logplay').onclick = async () => { logPlay(r); crackle(); renderDetail(id); };
  $('#pickcover').onclick = () => drawCoverPicker(r);
  $('#labelfile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    r.labelPhoto = await downscale(f, 700);
    r.labelZoom = await labelZoomFor(r.labelPhoto);
    await saveRecord(r); renderDetail(r.id);
  };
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

  if (!r.enrichedAt) enrichRecord(r).then(async (did) => { did = (await fetchCredits(r).catch(() => false)) || did; if (did && location.hash === '#/lp/' + r.id) renderDetail(r.id); }).catch(() => {});
  if (isMatched(r) && !sp.trackList && SP.connected()) {
    albumTracks(r).then((list) => { if ($('#tracks')) $('#tracks').innerHTML = tracklistHtml(list); })
      .catch(() => { if ($('#tracks')) $('#tracks').innerHTML = `<p class="muted" style="margin:0">${t('tracklist_empty')}</p>`; });
  } else if (isMatched(r) && !sp.trackList) {
    $('#tracks').innerHTML = `<p class="muted" style="margin:0">${t('tracklist_empty')}</p>`;
  }

  $('#del').onclick = async () => {
    if (!confirm(t('confirm_delete', { t: r.title }))) return;
    await DB.del(r.id); RECORDS = RECORDS.filter((x) => x.id !== r.id);
    toast(t('deleted')); location.hash = '#/'; scheduleMirror();
  };
  if ($('#gotit')) $('#gotit').onclick = async () => { r.status = 'owned'; await saveRecord(r); toast(t('moved')); renderDetail(id); scheduleMirror(); };
  if ($('#rematch')) $('#rematch').onclick = async (e) => {
    if (!SP.connected()) { location.hash = '#/spotify'; return; }
    e.target.disabled = true; e.target.textContent = t('searching');
    try {
      const prev = r.spotify;
      await matchRecord(r);
      if (prev && isMatched({ spotify: prev }) && r.spotify.candidates?.length) r.spotify = { state: 'review', candidates: r.spotify.candidates };
      await saveRecord(r);
      scheduleMirror();
    } catch (err) { toast(t('sp_error', { m: err.message })); }
    renderDetail(id);
  };
  const unlink = async () => { r.spotify = { state: 'none', candidates: [] }; await saveRecord(r); renderDetail(id); scheduleMirror(); };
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
      await saveRecord(r); toast(t('sp_linked')); renderDetail(id); scheduleMirror();
    };
  }
}

function drawCoverPicker(r) {
  const box = $('#coverpicker');
  if (box.innerHTML) { box.innerHTML = ''; return; }
  const opts = (r.vinylCovers || []).map((v) => ({ src: `https://coverartarchive.org/release/${v.id}/front-500`, thumb: `https://coverartarchive.org/release/${v.id}/front-250`, cap: [v.country, (v.date || '').slice(0, 4)].filter(Boolean).join(' · ') || 'LP', id: v.id }));
  if (r.spotify?.image) opts.push({ src: r.spotify.image, thumb: r.spotify.image, cap: 'Spotify (digital)' });
  box.innerHTML = `<p class="muted" style="margin:14px 0 6px">${opts.length ? t('pick_cover') : t('no_vinyl_covers')}</p>
    <div class="gallery">${opts.map((o, i) => `<figure data-i="${i}"><img loading="lazy" src="${esc(o.thumb)}" alt=""><figcaption>${esc(o.cap)}</figcaption></figure>`).join('')}
    <label class="add">📷<br>${t('photo_cover')}<input type="file" accept="image/*" id="coverfile" hidden></label></div>`;
  $('.gallery', box).onclick = async (e) => {
    const f = e.target.closest('figure'); if (!f) return;
    const o = opts[+f.dataset.i];
    r.cover = o.src; r.photo = ''; r.coverSource = 'user'; if (o.id) r.mbRelease = o.id;
    await saveRecord(r); renderDetail(r.id);
  };
  $('#coverfile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    r.photo = await downscale(f, 900, 0.85); r.coverSource = 'photo';
    await saveRecord(r); renderDetail(r.id);
  };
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

// ---------- Listening diary ----------
function logPlay(r) {
  r.plays = r.plays || [];
  const last = r.plays[r.plays.length - 1];
  if (last && Date.now() - last < 20 * 60 * 1000) return; // one play per sitting
  r.plays.push(Date.now());
  saveRecord(r);
}

// ---------- Turntable mode ----------
let playerTimer = 0;
function stopPlayerPoll() { clearInterval(playerTimer); playerTimer = 0; }
function sidesOf(list) {
  const discs = new Map();
  list.forEach((tr) => { if (!discs.has(tr.disc)) discs.set(tr.disc, []); discs.get(tr.disc).push(tr); });
  let side = 0; const sides = [];
  for (const tracks of discs.values()) {
    const half = Math.ceil(tracks.length / 2);
    [tracks.slice(0, half), tracks.slice(half)].forEach((part) => { if (part.length) sides.push({ s: String.fromCharCode(65 + side++), part }); });
  }
  return sides;
}

async function renderPlayer(id) {
  const r = byId(id);
  if (!r) { location.hash = '#/'; return; }
  document.body.classList.add('room');
  const pages = (r.inserts || []);
  view().innerHTML = `
    <div class="player">
      <a class="back" href="#/lp/${r.id}">‹ ${esc(r.title)}</a>
      <div class="deck">
        <div class="platter" id="platter"><div class="mat"></div>${vinylHtml(r)}<div class="spindle"></div></div>
        <svg class="tonearm" id="arm" viewBox="0 0 100 240" aria-hidden="true">
          <defs><linearGradient id="alu" x1="0" x2="1"><stop offset="0" stop-color="#8d887f"/><stop offset=".45" stop-color="#f1ede6"/><stop offset=".6" stop-color="#cfc9bf"/><stop offset="1" stop-color="#7d786f"/></linearGradient></defs>
          <circle cx="72" cy="26" r="20" fill="#2e2b28" stroke="#4a4640" stroke-width="2"/><circle cx="72" cy="26" r="7" fill="#9c978f"/>
          <rect x="66" y="-4" width="12" height="14" rx="3" fill="#3a3733"/>
          <path d="M72 26 L72 150 Q72 186 47 206" fill="none" stroke="url(#alu)" stroke-width="5.5" stroke-linecap="round"/>
          <rect x="36" y="203" width="14" height="20" rx="2" transform="rotate(32 43 213)" fill="#2e2b28" stroke="#6b665e" stroke-width="1.2"/>
          <rect x="41" y="222" width="3" height="5" transform="rotate(32 43 213)" fill="#e0a63a"/>
          <path d="M42.5 227 L42 232" transform="rotate(32 43 213)" stroke="#e9e4da" stroke-width="1.2" stroke-linecap="round"/></svg>
        <div class="deck-controls"><div class="readout" id="readout">33⅓ RPM</div>
          <div class="levers">
            <button class="lever" id="cue" aria-label="${t('cue_lever')}"><span class="slot"><span class="knob"></span></span><span class="cap">${t('cue_lever')}</span></button>
            <button class="lever" id="speed" aria-label="33 / 45"><span class="slot"><span class="knob"></span></span><span class="cap">33 · 45</span></button>
          </div></div>
      </div>
      <div class="now">
        <span class="eyebrow" id="pside">${t('pl_ready_to_play')}</span>
        <h2 id="ptitle">${esc(r.title)}</h2>
        <p id="partist">${esc(r.artist)}</p>
        <div class="progress thin"><div id="pbar"></div></div>
      </div>
      <div class="pcontrols" id="pcontrols"></div>
      <div id="pmsg"></div>
      ${pages.length ? `<div class="gallery dark" id="pinserts">${pages.map((x, i) => `<figure data-i="${i}"><img loading="lazy" src="${esc(x.src)}" alt=""><figcaption>${esc(kindLabel(x.kind))}</figcaption></figure>`).join('')}</div>` : ''}
      ${r.liner ? `<div class="insert-paper"><div class="liner">${esc(r.liner)}</div></div>` : ''}
      <div class="insert-paper" id="ptracks"></div>
    </div>`;
  if ($('#pinserts')) $('#pinserts').onclick = (e) => { const f = e.target.closest('figure'); if (f) openViewer(r, +f.dataset.i + 1); };
  const vinyl = $('#platter .vinyl');
  vinyl.onclick = () => {
    if (window.DeviceOrientationEvent?.requestPermission) DeviceOrientationEvent.requestPermission().catch(() => {}); // iPhone asks once
    vinyl.classList.toggle('spinning'); if (vinyl.classList.contains('spinning')) crackle();
  };
  // The arm follows the record: down while it turns, back on its rest when it stops.
  new MutationObserver(() => $('#arm')?.classList.toggle('down', vinyl.classList.contains('spinning'))).observe(vinyl, { attributes: true, attributeFilter: ['class'] });
  // Metal levers: speed 33/45, and the cue lever that lifts or lowers the arm (pause / play).
  $('#speed').onclick = () => {
    const on45 = $('#speed').classList.toggle('up');
    vinyl.classList.toggle('rpm45', on45);
    crackle();
    if (!playerTimer) $('#readout').textContent = (on45 ? '45' : '33⅓') + ' RPM';
  };
  $('#cue').onclick = () => {
    const lift = $('#cue').classList.toggle('up');
    const pause = $('#ppause');
    if (pause && !pause.disabled) { pause.click(); return; } // playing through Spotify: pause or resume
    vinyl.classList.toggle('spinning', !lift);
    if (!lift) crackle();
  };

  let list = r.spotify?.trackList || [];
  if (isMatched(r) && !list.length && SP.connected()) { try { list = await albumTracks(r); } catch (e) { /* offline */ } }
  const sides = sidesOf(list);
  const tracksEl = $('#ptracks');
  tracksEl.innerHTML = list.length ? tracklistHtml(list) : `<p class="muted" style="margin:0">${t('tracklist_empty')}</p>`;
  const ctr = $('#pcontrols');
  const msg = (html) => { $('#pmsg').innerHTML = html ? `<div class="pnote">${html}</div>` : ''; };

  if (!isMatched(r) || !SP.connected()) {
    ctr.innerHTML = isMatched(r) ? `<a class="btn spotify" href="${esc(r.spotify.url)}" target="_blank" rel="noopener">▶ ${t('sp_open')}</a>` : '';
    msg(SP.connected() ? t('player_not_matched') : `${t('player_connect')} <a href="#/spotify">${t('sp_connect')}</a>`);
    return;
  }
  ctr.innerHTML = sides.map((sd) => `<button class="btn side" data-side="${sd.s}">▶ ${t('side', { s: sd.s })}</button>`).join('')
    + `<button class="btn ghost" id="ppause" disabled>❚❚</button>`;

  let current = null; let lastSeenIdx = -1;
  const play = async (sideLetter) => {
    const sd = sides.find((x) => x.s === sideLetter); if (!sd) return;
    if (!SP.can('user-modify-playback-state')) {
      msg(`${t('player_reconnect')} <button class="btn spotify small" id="reauth">${t('sp_connect')}</button>`);
      $('#reauth').onclick = () => SP.login();
      return;
    }
    crackle();
    try {
      await SP.api('/me/player/play', { method: 'PUT', body: JSON.stringify({ uris: sd.part.map((x) => x.uri) }) });
    } catch (e) {
      if (e.status === 404) { msg(`${t('player_no_device')} <a class="btn spotify small" href="${esc(r.spotify.url)}" target="_blank" rel="noopener">${t('open_spotify')}</a>`); return; }
      if (e.status === 403) { msg(t('player_premium')); return; }
      msg(esc(t('err', { m: e.message }))); return;
    }
    msg('');
    current = sd; lastSeenIdx = -1;
    logPlay(r);
    vinyl.classList.add('spinning');
    $('#pside').textContent = t('side', { s: sd.s });
    $('#ppause').disabled = false;
    stopPlayerPoll();
    playerTimer = setInterval(poll, 2500);
  };
  const flipPrompt = () => {
    stopPlayerPoll();
    vinyl.classList.remove('spinning');
    const next = sides[sides.indexOf(current) + 1];
    SP.api('/me/player/pause', { method: 'PUT' }).catch(() => {});
    msg(`<b>${next ? t('flip_title', { s: current.s }) : t('end_title')}</b><br>${next ? t('flip_text') : ''}
      <div class="row" style="justify-content:center;margin-top:10px">${next ? `<button class="btn" id="flip">${t('flip_btn', { s: next.s })}</button>` : `<button class="btn" id="again">${t('play_again')}</button>`}</div>`);
    if ($('#flip')) $('#flip').onclick = () => { $('#platter').classList.add('flipping'); setTimeout(() => $('#platter').classList.remove('flipping'), 900); play(next.s); };
    if ($('#again')) $('#again').onclick = () => play(sides[0].s);
  };
  async function poll() {
    if (!location.hash.startsWith('#/play/')) { stopPlayerPoll(); return; }
    let st;
    try { st = await SP.api('/me/player/currently-playing'); } catch (e) { return; }
    const uris = current.part.map((x) => x.uri);
    const item = st && st.item;
    const idx = item ? uris.indexOf(item.uri) : -1;
    if (item && idx >= 0) {
      lastSeenIdx = Math.max(lastSeenIdx, idx);
      $('#ptitle').textContent = item.name;
      $('#pside').textContent = `${t('side', { s: current.s })} · ${current.s}${idx + 1}`;
      $('#pbar').style.width = ((st.progress_ms || 0) / (item.duration_ms || 1) * 100) + '%';
      if ($('#readout')) $('#readout').textContent = `${current.s}${idx + 1} ${fmtMs(st.progress_ms)}`;
      $$('#ptracks li').forEach((li) => li.classList.toggle('playing', li.dataset.uri === item.uri));
      vinyl.classList.toggle('spinning', !!st.is_playing);
      $('#ppause').textContent = st.is_playing ? '❚❚' : '▶';
      if (!st.is_playing && idx === uris.length - 1 && (st.progress_ms || 0) < 1500) flipPrompt();
    } else if (lastSeenIdx === uris.length - 1 || (lastSeenIdx >= 0 && (!item || idx < 0))) {
      flipPrompt(); // the side ran out, or Spotify moved on to something else
    }
  }
  ctr.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.side) return play(b.dataset.side);
    if (b.id === 'ppause') {
      const playing = vinyl.classList.contains('spinning');
      try { await SP.api(playing ? '/me/player/pause' : '/me/player/play', { method: 'PUT' }); } catch (err) { /* ignore */ }
      vinyl.classList.toggle('spinning', !playing); b.textContent = playing ? '▶' : '❚❚';
    }
  };
}

// Light on the grooves moves with the phone's tilt (or the pointer on a computer).
(() => {
  let raf = 0, tilt = 0;
  const apply = () => { raf = 0; document.querySelectorAll('.vinyl').forEach((v) => v.style.setProperty('--tilt', tilt + 'deg')); };
  const set = (deg) => { tilt = Math.max(-60, Math.min(60, deg)); if (!raf) raf = requestAnimationFrame(apply); };
  window.addEventListener('deviceorientation', (e) => { if (e.gamma != null) set(e.gamma * 2 + (e.beta || 0) * 0.5); });
  window.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') set((e.clientX / innerWidth - 0.5) * 80); });
})();

// ---------- Barcode scanner (camera) ----------
async function scanBarcode() {
  const ov = document.createElement('div');
  ov.className = 'scanner';
  ov.innerHTML = `<video playsinline muted></video><div class="frame"></div><p>${t('scan_hint')}</p><button class="btn ghost" id="scanclose">${t('close')}</button>`;
  document.body.appendChild(ov);
  const video = $('video', ov);
  let stream = null, stopped = false, zx = null;
  const stop = () => { stopped = true; if (zx) try { zx.stop(); } catch (e) { /* */ } if (stream) stream.getTracks().forEach((tr) => tr.stop()); ov.remove(); };
  $('#scanclose', ov).onclick = stop;
  return new Promise(async (resolve) => {
    const done = (code) => { if (stopped) return; stop(); resolve(code); };
    $('#scanclose', ov).onclick = () => { stop(); resolve(null); };
    try {
      if ('BarcodeDetector' in window) {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.srcObject = stream; await video.play();
        const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
        const loop = async () => {
          if (stopped) return;
          try { const codes = await det.detect(video); if (codes.length) return done(codes[0].rawValue); } catch (e) { /* keep trying */ }
          requestAnimationFrame(loop);
        };
        loop();
      } else {
        if (!window.ZXingBrowser) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'vendor/zxing-browser.min.js'; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); });
        const reader = new window.ZXingBrowser.BrowserMultiFormatReader();
        zx = await reader.decodeFromConstraints({ video: { facingMode: 'environment' } }, video, (res) => { if (res) done(res.getText()); });
      }
    } catch (e) { toast(t('camera_error')); stop(); resolve(null); }
  });
}

// ---------- Deep dives ----------
const DIVES = {
  jazz: { name: 'Jazz', intro: 'dive_jazz', albums: [
    ['Miles Davis', 'Kind of Blue', 1959, 'Modal jazz at its most spacious: sketches handed out in the studio, mostly first takes.'],
    ['John Coltrane', 'A Love Supreme', 1965, 'A four-part suite and a spiritual statement, recorded in a single December session.'],
    ['The Dave Brubeck Quartet', 'Time Out', 1959, 'Odd time signatures that became hits, starting with "Take Five" in 5/4.'],
    ['Charles Mingus', 'Mingus Ah Um', 1959, 'Gospel, blues and protest in one record, with "Goodbye Pork Pie Hat" and "Fables of Faubus".'],
    ['Thelonious Monk', 'Brilliant Corners', 1957, 'The title piece was so hard to play that the final take was edited together from several.'],
    ['Bill Evans Trio', 'Sunday at the Village Vanguard', 1961, 'A trio that truly conversed, caught live days before bassist Scott LaFaro died.'],
    ['Art Blakey & the Jazz Messengers', "Moanin'", 1959, 'Hard bop with a gospel call-and-response that you can hum after one listen.'],
    ['Herbie Hancock', 'Head Hunters', 1973, 'Jazz meets funk and synthesizers; "Chameleon" opens side A.'],
  ] },
  bossa: { name: 'Bossa Nova', intro: 'dive_bossa', albums: [
    ['João Gilberto', 'Chega de Saudade', 1959, 'The record that started it all: a quiet voice and a new guitar beat.'],
    ['Stan Getz & João Gilberto', 'Getz/Gilberto', 1964, 'Took bossa nova around the world with "The Girl from Ipanema".'],
    ['Antônio Carlos Jobim', 'Wave', 1967, 'Jobim as an arranger of moods, lush strings and space.'],
    ['Elis Regina & Antônio Carlos Jobim', 'Elis & Tom', 1974, 'Recorded in Los Angeles; home of the definitive "Águas de Março".'],
    ['Nara Leão', 'Nara', 1964, 'The "muse of bossa nova" steps out with samba de morro and protest songs.'],
    ['Sérgio Mendes & Brasil \'66', 'Herb Alpert Presents Sérgio Mendes & Brasil \'66', 1966, 'Bossa goes pop with "Mas Que Nada".'],
  ] },
  mpb: { name: 'MPB', intro: 'dive_mpb', albums: [
    ['Milton Nascimento & Lô Borges', 'Clube da Esquina', 1972, 'A double album from Minas Gerais that mixes Beatles, choirs and the mountains.'],
    ['Novos Baianos', 'Acabou Chorare', 1972, 'Rock meets samba and choro, nudged along by João Gilberto.'],
    ['Various', 'Tropicália ou Panis et Circencis', 1968, 'The manifesto record of Tropicália, with Caetano, Gil, Gal and Os Mutantes.'],
    ['Os Mutantes', 'Os Mutantes', 1968, 'Psychedelia from São Paulo, playful and fearless.'],
    ['Caetano Veloso', 'Transa', 1972, 'Recorded in exile in London, half in English, half in Portuguese.'],
    ['Chico Buarque', 'Construção', 1971, 'The title song builds a life in proparoxytone rhymes, under censorship.'],
    ['Jorge Ben', 'A Tábua de Esmeralda', 1974, 'Alchemy, samba and soul on acoustic guitar.'],
    ['Gal Costa', 'Fa-Tal: Gal a Todo Vapor', 1971, 'A live show that became the soundtrack of a generation.'],
  ] },
  soul: { name: 'Soul & Funk', intro: 'dive_soul', albums: [
    ['Marvin Gaye', "What's Going On", 1971, 'A song cycle about war, ecology and faith, flowing track to track.'],
    ['Aretha Franklin', 'I Never Loved a Man the Way I Love You', 1967, 'Aretha at Atlantic, opening with "Respect".'],
    ['Stevie Wonder', 'Songs in the Key of Life', 1976, 'A double LP plus a bonus EP, at the peak of his run.'],
    ['Curtis Mayfield', 'Super Fly', 1972, 'A soundtrack that outgrew its film, with "Pusherman" and "Freddie\'s Dead".'],
    ['Sly & the Family Stone', "There's a Riot Goin' On", 1971, 'Dark, murky funk that set the tone for the decade.'],
    ['Bill Withers', 'Just as I Am', 1971, 'A factory worker\'s debut, with "Ain\'t No Sunshine".'],
    ['Funkadelic', 'Maggot Brain', 1971, 'Opens with a ten-minute guitar solo by Eddie Hazel.'],
    ['Tim Maia', 'Tim Maia Racional, Vol. 1', 1975, 'Brazilian funk from his cult period; long out of print and hunted on vinyl.'],
  ] },
  rock: { name: 'Rock', intro: 'dive_rock', albums: [
    ['The Velvet Underground & Nico', 'The Velvet Underground & Nico', 1967, 'Sold few copies at first; famously, everyone who bought one started a band.'],
    ['The Beatles', 'Abbey Road', 1969, 'The last album they recorded together; side B is one long medley.'],
    ['Pink Floyd', 'The Dark Side of the Moon', 1973, 'Built to be heard as one piece; spent years on the charts.'],
    ['Led Zeppelin', 'Led Zeppelin IV', 1971, 'No title on the sleeve, just four symbols.'],
    ['David Bowie', 'The Rise and Fall of Ziggy Stardust and the Spiders from Mars', 1972, 'A concept album about a rock star from outer space.'],
    ['The Rolling Stones', 'Exile on Main St.', 1972, 'A double album recorded partly in a villa basement in France.'],
    ['Fleetwood Mac', 'Rumours', 1977, 'Breakups inside the band turned into some of the best-selling songs ever.'],
    ['Television', 'Marquee Moon', 1977, 'Two guitars weaving around each other, from the New York punk scene.'],
  ] },
  reggae: { name: 'Reggae', intro: 'dive_reggae', albums: [
    ['The Wailers', 'Catch a Fire', 1973, 'The first album pressed for an international audience; the first sleeve opened like a Zippo lighter.'],
    ['Various', 'The Harder They Come', 1972, 'The film soundtrack that introduced reggae to many outside Jamaica.'],
    ['Toots & the Maytals', 'Funky Kingston', 1973, 'Gospel-charged reggae and soul.'],
    ['Burning Spear', 'Marcus Garvey', 1975, 'Roots reggae with a message, deep and hypnotic.'],
    ['Bob Marley & the Wailers', 'Exodus', 1977, 'Recorded in London after an attempt on Marley\'s life.'],
    ['Peter Tosh', 'Legalize It', 1976, 'His solo debut, as direct as its title.'],
  ] },
};

const shelfHas = (artist, title) => RECORDS.find((r) => norm(r.title) === norm(title) && (norm(r.artist).includes(norm(artist).split(' ')[0]) || norm(artist).includes(norm(r.artist).split(' ')[0])));
const DIVE_COVERS = JSON.parse(localStorage.getItem('sulco.divecovers') || '{}');

function renderDives() {
  view().innerHTML = `<a class="back" href="#/more">‹ ${t('tab_more')}</a><span class="eyebrow">${t('dives_eyebrow')}</span><h1>${t('dives_title')}</h1>
    <p class="muted">${t('dives_intro')}</p>
    <div class="dive-grid">${Object.entries(DIVES).map(([k, d]) => { const have = d.albums.filter(([a, ti]) => shelfHas(a, ti)).length;
      return `<a class="dive-card" href="#/dive/${k}"><b>${esc(d.name)}</b><span>${t('dive_progress', { a: have, b: d.albums.length })}</span><div class="progress"><div style="width:${have / d.albums.length * 100}%;background:var(--teal)"></div></div></a>`; }).join('')}</div>`;
}

async function renderDive(key) {
  const d = DIVES[key]; if (!d) { location.hash = '#/dives'; return; }
  const draw = () => {
    view().innerHTML = `<a class="back" href="#/dives">‹ ${t('dives_title')}</a><span class="eyebrow">${t('dives_eyebrow')}</span><h1>${esc(d.name)}</h1>
      <p class="muted">${t(d.intro)}</p>
      <ol class="dive-list">${d.albums.map(([a, ti, y, note], i) => { const have = shelfHas(a, ti);
        const img = DIVE_COVERS[a + '|' + ti];
        return `<li><div class="cover"><div class="ph"><b>${esc(ti)}</b><i>${esc(a)}</i></div>${img ? `<img src="${esc(img)}" alt="" loading="lazy" onerror="this.remove()">` : ''}</div>
          <div><span class="eyebrow">${i + 1} · ${y}</span><h3>${esc(ti)}</h3><p class="dartist">${esc(a)}</p><p>${esc(note)}</p>
          ${have ? (have.status === 'wish' ? `<a class="btn ghost small" href="#/lp/${have.id}">♥ ${t('in_wishlist')}</a>` : `<a class="btn secondary small" href="#/lp/${have.id}">✓ ${t('on_your_shelf')}</a>`)
            : `<button class="btn small" data-add="${i}">♥ ${t('add_wish')}</button> <button class="btn ghost small" data-own="${i}">${t('i_have_it')}</button>`}</div></li>`; }).join('')}</ol>`;
    $('.dive-list').onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const [a, ti, y] = d.albums[+(b.dataset.add ?? b.dataset.own)];
      const r = newRecord({ artist: a, title: ti, year: y, genre: d.name, status: b.dataset.add !== undefined ? 'wish' : 'owned', cover: DIVE_COVERS[a + '|' + ti] || '', coverSource: 'mb' });
      await saveRecord(r);
      toast(r.status === 'wish' ? t('added_wish') : t('added'));
      draw();
      enrichRecord(r).then(() => fetchCredits(r)).catch(() => {});
      if (SP.connected() && prefs.autoMatch) matchRecord(r).then(() => scheduleMirror()).catch(() => {});
    };
  };
  draw();
  // fetch covers lazily (MusicBrainz asks for ~1 request per second)
  for (const [a, ti] of d.albums) {
    const k = a + '|' + ti;
    if (DIVE_COVERS[k] || !location.hash.endsWith('/dive/' + key)) continue;
    try {
      const q = `releasegroup:"${ti.replace(/"/g, '')}" AND artist:"${a.replace(/"/g, '').split(' & ')[0]}"`;
      const j = await mb('release-group?' + new URLSearchParams({ query: q, limit: '1' }));
      const g = j['release-groups']?.[0];
      if (g) { DIVE_COVERS[k] = `https://coverartarchive.org/release-group/${g.id}/front-250`; localStorage.setItem('sulco.divecovers', JSON.stringify(DIVE_COVERS)); if (location.hash.endsWith('/dive/' + key)) draw(); }
    } catch (e) { /* offline */ }
  }
}

// ---------- Musicians in common ----------
function peopleIndex() {
  const m = new Map();
  owned().forEach((r) => (r.credits || []).forEach((c) => {
    if (!m.has(c.id)) m.set(c.id, { id: c.id, name: c.name, recs: [], roles: new Set() });
    const p = m.get(c.id); if (!p.recs.includes(r)) p.recs.push(r); c.roles.forEach((x) => p.roles.add(x));
  }));
  return [...m.values()].sort((a, b) => b.recs.length - a.recs.length || a.name.localeCompare(b.name));
}
function renderPeople() {
  const ppl = peopleIndex();
  const common = ppl.filter((p) => p.recs.length > 1);
  view().innerHTML = `<a class="back" href="#/more">‹ ${t('tab_more')}</a><span class="eyebrow">${t('credits_eyebrow')}</span><h1>${t('musicians_common')}</h1>
    <p class="muted">${t('musicians_intro')}</p>
    ${common.length ? `<div class="people">${common.map((p) => `<a href="#/person/${esc(p.id)}" class="person"><b>${esc(p.name)}</b><span>${esc([...p.roles].slice(0, 3).join(', '))}</span><em>${t('on_n_records', { n: p.recs.length })}</em></a>`).join('')}</div>`
      : `<p class="muted">${ppl.length ? t('musicians_none') : t('musicians_loading')}</p>`}`;
}
function renderPerson(pid) {
  const p = peopleIndex().find((x) => x.id === pid) || { name: '', recs: RECORDS.filter((r) => (r.credits || []).some((c) => c.id === pid)), roles: new Set() };
  const name = p.name || (p.recs[0]?.credits.find((c) => c.id === pid)?.name) || '';
  view().innerHTML = `<a class="back" href="#/people">‹ ${t('musicians_common')}</a><span class="eyebrow">${esc([...p.roles].join(' · '))}</span><h1>${esc(name)}</h1>
    <p class="muted">${t('person_on', { n: p.recs.length })}</p>
    <div class="shelf">${p.recs.map((r) => `<a class="lp" href="#/lp/${r.id}">${coverHtml(r)}<div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)} · ${esc((r.credits.find((c) => c.id === pid)?.roles || []).join(', '))}</div></a>`).join('')}</div>
    <p style="margin-top:20px"><a class="btn ghost small" href="https://musicbrainz.org/artist/${esc(pid)}" target="_blank" rel="noopener">MusicBrainz ↗</a></p>`;
}

// ---------- Inventory (print / PDF) ----------
function renderPrint() {
  document.body.classList.add('print-mode');
  const mode = prefs.printMode || 'owned';
  const list = filteredForPrint(mode);
  const total = list.reduce((a, r) => a + recValue(r), 0);
  view().innerHTML = `
    <div class="noprint row" style="justify-content:space-between;margin-bottom:16px">
      <a class="back" href="#/more">‹ ${t('tab_more')}</a>
      <div class="row"><select id="pmode2" style="width:auto">
        <option value="owned">${t('f_owned')}</option><option value="sale">${t('for_sale_trade')}</option><option value="wish">${t('f_wish')}</option></select>
        <button class="btn" id="doprint">${t('print_btn')}</button></div>
    </div>
    <div class="inventory">
      <header><div><h1>${t('inv_title')}</h1><p>${esc(BRAND.name)} · ${fmtDate(Date.now())}</p></div>
        <div class="inv-tot"><b>${list.length}</b> ${t('st_records')}<br>${total ? `<b>${money(total)}</b> ${t('est_value')}` : ''}</div></header>
      <table><thead><tr><th></th><th>${t('f_artist')} / ${t('f_title')}</th><th>${t('f_year')}</th><th>${t('f_label')}</th><th>${t('k_condition')}</th><th>${t('value_title')}</th></tr></thead>
      <tbody>${list.map((r) => `<tr><td>${(r.photo || r.cover) ? `<img src="${esc(r.photo || r.cover)}" alt="">` : ''}</td>
        <td><b>${esc(r.title)}</b><br>${esc(r.artist)}${r.forSale ? ` · ${t('for_sale')}` : ''}${r.forTrade ? ` · ${t('for_trade')}` : ''}</td><td>${esc(r.year || '')}</td>
        <td>${esc(r.label || '')}${r.catalogNo ? '<br>' + esc(r.catalogNo) : ''}</td><td>${esc(r.condition)} / ${esc(r.sleeveGrade || r.condition)}</td>
        <td>${r.forSale && r.askPrice ? money(r.askPrice) : recValue(r) ? money(recValue(r)) : '—'}</td></tr>`).join('')}</tbody></table>
    </div>`;
  $('#pmode2').value = mode;
  $('#pmode2').onchange = (e) => { prefs.printMode = e.target.value; savePrefs(); renderPrint(); };
  $('#doprint').onclick = () => window.print();
}
function filteredForPrint(mode) {
  const by = (a, b) => surnameKey(a.artist).localeCompare(surnameKey(b.artist)) || (a.year || 0) - (b.year || 0);
  if (mode === 'sale') return owned().filter((r) => r.forSale || r.forTrade).sort(by);
  if (mode === 'wish') return RECORDS.filter((r) => r.status === 'wish').sort((a, b) => (b.priority || 0) - (a.priority || 0) || by(a, b));
  return owned().sort(by);
}

// ---------- Spotify screen ----------
function renderSpotify() {
  const me = JSON.parse(localStorage.getItem('sulco.spme') || 'null');
  const review = RECORDS.filter((r) => r.spotify?.state === 'review');
  const advanced = `
    <details class="card advanced" ${SP.clientId() ? '' : 'open'}>
      <summary>${t('adv_title')}</summary>
      <p class="muted">${t('adv_intro')}</p>
      <ol class="steps">
        <li>${t('step1')}</li><li>${t('step2')}</li>
        <li>${t('step3')}<br><code>${esc(SP.redirectUri())}</code>
          <button class="btn ghost small" id="copy" style="margin-top:8px">${t('copy')}</button></li>
        <li>${t('step4')}</li><li>${t('step5')}</li>
      </ol>
      <label class="field"><span>${t('client_id')}</span><input type="text" id="cid" value="${esc(prefs.clientId)}" placeholder="${BRAND.spotifyClientId ? esc(t('adv_default')) : ''}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
      <button class="btn secondary small" id="savecid" style="margin-top:10px">${t('save')}</button>
    </details>`;

  if (!SP.connected()) {
    const o = owned();
    view().innerHTML = `
      <section class="mirror-hero">
        <div class="mirror-art">${o.slice(0, 3).map((r) => coverHtml(r, { plain: true })).join('') || '<div class="vinyl spinning"><div class="label"></div></div>'}</div>
        <span class="eyebrow">Spotify</span>
        <h1>${t('mirror_title')}</h1>
        <p>${t('mirror_intro')}</p>
        <ul class="ticks"><li>${t('mirror_b1')}</li><li>${t('mirror_b2')}</li><li>${t('mirror_b3')}</li></ul>
        <button class="btn spotify block big" id="login" ${SP.clientId() ? '' : 'disabled'}>${t('connect_btn')}</button>
        <p><small>${t('mirror_premium')}</small></p>
      </section>
      ${advanced}`;
    $('#login').onclick = () => SP.login();
    wireAdvanced();
    return;
  }

  const metas = Object.entries(prefs.playlistMeta || {}).filter(([, m]) => m.count > 0)
    .sort((a, b) => (a[0] === 'all' ? -1 : b[0] === 'all' ? 1 : b[1].count - a[1].count));
  const pool = RECORDS.filter((r) => prefs.includeWish || r.status !== 'wish');
  const found = pool.filter(isMatched).length;
  view().innerHTML = `
    <span class="eyebrow">Spotify</span>
    <h1>${t('mirror_on_title')}</h1>
    <div class="card">
      <div class="row" style="justify-content:space-between">
        <div><b>${t('mirror_status', { a: found, b: pool.length })}</b><br>
          <small>${me ? t('connected_as', { n: esc(me.name) }) + ' · ' : ''}${prefs.lastSync ? t('last_sync', { d: new Date(prefs.lastSync).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) }) : t('never_synced')}</small></div>
        <button class="btn spotify small" id="syncnow">${t('sync_now')}</button>
      </div>
      <div id="pprog"></div>
    </div>

    ${metas.length ? `<h2>${t('your_playlists')}</h2><div class="results">${metas.map(([k, m]) => `
      <a class="result" href="https://open.spotify.com/playlist/${esc(m.id)}" target="_blank" rel="noopener">
        <div class="mosaic">${(m.covers || []).slice(0, 4).map((c) => `<img src="${esc(c)}" alt="">`).join('')}</div>
        <div><b>${esc(m.name)}</b><br><span class="muted">${t('pl_count', { n: m.count })}</span></div><span class="src sp">↗</span></a>`).join('')}</div>` : ''}

    ${review.length ? `<h2>${t('needs_you')}</h2><p class="muted">${t('needs_you_text')}</p><div class="results">${review.map((r) => `<a class="result" href="#/lp/${r.id}">${coverHtml(r, { plain: true })}
      <div><b>${esc(r.title)}</b><br><span class="muted">${esc(r.artist)}</span></div><span class="src">${t('review')}</span></a>`).join('')}</div>` : ''}

    <details class="card advanced" style="margin-top:26px">
      <summary>${t('pl_options')}</summary>
      <label class="switch"><span>${t('auto_mirror')}</span><input type="checkbox" id="automirror" ${prefs.autoMirror ? 'checked' : ''}></label>
      <label class="field" style="margin-top:12px"><span>${t('pl_what')}</span>
        <select id="pmode"><option value="full">${t('pl_full')}</option><option value="n">${t('pl_some')}</option></select></label>
      <label class="field" id="nwrap" style="margin-top:12px;${prefs.playlistMode === 'n' ? '' : 'display:none'}"><span>${t('pl_n')}</span>
        <input type="number" id="pn" min="1" max="10" value="${prefs.tracksPerAlbum}"></label>
      <label class="switch"><span>${t('pl_genre')}</span><input type="checkbox" id="bygenre" ${prefs.byGenre ? 'checked' : ''}></label>
      <label class="switch"><span>${t('pl_decade')}</span><input type="checkbox" id="bydecade" ${prefs.byDecade ? 'checked' : ''}></label>
      <label class="switch"><span>${t('pl_wish')}</span><input type="checkbox" id="incwish" ${prefs.includeWish ? 'checked' : ''}></label>
      <div class="row" style="margin-top:14px">
        <button class="btn ghost small" id="savelib">${t('lib_btn', { n: found })}</button>
        <button class="btn ghost small" id="logout">${t('disconnect')}</button>
      </div>
    </details>
    ${advanced}`;

  wireAdvanced();
  $('#pmode').value = prefs.playlistMode;
  const changed = () => { savePrefs(); scheduleMirror(1500); };
  $('#automirror').onchange = (e) => { prefs.autoMirror = e.target.checked; changed(); };
  $('#pmode').onchange = (e) => { prefs.playlistMode = e.target.value; $('#nwrap').style.display = e.target.value === 'n' ? '' : 'none'; changed(); };
  $('#pn').onchange = (e) => { prefs.tracksPerAlbum = Math.max(1, Math.min(10, +e.target.value || 3)); changed(); };
  $('#bygenre').onchange = (e) => { prefs.byGenre = e.target.checked; changed(); };
  $('#bydecade').onchange = (e) => { prefs.byDecade = e.target.checked; changed(); };
  $('#incwish').onchange = (e) => { prefs.includeWish = e.target.checked; changed(); };
  $('#logout').onclick = () => { SP.logout(); renderSpotify(); };
  $('#syncnow').onclick = async (e) => {
    e.target.disabled = true;
    await runMirror({ force: true, box: $('#pprog') });
    renderSpotify();
  };
  $('#savelib').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const uris = RECORDS.filter((r) => isMatched(r) && r.status !== 'wish').map((r) => r.spotify.uri || 'spotify:album:' + r.spotify.id);
      for (let i = 0; i < uris.length; i += 40) {
        await SP.api('/me/library?' + new URLSearchParams({ uris: uris.slice(i, i + 40).join(',') }), { method: 'PUT' });
      }
      toast(t('lib_done'));
    } catch (err) { toast(t('err', { m: err.message }), 5000); }
    e.target.disabled = false;
  };
}

function wireAdvanced() {
  $('#copy').onclick = () => navigator.clipboard.writeText(SP.redirectUri()).then(() => toast(t('copied')));
  $('#savecid').onclick = () => { prefs.clientId = $('#cid').value.trim(); savePrefs(); toast(t('saved')); renderSpotify(); };
}

// Builds the playlists that mirror the shelf: everything, plus one per style (and per decade).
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
  // playlists we made before whose shelf is now empty get emptied, not deleted
  for (const key of Object.keys(prefs.playlists)) {
    if (!groups.some((g) => g.key === key)) groups.push({ key, name: prefs.playlistMeta?.[key]?.name || key, recs: [] });
  }

  const set = (pct, msg) => { if (box) box.innerHTML = `<div class="progress"><div style="width:${pct}%"></div></div><small>${esc(msg)}</small>`; };
  for (let i = 0; i < pool.length; i++) {
    set(40 + (i / pool.length) * 30, t('pl_reading', { t: pool[i].title }));
    await albumTracks(pool[i]);
  }
  const tracksFor = (r) => (prefs.playlistMode === 'full' ? r.spotify.tracks : r.spotify.tracks.slice(0, prefs.tracksPerAlbum));
  prefs.playlistMeta = prefs.playlistMeta || {};

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    set(70 + (gi / groups.length) * 30, t('pl_updating', { t: g.name }));
    const uris = [...new Set(g.recs.flatMap(tracksFor))].slice(0, 10000);
    const desc = t('pl_desc', { n: g.recs.length, d: fmtDate(Date.now()) });
    let pid = prefs.playlists[g.key];
    if (!pid && !g.recs.length) continue;
    if (pid) {
      try { await SP.api(`/playlists/${pid}/items`, { method: 'PUT', body: JSON.stringify({ uris: uris.slice(0, 100) }) }); }
      catch (err) { if (err.status === 404 || err.status === 403) pid = null; else throw err; }
      if (pid) await SP.api(`/playlists/${pid}`, { method: 'PUT', body: JSON.stringify({ description: desc }) }).catch(() => {});
    }
    if (!pid) {
      if (!g.recs.length) { delete prefs.playlists[g.key]; delete prefs.playlistMeta[g.key]; continue; }
      const pl = await SP.api('/me/playlists', { method: 'POST', body: JSON.stringify({ name: g.name, description: desc, public: false }) });
      pid = pl.id; prefs.playlists[g.key] = pid;
      if (uris.length) await SP.api(`/playlists/${pid}/items`, { method: 'POST', body: JSON.stringify({ uris: uris.slice(0, 100) }) });
    }
    for (let i = 100; i < uris.length; i += 100) {
      await SP.api(`/playlists/${pid}/items`, { method: 'POST', body: JSON.stringify({ uris: uris.slice(i, i + 100) }) });
    }
    prefs.playlistMeta[g.key] = { id: pid, name: g.name, count: g.recs.length, tracks: uris.length,
      covers: g.recs.slice(0, 4).map((r) => r.photo ? r.spotify.image : (r.cover || r.spotify.image)).filter(Boolean) };
    savePrefs();
  }
  set(100, t('pl_ready', { n: Object.values(prefs.playlistMeta).filter((m) => m.count).length }));
}

// ---------- Library: the shelf as an online library ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function growthChart(recs) {
  if (new Set(recs.map((r) => new Date(r.addedAt || 0).toISOString().slice(0, 7))).size < 2) return '';
  const months = new Map();
  recs.forEach((r) => { const d = new Date(r.addedAt || Date.now()); const k = d.getFullYear() * 12 + d.getMonth(); months.set(k, (months.get(k) || 0) + 1); });
  const keys = [...months.keys()].sort((a, b) => a - b);
  const first = keys[0], last = Math.max(keys[keys.length - 1], first + 1);
  const pts = []; let total = 0;
  for (let k = first; k <= last; k++) { total += months.get(k) || 0; pts.push({ k, total }); }
  const W = 600, H = 150, P = 6, max = Math.max(...pts.map((p) => p.total));
  const x = (i) => P + (i / Math.max(1, pts.length - 1)) * (W - P * 2);
  const y = (v) => H - P - (v / max) * (H - P * 2 - 14);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.total).toFixed(1)}`).join('');
  const area = `${line}L${x(pts.length - 1).toFixed(1)},${H - P}L${x(0).toFixed(1)},${H - P}Z`;
  const label = (k) => new Date(Math.floor(k / 12), k % 12, 1).toLocaleDateString(locale(), { month: 'short', year: 'numeric' });
  const data = JSON.stringify(pts.map((p, i) => [x(i), y(p.total), label(p.k), p.total]));
  return `<figure class="growth" data-pts='${esc(data)}'>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(t('growth_aria', { n: max }))}">
      <line x1="${P}" x2="${W - P}" y1="${H - P}" y2="${H - P}" class="axis"/>
      <path d="${area}" class="area"/><path d="${line}" class="line"/>
      <line class="cross" x1="0" x2="0" y1="${P}" y2="${H - P}" visibility="hidden"/>
      <circle class="dotm" r="5" visibility="hidden"/>
    </svg>
    <figcaption><span>${esc(label(first))}</span><b class="tip">${t('growth_now', { n: max })}</b><span>${esc(label(last))}</span></figcaption>
  </figure>`;
}
function wireGrowth() {
  const fig = $('.growth'); if (!fig) return;
  const pts = JSON.parse(fig.dataset.pts), svg = $('svg', fig), tip = $('.tip', fig), cross = $('.cross', fig), dot = $('.dotm', fig);
  const def = tip.textContent;
  const move = (e) => {
    const r = svg.getBoundingClientRect(); const vx = ((e.clientX - r.left) / r.width) * 600;
    let best = pts[0]; pts.forEach((p) => { if (Math.abs(p[0] - vx) < Math.abs(best[0] - vx)) best = p; });
    cross.setAttribute('x1', best[0]); cross.setAttribute('x2', best[0]); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', best[0]); dot.setAttribute('cy', best[1]); dot.setAttribute('visibility', 'visible');
    tip.textContent = `${best[2]}: ${t('growth_now', { n: best[3] })}`;
  };
  const leave = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.textContent = def; };
  svg.addEventListener('pointermove', move); svg.addEventListener('pointerdown', move); svg.addEventListener('pointerleave', leave);
}

function renderMore() {
  const o = owned();
  const ms = o.reduce((a, r) => a + (r.spotify?.trackList || []).reduce((b, tr) => b + (tr.ms || 0), 0), 0);
  const valued = o.filter((r) => recValue(r) > 0);
  const value = valued.reduce((a, r) => a + recValue(r), 0);
  const plays = RECORDS.flatMap((r) => (r.plays || []).map((ts) => ({ r, ts }))).sort((a, b) => b.ts - a.ts).slice(0, 8);
  const forgotten = [...o].sort((a, b) => ((a.plays || []).slice(-1)[0] || a.addedAt || 0) - ((b.plays || []).slice(-1)[0] || b.addedAt || 0)).slice(0, 8);
  const selling = o.filter((r) => r.forSale || r.forTrade);
  const common = peopleIndex().filter((p) => p.recs.length > 1).slice(0, 8);
  const folders = allFolders();
  const paid = o.reduce((a, r) => a + (+r.pricePaid || 0), 0);
  const styles = new Map(); o.forEach((r) => { const k = r.genre || t('no_genre'); if (!styles.has(k)) styles.set(k, []); styles.get(k).push(r); });
  const styleRows = [...styles].sort((a, b) => b[1].length - a[1].length);
  const count = (fn) => { const m = new Map(); o.forEach((r) => { const k = fn(r); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m].sort((a, b) => b[1] - a[1]); };
  const bars = (rows) => { const max = Math.max(1, ...rows.map((x) => x[1])); return rows.slice(0, 8).map(([k, v]) => `<div class="bar"><span>${esc(k)}</span><div class="b" style="width:${(v / max) * 100}%"></div><span class="mono">${v}</span></div>`).join('') || `<p class="muted">${t('no_data')}</p>`; };
  const decades = count((r) => decadeOf(r.year)).sort((a, b) => a[0] - b[0]).map(([d, v]) => [decadeLabel(d), v]);
  const plFor = (style) => prefs.playlistMeta?.['g:' + norm(style)];

  view().innerHTML = `
    <span class="eyebrow">${t('lib_eyebrow')}</span>
    <h1>${t('lib_h1')}</h1>
    <div class="tiles">
      <div class="tile"><b>${o.length}</b><span>${t('st_records')}</span></div>
      <div class="tile"><b>${new Set(o.map((r) => norm(r.artist))).size}</b><span>${t('artists')}</span></div>
      <div class="tile"><b>${ms ? Math.round(ms / 36e5 * 10) / 10 : '—'}</b><span>${t('hours')}</span></div>
      <div class="tile value"><b>${valued.length ? money(value) : '—'}</b><span>${t('est_value')}</span>
        <small>${valued.length ? t('valued_of', { a: valued.length, b: o.length }) : t('value_hint')}</small></div>
    </div>
    ${paid ? `<p class="muted"><small>${t('paid_total', { v: money(paid) })}</small></p>` : ''}
    ${growthChart(o) ? `<h2>${t('growth')}</h2>${growthChart(o)}` : ''}

    <h2>${t('shelves')}</h2>
    ${styleRows.map(([style, recs]) => `<div class="style-row">
      <div class="section-head" style="margin:18px 0 8px"><h3>${esc(style)} <span class="eyebrow">· ${recs.length}</span></h3>
        ${plFor(style) ? `<a class="eyebrow sp-link" href="https://open.spotify.com/playlist/${esc(plFor(style).id)}" target="_blank" rel="noopener">♫ ${t('on_spotify')}</a>` : ''}</div>
      <div class="gallery mini">${recs.map((r) => `<a href="#/lp/${r.id}">${coverHtml(r, { plain: true })}</a>`).join('')}</div></div>`).join('') || `<p class="muted">${t('no_data')}</p>`}

    <h2>${t('diary')}</h2>
    ${plays.length ? `<ul class="diary">${plays.map(({ r, ts }) => `<li><a href="#/lp/${r.id}">${coverHtml(r, { plain: true })}<div><b>${esc(r.title)}</b><span>${esc(r.artist)}</span></div><time>${new Date(ts).toLocaleDateString(locale(), { month: 'short', day: 'numeric' })}</time></a></li>`).join('')}</ul>` : `<p class="muted">${t('diary_empty')}</p>`}
    ${o.length > 3 ? `<div class="section-head" style="margin-top:20px"><h3>${t('forgotten')}</h3></div><p class="muted" style="margin-top:-6px">${t('forgotten_text')}</p>
      <div class="gallery mini">${forgotten.map((r) => `<a href="#/lp/${r.id}">${coverHtml(r, { plain: true })}</a>`).join('')}</div>` : ''}

    <div class="section-head"><h2>${t('musicians_common')}</h2><a class="eyebrow" href="#/people">${t('see_all')} ›</a></div>
    ${common.length ? `<div class="people">${common.map((p) => `<a href="#/person/${esc(p.id)}" class="person"><b>${esc(p.name)}</b><span>${esc([...p.roles].slice(0, 2).join(', '))}</span><em>${t('on_n_records', { n: p.recs.length })}</em></a>`).join('')}</div>` : `<p class="muted">${t('musicians_loading')}</p>`}

    <div class="section-head"><h2>${t('dives_title')}</h2><a class="eyebrow" href="#/dives">${t('see_all')} ›</a></div>
    <div class="chips">${Object.entries(DIVES).map(([k, d]) => `<a class="chip dive-chip" href="#/dive/${k}">${esc(d.name)}</a>`).join('')}</div>

    <h2>${t('for_sale_trade')}</h2>
    ${selling.length ? `<div class="results">${selling.map((r) => `<a class="result" href="#/lp/${r.id}">${coverHtml(r, { plain: true })}<div><b>${esc(r.title)}</b><br><span class="muted">${esc(r.artist)} · ${esc(r.condition)}/${esc(r.sleeveGrade || r.condition)}</span></div>
      <span class="src">${[r.forSale && (r.askPrice ? money(r.askPrice) : t('for_sale')), r.forTrade && t('for_trade')].filter(Boolean).join(' · ')}</span></a>`).join('')}</div>
      <div class="row" style="margin-top:12px"><button class="btn secondary small" id="sharesale">${t('share_list')}</button><a class="btn ghost small" href="#/print" id="printsale">${t('inv_pdf')}</a></div>` : `<p class="muted">${t('sale_empty')}</p>`}

    <h2>${t('inventory')}</h2>
    <p class="muted">${t('inv_text')}</p>
    <a class="btn secondary" href="#/print">${t('inv_pdf')}</a>

    ${folders.length ? `<h2>${t('f_folders')}</h2><div class="chips">${folders.map((f) => `<span class="chip">📁 ${esc(f)} <button class="xbtn" data-delfolder="${esc(f)}" aria-label="${t('delete')}">×</button></span>`).join('')}</div>` : ''}

    <h2>${t('decades')}</h2><div class="bars">${bars(decades)}</div>
    <h2>${t('top_artists')}</h2><div class="bars">${bars(count((r) => r.artist))}</div>

    <h2>${t('install')}</h2>
    <div class="card">${isStandalone() ? `<p style="margin:0">${t('installed')}</p>` : `
      <p style="margin-top:0">${t('install_ios')}</p><p>${t('install_android')}</p>
      ${!isIOS() ? `<button class="btn" id="install" ${installEvt ? '' : 'disabled'}>${t('install_btn')}</button>` : ''}`}
    </div>

    <h2>${t('settings')}</h2>
    <div class="grid2">
      <label class="field"><span>${t('language')}</span><select id="lang">
        ${Object.entries(window.LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
        <option value="auto">${t('lang_auto')}</option></select></label>
      <label class="field"><span>${t('currency')}</span><select id="cur">${CURRENCIES.map((c) => `<option>${c}</option>`).join('')}</select></label>
    </div>
    <label class="switch"><span>${t('sound')}</span><input type="checkbox" id="sound" ${prefs.sound ? 'checked' : ''}></label>

    <h2>${t('backup')}</h2>
    <p class="muted">${t('backup_note')}</p>
    <div class="row">
      <button class="btn secondary" id="exp">${t('export')}</button>
      <label class="btn secondary">${t('import')}<input type="file" accept="application/json,.json" id="imp" hidden></label>
      <button class="btn ghost" id="csv">${t('export_csv')}</button>
    </div>
    <p style="margin-top:28px"><small>${esc(BRAND.name)} · ${t('about')}</small></p>`;
  wireGrowth();
  if ($('#printsale')) $('#printsale').onclick = () => { prefs.printMode = 'sale'; savePrefs(); };
  if ($('#sharesale')) $('#sharesale').onclick = async () => {
    const text = t('share_head', { app: BRAND.name }) + '\n' + selling.map((r) => `• ${r.artist} – ${r.title}${r.year ? ' (' + r.year + ')' : ''} · ${r.condition}/${r.sleeveGrade || r.condition}${r.forSale && r.askPrice ? ' · ' + money(r.askPrice) : ''}${r.forTrade ? ' · ' + t('for_trade') : ''}`).join('\n');
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { /* cancelled */ } }
    await navigator.clipboard.writeText(text); toast(t('copied'));
  };
  $$('[data-delfolder]').forEach((b) => { b.onclick = async () => {
    const f = b.dataset.delfolder;
    for (const r of RECORDS.filter((x) => (x.folders || []).includes(f))) { r.folders = r.folders.filter((x) => x !== f); await saveRecord(r); }
    if (prefs.genre === '📁 ' + f) { prefs.genre = ''; savePrefs(); }
    renderMore();
  }; });
  $('#lang').value = prefs.lang;
  $('#cur').value = currency();
  $('#lang').onchange = (e) => { prefs.lang = e.target.value; savePrefs(); applyChrome(); renderMore(); };
  $('#cur').onchange = (e) => { prefs.currency = e.target.value; savePrefs(); renderMore(); };
  $('#sound').onchange = (e) => { prefs.sound = e.target.checked; savePrefs(); if (prefs.sound) crackle(); };
  if ($('#install')) $('#install').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; renderMore(); };
  $('#exp').onclick = () => download(`${BRAND.name.toLowerCase()}-backup-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ app: 'longplayers', version: 3, exportedAt: new Date().toISOString(), records: RECORDS }, null, 1), 'application/json');
  $('#csv').onclick = () => {
    const cols = ['artist', 'title', 'year', 'genre', 'label', 'catalogNo', 'barcode', 'condition', 'status', 'pricePaid', 'value', 'notes'];
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const lines = [cols.concat('currency', 'spotify').join(','), ...RECORDS.map((r) => cols.map((c) => q(r[c])).concat(q(currency()), q(isMatched(r) ? r.spotify.url : '')).join(','))];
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
      scheduleMirror(); enrichPending();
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
  let justLoggedIn = false;
  try { justLoggedIn = await SP.handleRedirect(); } catch (e) { toast(t('login_bad')); }
  window.addEventListener('hashchange', () => { draft = null; route(); });
  route();
  if (justLoggedIn && SP.connected()) { prefs.mirrorDirty = true; runMirror({ force: true, box: $('#pprog') }).then(() => { if (location.hash === '#/spotify') renderSpotify(); }); }
  else if (prefs.mirrorDirty) scheduleMirror(2000);
  setTimeout(enrichPending, 1500);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
