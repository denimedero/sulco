# Sulco · vinyl shelf

Live: https://denimedero.github.io/sulco/

A web app (PWA) to catalog vinyl LPs, read their sleeves and inserts, and turn the shelf into Spotify playlists.
Installs on iPhone/iPad (Safari › Share › Add to Home Screen) and Android (Chrome › Install app).
English by default; Portuguese is picked automatically on Portuguese devices (or in Collection › Settings).

## Features
- **Shelf**: "on the turntable today" pick, a crate you flip through with a swipe, grid/list shelf with search, genre filters, collection and wishlist.
- **Add**: search by name (MusicBrainz, and Spotify when connected), by barcode number, or manually; photograph your cover.
- **Record page**: the record slides out of its sleeve (tap to spin at 33⅓ rpm, with optional needle crackle), tracklist split into sides A/B, liner notes, and a gallery of the back cover, inner sleeve, inserts and labels: photograph yours or pull scans from the Cover Art Archive, then read them full screen with pinch-zoom.
- **Spotify**: auto-matches each LP (asks you when unsure), creates/refreshes private playlists (whole collection, per genre, per decade), saves albums to your Library.
- **Collection**: stats, language, install, backup (JSON) and CSV export.

Data stays on the device (IndexedDB).

## Rename the app
Edit `config.js`, plus `name`/`short_name` in `manifest.webmanifest` and `apple-mobile-web-app-title` in `index.html`.

## Translate
`i18n.js` holds every interface string. Copy the `en` block, translate it and register the language in `LANGS`.

## Connect Spotify (once)
1. Open https://developer.spotify.com/dashboard with a Spotify Premium account (required for personal-tier apps since Feb 2026).
2. **Create app**, add the app address as a Redirect URI (e.g. `https://denimedero.github.io/sulco/`), tick **Web API**.
3. Paste the **Client ID** into the app's Spotify tab and log in.
Personal-tier apps allow up to 5 Spotify accounts; add other users under *User Management* in the dashboard.

## Run locally
`python3 -m http.server 8765` in this folder, then open `http://127.0.0.1:8765/`.
