/* Fan shelf: records stand edge-on like LPs on a shelf (a sleeve is ~3 mm thick for 31 cm tall,
   so from the side you only see a sliver of the cover). Drag, scroll or use the arrow keys and the
   records around your finger open up in a fan; the one in focus turns almost to face you.
   Title and artist are shown once, large, outside the records.
   window.Fan(el, items, { onOpen(item), onFocus(item) }) — items: [{ id, src, title, artist, meta }] */
(function () {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  window.Fan = function (el, items, opts = {}) {
    el.classList.add('fan');
    el.innerHTML = `<div class="fan-stage" tabindex="0" aria-label="Shelf">${items.map((it, i) => `
      <button class="fan-rec" data-i="${i}" aria-label="${esc(it.title)} · ${esc(it.artist)}">
        ${it.src ? `<img src="${esc(it.src)}" alt="" loading="${i < 30 ? 'eager' : 'lazy'}" draggable="false" onerror="this.remove()">` : ''}
        <span class="fan-ph"><b>${esc(it.title)}</b><i>${esc(it.artist)}</i></span></button>`).join('')}
      </div>
      <div class="fan-info" aria-live="polite"><h3></h3><p></p><span></span></div>
      <input class="fan-range" type="range" min="0" max="${Math.max(0, items.length - 1)}" step="0.01" value="0" aria-label="Browse">`;
    const stage = el.querySelector('.fan-stage');
    const recs = [...el.querySelectorAll('.fan-rec')];
    const info = el.querySelector('.fan-info');
    const range = el.querySelector('.fan-range');
    let pos = Math.min(opts.start || 0, items.length - 1), target = pos, raf = 0, shown = -1;

    const layout = () => {
      const W = recs[0]?.offsetWidth || 260;
      const open = W * 0.62;      // distance from the focused record to the first neighbour
      const edge = Math.max(5, W * 0.028); // what's left of a record seen edge-on
      recs.forEach((r, i) => {
        const d = i - pos, a = Math.abs(d);
        if (a > 40) { r.style.visibility = 'hidden'; return; }
        r.style.visibility = '';
        const t = Math.min(a, 1);
        const x = a < 1 ? d * open : Math.sign(d) * (open + (a - 1) * edge);
        const rot = -Math.sign(d) * t * 80;
        const z = -t * 140 - Math.max(0, a - 1) * 2;
        r.style.transform = `translateX(${x}px) translateZ(${z}px) rotateY(${rot}deg)`;
        r.style.zIndex = String(1000 - Math.round(a * 10));
        r.style.setProperty('--shade', (t * 0.55 + Math.min(Math.max(a - 1, 0) * 0.01, 0.15)).toFixed(3));
      });
      const f = clamp(Math.round(pos), 0, items.length - 1);
      if (f !== shown && items[f]) {
        shown = f;
        info.querySelector('h3').textContent = items[f].title;
        info.querySelector('p').textContent = items[f].artist;
        info.querySelector('span').textContent = items[f].meta || '';
        recs.forEach((r, i) => r.classList.toggle('focus', i === f));
        opts.onFocus?.(items[f]);
      }
      range.value = pos;
    };
    const tick = () => {
      pos += (target - pos) * 0.18;
      if (Math.abs(target - pos) < 0.002) pos = target;
      layout();
      raf = pos !== target ? requestAnimationFrame(tick) : 0;
    };
    const go = (v, snap = true) => {
      target = clamp(snap ? Math.round(v) : v, 0, items.length - 1);
      if (!raf) raf = requestAnimationFrame(tick);
    };

    // drag with finger or mouse
    let dragX = null, dragPos = 0, moved = 0;
    stage.addEventListener('pointerdown', (e) => { dragX = e.clientX; dragPos = target; moved = 0; stage.setPointerCapture(e.pointerId); });
    stage.addEventListener('pointermove', (e) => {
      if (dragX == null) return;
      const dx = e.clientX - dragX; moved = Math.max(moved, Math.abs(dx));
      const W = recs[0]?.offsetWidth || 260;
      go(dragPos - dx / (W * 0.18), false);
    });
    const end = () => { if (dragX == null) return; dragX = null; go(target); };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    // a tap: focus that record, or open it if it already is in focus
    stage.addEventListener('click', (e) => {
      if (moved > 6) return;
      const b = e.target.closest('.fan-rec'); if (!b) return;
      const i = +b.dataset.i;
      if (i === Math.round(pos)) opts.onOpen?.(items[i]); else go(i);
    });
    // wheel / trackpad
    let wheelT = 0;
    stage.addEventListener('wheel', (e) => {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return; e.preventDefault();
      go(target + d / 60, false);
      clearTimeout(wheelT); wheelT = setTimeout(() => go(target), 140);
    }, { passive: false });
    stage.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { go(target + 1); e.preventDefault(); }
      if (e.key === 'ArrowLeft') { go(target - 1); e.preventDefault(); }
      if (e.key === 'Enter') opts.onOpen?.(items[Math.round(pos)]);
    });
    range.addEventListener('input', () => go(+range.value, false));
    range.addEventListener('change', () => go(+range.value));
    window.addEventListener('resize', layout);
    layout();
    return { go, get index() { return Math.round(pos); } };
  };
})();
