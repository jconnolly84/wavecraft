// The tracks area: ruler, track headers, waveform lanes, selection, clip moving/trimming/fades,
// zoom and scrolling.

import { Doc, Track, Clip, clipEnd, placeOver } from './model';
import { getAsset, range } from './assets';
import { h, $, fmtTime, clamp, ICONS } from './util';

export const HEAD = 236;
const TRACK_H = 116;
const STRIP = 18;

type Drag =
  | { kind: 'select'; anchor: number; anchorTrack: number; moved: boolean; x0: number }
  | { kind: 'move'; clip: Clip; from: Track; to: Track; dx: number; orig: number; moved: boolean; x0: number }
  | { kind: 'trimL' | 'trimR' | 'fadeIn' | 'fadeOut'; clip: Clip; track: Track; moved: boolean }
  | { kind: 'ruler'; anchor: number; moved: boolean; x0: number }
  | { kind: 'thumb'; x0: number; start0: number };

export type MenuItem = { label: string; run: () => void; disabled?: boolean; danger?: boolean } | '-';
export function popupMenu(x: number, y: number, items: MenuItem[]) {
  document.querySelector('.popmenu')?.remove();
  const m = h('div', { class: 'popmenu', role: 'menu' },
    items.map(it => it === '-' ? h('hr') : h('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', disabled: it.disabled, onclick: () => { m.remove(); it.run(); } }, it.label)));
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  const close = (e: Event) => { if (!m.contains(e.target as Node)) { m.remove(); removeEventListener('pointerdown', close, true); removeEventListener('keydown', esc, true); } };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { m.remove(); removeEventListener('pointerdown', close, true); removeEventListener('keydown', esc, true); } };
  setTimeout(() => { addEventListener('pointerdown', close, true); addEventListener('keydown', esc, true); });
  (m.querySelector('button:not([disabled])') as HTMLElement)?.focus();
}

export class Timeline {
  view = { start: 0, pps: 60 };
  snap = true;
  playhead = 0;
  rec: { track: string; start: number; sr: number; peaks: number[]; len: number } | null = null;
  private drag: Drag | null = null;
  private rows = new Map<string, { row: HTMLElement; head: HTMLElement; canvas: HTMLCanvasElement }>();
  private order = '';
  private raf = 0;
  private ruler: HTMLCanvasElement;
  private list: HTMLElement;
  private ph: HTMLElement;
  private thumb: HTMLElement;
  private bar: HTMLElement;
  // Called by the UI.
  onTrackMenu: (t: Track, x: number, y: number) => void = () => {};
  onClipMenu: (t: Track, c: Clip, at: number, x: number, y: number) => void = () => {};
  onLaneMenu: (t: Track, at: number, x: number, y: number) => void = () => {};
  onSeek: (t: number) => void = () => {};
  onMix: (t: Track) => void = () => {};
  onEmptyClick: () => void = () => {};

  constructor(private doc: Doc, root: HTMLElement) {
    root.append(
      h('div', { class: 'ruler-row' },
        h('div', { class: 'corner' }, h('button', { type: 'button', id: 'add-track', class: 'ghost', title: 'Add an empty track', html: `${ICONS.plus}<span>Add track</span>` })),
        (this.ruler = h('canvas', { class: 'ruler', 'aria-label': 'Timeline ruler: click to move the play position, drag to select' }))),
      (this.list = h('div', { class: 'tracklist' })),
      h('div', { class: 'hbar-row' }, h('div', { class: 'hbar-pad' }), (this.bar = h('div', { class: 'hbar', title: 'Scroll along the timeline' }, (this.thumb = h('div', { class: 'thumb' }))))),
      (this.ph = h('div', { class: 'playhead', 'aria-hidden': 'true' })),
    );
    new ResizeObserver(() => this.redraw()).observe(root);
    this.list.addEventListener('scroll', () => this.redraw());
    root.addEventListener('wheel', e => this.wheel(e), { passive: false });
    this.ruler.addEventListener('pointerdown', e => this.rulerDown(e));
    this.thumb.addEventListener('pointerdown', e => { e.preventDefault(); this.thumb.setPointerCapture(e.pointerId); this.drag = { kind: 'thumb', x0: e.clientX, start0: this.view.start }; });
    this.thumb.addEventListener('pointermove', e => this.move(e));
    this.thumb.addEventListener('pointerup', () => { this.drag = null; });
    this.bar.addEventListener('pointerdown', e => { if (e.target !== this.bar) return; const f = e.offsetX / this.bar.clientWidth; this.view.start = Math.max(0, f * this.total() - this.span() / 2); this.redraw(); });
    this.ruler.addEventListener('pointermove', e => this.move(e));
    this.ruler.addEventListener('pointerup', e => this.up(e));
    doc.on(() => this.render());
  }

  // ---- geometry ----
  get laneW() { return Math.max(50, this.list.clientWidth - HEAD); }
  span() { return this.laneW / this.view.pps; }
  total() { return Math.max(this.doc.length * 1.15 + 5, this.view.start + this.span(), 30); }
  tx(t: number) { return (t - this.view.start) * this.view.pps; }
  xt(x: number) { return this.view.start + x / this.view.pps; }

  // ---- zoom and scroll ----
  zoomBy(f: number, around?: number) {
    const at = around ?? (this.playhead >= this.view.start && this.playhead <= this.view.start + this.span() ? this.playhead : this.view.start + this.span() / 2);
    const x = this.tx(at);
    this.view.pps = clamp(this.view.pps * f, 0.5, 20000);
    this.view.start = Math.max(0, at - x / this.view.pps);
    this.redraw();
  }
  fit() {
    const len = Math.max(this.doc.length, 10);
    this.view.pps = clamp((this.laneW - 20) / len, 0.5, 20000);
    this.view.start = 0;
    this.redraw();
  }
  zoomToSel() {
    const { t0, t1 } = this.doc.sel;
    if (t1 - t0 < 1e-3) return this.fit();
    this.view.pps = clamp((this.laneW * 0.9) / (t1 - t0), 0.5, 20000);
    this.view.start = Math.max(0, t0 - (t1 - t0) * 0.05);
    this.redraw();
  }
  /** Keep the playhead on screen while playing (turn the page). */
  follow(t: number) {
    this.playhead = t;
    const s = this.span();
    if (t > this.view.start + s * 0.97 || t < this.view.start) { this.view.start = Math.max(0, t - s * 0.05); this.redraw(); }
    else this.placePlayhead();
  }
  private wheel(e: WheelEvent) {
    if ((e.target as HTMLElement).closest('.head')) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const r = this.ruler.getBoundingClientRect();
      this.zoomBy(e.deltaY < 0 ? 1.25 : 0.8, this.xt(e.clientX - r.left));
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      e.preventDefault();
      const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
      this.view.start = Math.max(0, this.view.start + d / this.view.pps);
      this.redraw();
    }
  }

  // ---- building rows ----
  render() {
    const p = this.doc.project;
    const order = p.tracks.map(t => t.id).join(',');
    if (order !== this.order) {
      this.order = order;
      for (const [id, r] of this.rows) if (!p.tracks.find(t => t.id === id)) { r.row.remove(); this.rows.delete(id); }
      this.list.querySelector('.empty-hint')?.remove();
      for (const t of p.tracks) {
        let r = this.rows.get(t.id);
        if (!r) r = this.makeRow(t);
        this.list.append(r.row); // keeps the order
      }
      if (!p.tracks.length) this.list.append(h('div', { class: 'empty-hint' }, h('div', { html: ICONS.mic }), h('strong', {}, 'Press Record to record your voice'), h('span', {}, 'or drag a sound file (MP3, WAV, M4A, or a video) here, or click Import.')));
    }
    for (const t of p.tracks) this.updateHead(t);
    this.redraw();
  }
  private makeRow(t: Track) {
    const canvas = h('canvas', { class: 'lane-canvas' });
    const head = h('div', { class: 'head', tabindex: '0', 'aria-label': `Track ${t.name}` });
    const row = h('div', { class: 'trk', 'data-id': t.id, style: `height:${TRACK_H}px` }, head, h('div', { class: 'lane' }, canvas));
    const r = { row, head, canvas };
    this.rows.set(t.id, r);
    // Header controls.
    const name = h('input', { class: 'tname', value: t.name, 'aria-label': 'Track name', title: 'Track name: click to change it' }) as HTMLInputElement;
    name.addEventListener('change', () => { const tr = this.doc.track(t.id); if (tr) { tr.name = name.value.trim() || tr.name; this.doc.commit('rename'); } });
    name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); });
    const mute = h('button', { type: 'button', class: 'mini mute', title: 'Mute: silence this track', 'aria-pressed': 'false' }, 'Mute');
    const solo = h('button', { type: 'button', class: 'mini solo', title: 'Solo: hear only this track (and other solo tracks)', 'aria-pressed': 'false' }, 'Solo');
    mute.onclick = e => { e.stopPropagation(); const tr = this.doc.track(t.id)!; tr.mute = !tr.mute; this.onMix(tr); this.doc.commit('mix'); };
    solo.onclick = e => { e.stopPropagation(); const tr = this.doc.track(t.id)!; tr.solo = !tr.solo; this.onMix(tr); this.doc.commit('mix'); };
    const vol = h('input', { type: 'range', min: '-36', max: '12', step: '0.5', class: 'vol', 'aria-label': 'Track volume' }) as HTMLInputElement;
    const volOut = h('output', { class: 'volout' });
    vol.oninput = () => { const tr = this.doc.track(t.id)!; tr.gain = +vol.value; volOut.textContent = dbText(tr.gain); this.onMix(tr); };
    vol.onchange = () => this.doc.commit('mix');
    vol.ondblclick = () => { const tr = this.doc.track(t.id)!; tr.gain = 0; this.onMix(tr); this.doc.commit('mix'); };
    const pan = h('input', { type: 'range', min: '-1', max: '1', step: '0.05', class: 'pan', 'aria-label': 'Left/right balance (pan)', title: 'Left / right: double-click for the middle' }) as HTMLInputElement;
    pan.oninput = () => { const tr = this.doc.track(t.id)!; tr.pan = +pan.value; this.onMix(tr); };
    pan.onchange = () => this.doc.commit('mix');
    pan.ondblclick = () => { const tr = this.doc.track(t.id)!; tr.pan = 0; this.onMix(tr); this.doc.commit('mix'); };
    const more = h('button', { type: 'button', class: 'icon-btn tmore', title: 'More for this track', 'aria-label': 'Track menu', html: ICONS.more });
    more.onclick = e => { e.stopPropagation(); const b = more.getBoundingClientRect(); this.onTrackMenu(this.doc.track(t.id)!, b.left, b.bottom + 4); };
    const sw = h('button', { type: 'button', class: 'swatch', title: 'Change the colour', 'aria-label': 'Track colour' });
    sw.onclick = e => { e.stopPropagation(); const tr = this.doc.track(t.id)!; const C = ['#2dd4bf', '#a78bfa', '#f59e0b', '#f472b6', '#60a5fa', '#a3e635', '#fb7185', '#facc15']; tr.colour = C[(C.indexOf(tr.colour) + 1) % C.length]; this.doc.commit('colour'); };
    head.append(
      h('div', { class: 'hrow' }, sw, name, more),
      h('div', { class: 'hrow' }, mute, solo, h('span', { class: 'panlab', title: 'Left' }, 'L'), pan, h('span', { class: 'panlab', title: 'Right' }, 'R')),
      h('div', { class: 'hrow' }, h('span', { class: 'vlab' }, 'Volume'), vol, volOut),
    );
    (head as any)._c = { name, mute, solo, vol, volOut, pan, sw };
    head.addEventListener('pointerdown', e => {
      if ((e.target as HTMLElement).closest('input,button')) return;
      const ids = this.doc.sel.tracks;
      if (e.ctrlKey || e.metaKey) this.doc.setSel(this.doc.sel.t0, this.doc.sel.t1, ids.includes(t.id) ? ids.filter(x => x !== t.id) : [...ids, t.id]);
      else if (e.shiftKey && ids.length) {
        const all = this.doc.project.tracks.map(x => x.id), a = all.indexOf(ids[0]), b = all.indexOf(t.id);
        this.doc.setSel(this.doc.sel.t0, this.doc.sel.t1, all.slice(Math.min(a, b), Math.max(a, b) + 1));
      } else this.doc.setSel(this.doc.sel.t0, this.doc.sel.t1, [t.id]);
    });
    head.addEventListener('contextmenu', e => { e.preventDefault(); this.onTrackMenu(this.doc.track(t.id)!, e.clientX, e.clientY); });
    canvas.addEventListener('pointerdown', e => this.down(e, t.id));
    canvas.addEventListener('pointermove', e => this.move(e, t.id));
    canvas.addEventListener('pointerup', e => this.up(e));
    canvas.addEventListener('dblclick', e => this.dbl(e, t.id));
    canvas.addEventListener('contextmenu', e => this.ctx(e, t.id));
    return r;
  }
  private updateHead(t: Track) {
    const r = this.rows.get(t.id); if (!r) return;
    const c = (r.head as any)._c;
    if (document.activeElement !== c.name) c.name.value = t.name;
    c.mute.setAttribute('aria-pressed', String(t.mute)); c.solo.setAttribute('aria-pressed', String(t.solo));
    c.vol.value = String(t.gain); c.volOut.textContent = dbText(t.gain); c.pan.value = String(t.pan);
    r.row.style.setProperty('--c', t.colour);
    r.row.classList.toggle('selected', this.doc.sel.tracks.includes(t.id));
    r.row.classList.toggle('muted', t.mute || (this.doc.project.tracks.some(x => x.solo) && !t.solo));
  }

  // ---- drawing ----
  redraw() { if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.drawAll(); }); }
  private drawAll() {
    this.drawRuler();
    for (const t of this.doc.project.tracks) { this.updateHead(t); this.drawLane(t); }
    this.placePlayhead();
    const tot = this.total(), w = this.bar.clientWidth;
    this.thumb.style.width = `${Math.max(30, (w * this.span()) / tot)}px`;
    this.thumb.style.left = `${(w * this.view.start) / tot}px`;
  }
  placePlayhead() {
    const x = this.tx(this.playhead);
    const visible = x >= 0 && x <= this.laneW;
    this.ph.style.display = visible ? '' : 'none';
    this.ph.style.transform = `translateX(${HEAD + x}px)`;
  }
  private fitCanvas(c: HTMLCanvasElement, w: number, hgt: number) {
    const d = devicePixelRatio || 1;
    if (c.width !== Math.round(w * d) || c.height !== Math.round(hgt * d)) { c.width = Math.round(w * d); c.height = Math.round(hgt * d); c.style.width = `${w}px`; c.style.height = `${hgt}px`; }
    const x = c.getContext('2d')!; x.setTransform(d, 0, 0, d, 0, 0); return x;
  }
  private step() {
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    return steps.find(s => s * this.view.pps >= 80) || 1200;
  }
  private drawRuler() {
    const w = this.laneW, H = 30, x = this.fitCanvas(this.ruler, w, H);
    x.fillStyle = '#10141b'; x.fillRect(0, 0, w, H);
    const { t0, t1 } = this.doc.sel;
    if (t1 > t0) { x.fillStyle = 'rgba(96,165,250,.25)'; x.fillRect(this.tx(t0), 0, this.tx(t1) - this.tx(t0), H); }
    const st = this.step(), minor = st / 5, s0 = Math.floor(this.view.start / minor) * minor;
    x.strokeStyle = '#3a4352'; x.fillStyle = '#9aa6b8'; x.font = '11px system-ui, sans-serif'; x.textBaseline = 'top';
    x.beginPath();
    for (let t = s0; t < this.view.start + this.span() + minor; t += minor) {
      const px = Math.round(this.tx(t)) + 0.5;
      const major = Math.abs(t / st - Math.round(t / st)) < 1e-6;
      x.moveTo(px, major ? 14 : 22); x.lineTo(px, H);
      if (major && t >= -1e-9) x.fillText(fmtTime(Math.max(0, t), st < 0.1 ? 2 : st < 1 ? 1 : 0), px + 4, 3);
    }
    x.stroke();
    // Cursor marker.
    if (t1 - t0 < 1e-4) { const px = this.tx(t0); x.fillStyle = '#e5e7eb'; x.beginPath(); x.moveTo(px - 5, H - 8); x.lineTo(px + 5, H - 8); x.lineTo(px, H); x.fill(); }
  }
  private drawLane(t: Track) {
    const r = this.rows.get(t.id); if (!r) return;
    const w = this.laneW, H = TRACK_H, x = this.fitCanvas(r.canvas, w, H);
    const sel = this.doc.sel.tracks.includes(t.id);
    x.fillStyle = sel ? '#1b212c' : '#161a22'; x.fillRect(0, 0, w, H);
    // Grid.
    const st = this.step(); x.strokeStyle = 'rgba(255,255,255,.045)'; x.beginPath();
    for (let g = Math.floor(this.view.start / st) * st; g < this.view.start + this.span(); g += st) { const px = Math.round(this.tx(g)) + 0.5; x.moveTo(px, 0); x.lineTo(px, H); }
    x.stroke();
    const muted = t.mute || (this.doc.project.tracks.some(q => q.solo) && !t.solo);
    for (const c of t.clips) this.drawClip(x, t, c, w, H, muted);
    if (this.rec && this.rec.track === t.id) this.drawRec(x, H);
    // Volume line (music under voice).
    if (t.env?.length) {
      const top = STRIP + 6, ah = H - top - 6, y = (g: number) => top + (1 - Math.min(1.2, g) / 1.2) * ah;
      x.strokeStyle = '#facc15'; x.lineWidth = 2; x.beginPath();
      x.moveTo(0, y(valueAt(t.env, this.xt(0))));
      for (const p of t.env) x.lineTo(this.tx(p.t), y(p.g));
      x.lineTo(w, y(valueAt(t.env, this.xt(w)))); x.stroke(); x.lineWidth = 1;
    }
    // Selection or cursor.
    const { t0, t1 } = this.doc.sel;
    if (sel) {
      if (t1 - t0 > 1e-4) {
        const a = this.tx(t0), b = this.tx(t1);
        x.fillStyle = 'rgba(147,197,253,.22)'; x.fillRect(a, 0, b - a, H);
        x.fillStyle = 'rgba(191,219,254,.9)'; x.fillRect(Math.round(a), 0, 1, H); x.fillRect(Math.round(b), 0, 1, H);
      } else { x.fillStyle = 'rgba(255,255,255,.85)'; x.fillRect(Math.round(this.tx(t0)), 0, 1.5, H); }
    }
  }
  private drawClip(x: CanvasRenderingContext2D, t: Track, c: Clip, w: number, H: number, muted: boolean) {
    const x0 = this.tx(c.start), x1 = this.tx(clipEnd(c));
    if (x1 < -2 || x0 > w + 2) return;
    const a = getAsset(c.asset);
    const col = t.colour, top = 4, bot = H - 4;
    x.save();
    x.globalAlpha = muted ? 0.45 : 1;
    rr(x, x0, top, Math.max(2, x1 - x0), bot - top, 7);
    x.fillStyle = col + '22'; x.fill();
    x.strokeStyle = col + '99'; x.lineWidth = 1; x.stroke();
    x.clip();
    x.fillStyle = col + 'cc'; x.fillRect(x0, top, x1 - x0, STRIP);
    x.fillStyle = '#0b0f14'; x.font = '600 11px system-ui, sans-serif'; x.textBaseline = 'middle';
    if (x1 - x0 > 30) x.fillText(c.name + (c.gain !== 1 ? `  (${dbText(20 * Math.log10(Math.max(1e-6, c.gain)))})` : ''), Math.max(x0, 0) + 8, top + STRIP / 2 + 1);
    // Waveform.
    if (a) {
      const wTop = top + STRIP + 3, wBot = bot - 3, mid = (wTop + wBot) / 2, amp = (wBot - wTop) / 2;
      const spp = a.sr / this.view.pps;
      x.fillStyle = col;
      const pa = Math.max(0, Math.floor(x0)), pb = Math.min(w, Math.ceil(x1));
      for (let px = pa; px < pb; px++) {
        const tt = this.xt(px);
        const s0 = (c.offset + (tt - c.start)) * a.sr;
        let [lo, hi] = range(a, s0, s0 + Math.max(1, spp));
        let g = c.gain;
        const into = tt - c.start, left = clipEnd(c) - tt;
        if (c.fadeIn > 0 && into < c.fadeIn) g *= Math.max(0, into / c.fadeIn);
        if (c.fadeOut > 0 && left < c.fadeOut) g *= Math.max(0, left / c.fadeOut);
        lo *= g; hi *= g;
        const y0 = mid - Math.min(1, hi) * amp, y1 = mid - Math.max(-1, lo) * amp;
        x.fillRect(px, y0, 1, Math.max(1, y1 - y0));
      }
      x.fillStyle = col + '55'; x.fillRect(pa, mid, pb - pa, 1);
      // Fades.
      x.strokeStyle = 'rgba(255,255,255,.75)'; x.lineWidth = 1.5;
      if (c.fadeIn > 0) { const fx = this.tx(c.start + c.fadeIn); x.beginPath(); x.moveTo(x0, wBot); x.lineTo(fx, wTop); x.stroke(); }
      if (c.fadeOut > 0) { const fx = this.tx(clipEnd(c) - c.fadeOut); x.beginPath(); x.moveTo(fx, wTop); x.lineTo(x1, wBot); x.stroke(); }
    }
    x.restore();
    // Fade handles.
    if (x1 - x0 > 40) {
      x.fillStyle = '#f8fafc'; x.strokeStyle = '#0b0f14';
      for (const hx of [this.tx(c.start + c.fadeIn), this.tx(clipEnd(c) - c.fadeOut)]) { x.beginPath(); x.arc(clamp(hx, x0 + 6, x1 - 6), top + STRIP + 6, 4, 0, Math.PI * 2); x.fill(); x.stroke(); }
    }
  }
  private drawRec(x: CanvasRenderingContext2D, H: number) {
    const r = this.rec!, x0 = this.tx(r.start), x1 = this.tx(r.start + r.len / r.sr);
    const top = 4, bot = H - 4;
    rr(x, x0, top, Math.max(2, x1 - x0), bot - top, 7);
    x.fillStyle = 'rgba(239,68,68,.18)'; x.fill(); x.strokeStyle = '#ef4444'; x.stroke();
    x.fillStyle = '#ef4444cc'; x.fillRect(x0, top, x1 - x0, STRIP);
    x.fillStyle = '#0b0f14'; x.font = '600 11px system-ui, sans-serif'; x.textBaseline = 'middle';
    if (x1 - x0 > 60) x.fillText('● Recording…', Math.max(0, x0) + 8, top + STRIP / 2 + 1);
    const wTop = top + STRIP + 3, wBot = bot - 3, mid = (wTop + wBot) / 2, amp = (wBot - wTop) / 2;
    const per = 256 / r.sr; // seconds per peak
    x.fillStyle = '#fca5a5';
    for (let px = Math.max(0, Math.floor(x0)); px < Math.min(this.laneW, x1); px++) {
      const a = Math.floor((this.xt(px) - r.start) / per), b = Math.max(a + 1, Math.floor((this.xt(px + 1) - r.start) / per));
      let m = 0; for (let i = a; i < b && i < r.peaks.length; i++) m = Math.max(m, r.peaks[i]);
      x.fillRect(px, mid - m * amp, 1, Math.max(1, 2 * m * amp));
    }
  }

  // ---- pointer ----
  private trackAtY(clientY: number): Track | undefined {
    for (const t of this.doc.project.tracks) { const r = this.rows.get(t.id)!.row.getBoundingClientRect(); if (clientY >= r.top && clientY < r.bottom) return t; }
    const ts = this.doc.project.tracks; if (!ts.length) return undefined;
    return clientY < this.rows.get(ts[0].id)!.row.getBoundingClientRect().top ? ts[0] : ts[ts.length - 1];
  }
  /** Track and time under a screen point (for dropping files). */
  hit(clientX: number, clientY: number) {
    const r = this.ruler.getBoundingClientRect();
    const inLanes = clientX >= r.left;
    const t = this.doc.project.tracks.find(tr => { const b = this.rows.get(tr.id)!.row.getBoundingClientRect(); return clientY >= b.top && clientY < b.bottom; });
    return { track: t, time: inLanes ? Math.max(0, this.xt(clientX - r.left)) : this.doc.sel.t0 };
  }
  private snapT(t: number, except?: Clip): number {
    if (!this.snap) return t;
    let best = t, bd = 8 / this.view.pps;
    const pts = [0, this.doc.sel.t0, this.doc.sel.t1, this.playhead];
    for (const tr of this.doc.project.tracks) for (const c of tr.clips) if (c !== except) pts.push(c.start, clipEnd(c));
    for (const p of pts) if (Math.abs(p - t) < bd) { bd = Math.abs(p - t); best = p; }
    return best;
  }
  private zone(t: Track, px: number, py: number): { kind: string; clip?: Clip } {
    for (let i = t.clips.length - 1; i >= 0; i--) {
      const c = t.clips[i], x0 = this.tx(c.start), x1 = this.tx(clipEnd(c));
      if (px < x0 - 4 || px > x1 + 4) continue;
      if (x1 - x0 > 40 && Math.hypot(px - clamp(this.tx(c.start + c.fadeIn), x0 + 6, x1 - 6), py - (4 + STRIP + 6)) < 8) return { kind: 'fadeIn', clip: c };
      if (x1 - x0 > 40 && Math.hypot(px - clamp(this.tx(clipEnd(c) - c.fadeOut), x0 + 6, x1 - 6), py - (4 + STRIP + 6)) < 8) return { kind: 'fadeOut', clip: c };
      if (Math.abs(px - x0) <= 5) return { kind: 'trimL', clip: c };
      if (Math.abs(px - x1) <= 5) return { kind: 'trimR', clip: c };
      if (px >= x0 && px <= x1 && py <= 4 + STRIP + 2) return { kind: 'move', clip: c };
      if (px >= x0 && px <= x1) return { kind: 'body', clip: c };
    }
    return { kind: 'empty' };
  }
  private down(e: PointerEvent, id: string) {
    if (e.button !== 0) return;
    const t = this.doc.track(id)!; const cv = e.currentTarget as HTMLCanvasElement;
    cv.setPointerCapture(e.pointerId);
    const z = this.zone(t, e.offsetX, e.offsetY);
    const time = this.xt(e.offsetX);
    if (z.clip && (z.kind === 'trimL' || z.kind === 'trimR' || z.kind === 'fadeIn' || z.kind === 'fadeOut')) { this.drag = { kind: z.kind as any, clip: z.clip, track: t, moved: false }; return; }
    if (z.clip && z.kind === 'move') { this.drag = { kind: 'move', clip: z.clip, from: t, to: t, dx: time - z.clip.start, orig: z.clip.start, moved: false, x0: e.clientX }; return; }
    const idx = this.doc.project.tracks.indexOf(t);
    if (e.shiftKey) {
      const { t0, t1 } = this.doc.sel;
      const anchor = Math.abs(time - t0) < Math.abs(time - t1) ? t1 : t0;
      const ids = this.doc.sel.tracks.length ? this.doc.sel.tracks : [id];
      const all = this.doc.project.tracks.map(x => x.id), first = Math.min(...ids.map(x => all.indexOf(x)));
      this.drag = { kind: 'select', anchor, anchorTrack: first, moved: true, x0: e.clientX };
      this.selectTo(time, e.clientY);
      return;
    }
    const snapped = this.snapT(time);
    this.drag = { kind: 'select', anchor: snapped, anchorTrack: idx, moved: false, x0: e.clientX };
    this.doc.setSel(snapped, snapped, [id]);
    this.onSeek(snapped);
  }
  private selectTo(time: number, clientY: number) {
    const d = this.drag as Extract<Drag, { kind: 'select' }>;
    const tr = this.trackAtY(clientY);
    const all = this.doc.project.tracks;
    const b = tr ? all.indexOf(tr) : d.anchorTrack;
    const ids = all.slice(Math.min(d.anchorTrack, b), Math.max(d.anchorTrack, b) + 1).map(x => x.id);
    this.doc.setSel(d.anchor, Math.max(0, this.snapT(time)), ids);
  }
  private move(e: PointerEvent, id?: string) {
    const d = this.drag;
    if (!d) { if (id) this.hover(e, id); return; }
    const r = this.ruler.getBoundingClientRect();
    const time = this.xt(e.clientX - r.left);
    switch (d.kind) {
      case 'thumb': { const f = (e.clientX - d.x0) / this.bar.clientWidth; this.view.start = Math.max(0, d.start0 + f * this.total()); this.redraw(); return; }
      case 'ruler': { if (Math.abs(e.clientX - d.x0) > 3) d.moved = true; if (d.moved) this.doc.setSel(d.anchor, Math.max(0, this.snapT(time)), this.doc.project.tracks.map(t => t.id)); return; }
      case 'select': { if (!d.moved && Math.abs(e.clientX - d.x0) < 3) return; d.moved = true; this.selectTo(time, e.clientY); this.autoScroll(e.clientX - r.left); return; }
      case 'move': {
        if (!d.moved && Math.abs(e.clientX - d.x0) < 3) { const tr = this.trackAtY(e.clientY); if (tr === d.from) return; }
        d.moved = true;
        const c = d.clip;
        let s = Math.max(0, time - d.dx);
        const sStart = this.snapT(s, c), sEnd = this.snapT(s + c.dur, c);
        s = sStart !== s ? sStart : sEnd !== s + c.dur ? sEnd - c.dur : s;
        c.start = Math.max(0, s);
        const tr = this.trackAtY(e.clientY);
        if (tr && tr !== d.to) { d.to.clips = d.to.clips.filter(x => x !== c); tr.clips.push(c); d.to = tr; }
        this.redraw(); this.autoScroll(e.clientX - r.left);
        return;
      }
      default: {
        const c = d.clip, a = getAsset(c.asset); if (!a) return;
        d.moved = true;
        const full = a.length / a.sr;
        if (d.kind === 'trimL') {
          let s = this.snapT(time, c);
          s = clamp(s, c.start - c.offset, clipEnd(c) - 0.01); s = Math.max(0, s);
          const delta = s - c.start; c.start = s; c.offset += delta; c.dur -= delta;
          c.fadeIn = Math.min(c.fadeIn, c.dur);
        } else if (d.kind === 'trimR') {
          let en = this.snapT(time, c);
          en = clamp(en, c.start + 0.01, c.start + (full - c.offset)); c.dur = en - c.start;
          c.fadeOut = Math.min(c.fadeOut, c.dur);
        } else if (d.kind === 'fadeIn') c.fadeIn = clamp(time - c.start, 0, c.dur - c.fadeOut);
        else c.fadeOut = clamp(clipEnd(c) - time, 0, c.dur - c.fadeIn);
        this.redraw();
      }
    }
  }
  private autoScroll(px: number) {
    if (px > this.laneW - 10) { this.view.start += 20 / this.view.pps; this.redraw(); }
    else if (px < 10 && this.view.start > 0) { this.view.start = Math.max(0, this.view.start - 20 / this.view.pps); this.redraw(); }
  }
  private up(_e: PointerEvent) {
    const d = this.drag; this.drag = null;
    if (!d) return;
    if (d.kind === 'move') {
      if (!d.moved) { this.doc.setSel(d.clip.start, clipEnd(d.clip), [d.from.id]); return; } // click on the title strip = select the clip
      const c = d.clip;
      d.to.clips = d.to.clips.filter(x => x !== c);
      placeOver(d.to, [c]);
      this.doc.commit('move');
      this.doc.setSel(c.start, clipEnd(c), [d.to.id]);
      return;
    }
    if (d.kind === 'trimL' || d.kind === 'trimR' || d.kind === 'fadeIn' || d.kind === 'fadeOut') { if (d.moved) this.doc.commit(d.kind); return; }
    if (d.kind === 'ruler' && !d.moved) { this.onSeek(d.anchor); }
  }
  private hover(e: PointerEvent, id: string) {
    const t = this.doc.track(id)!; const z = this.zone(t, e.offsetX, e.offsetY);
    const cv = e.currentTarget as HTMLElement;
    cv.style.cursor = z.kind === 'trimL' || z.kind === 'trimR' ? 'ew-resize' : z.kind === 'fadeIn' || z.kind === 'fadeOut' ? 'pointer' : z.kind === 'move' ? 'grab' : 'text';
    cv.title = z.kind === 'trimL' || z.kind === 'trimR' ? 'Drag to trim the clip' : z.kind === 'fadeIn' ? 'Drag to fade in' : z.kind === 'fadeOut' ? 'Drag to fade out' : z.kind === 'move' ? 'Drag to move the clip (click to select it). Right-click for more.' : 'Click to place the cursor, drag to select';
  }
  private rulerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    this.ruler.setPointerCapture(e.pointerId);
    const t = Math.max(0, this.snapT(this.xt(e.offsetX)));
    const tracks = this.doc.sel.tracks.length ? this.doc.sel.tracks : this.doc.project.tracks.map(x => x.id);
    this.doc.setSel(t, t, tracks);
    this.drag = { kind: 'ruler', anchor: t, moved: false, x0: e.clientX };
    this.onSeek(t);
  }
  private dbl(e: MouseEvent, id: string) {
    const t = this.doc.track(id)!; const z = this.zone(t, e.offsetX, e.offsetY);
    if (z.clip) this.doc.setSel(z.clip.start, clipEnd(z.clip), [id]);
  }
  private ctx(e: MouseEvent, id: string) {
    e.preventDefault();
    const t = this.doc.track(id)!; const z = this.zone(t, e.offsetX, e.offsetY);
    const at = Math.max(0, this.xt(e.offsetX));
    if (z.clip) this.onClipMenu(t, z.clip, at, e.clientX, e.clientY); else this.onLaneMenu(t, at, e.clientX, e.clientY);
  }
  /** Show the live recording on a track. */
  recPeaks(d: Float32Array) {
    const r = this.rec; if (!r) return;
    for (let i = 0; i < d.length; i += 256) { let m = 0; for (let k = i; k < Math.min(d.length, i + 256); k++) { const v = Math.abs(d[k]); if (v > m) m = v; } r.peaks.push(m); }
    r.len += d.length;
    this.redraw();
  }
  focusTrack(id: string) { this.rows.get(id)?.row.scrollIntoView({ block: 'nearest' }); }
  get rulerEl() { return this.ruler; }
}

function rr(x: CanvasRenderingContext2D, X: number, Y: number, W: number, H: number, r: number) {
  r = Math.min(r, W / 2, H / 2);
  x.beginPath(); x.moveTo(X + r, Y); x.arcTo(X + W, Y, X + W, Y + H, r); x.arcTo(X + W, Y + H, X, Y + H, r); x.arcTo(X, Y + H, X, Y, r); x.arcTo(X, Y, X + W, Y, r); x.closePath();
}
function valueAt(env: { t: number; g: number }[], t: number) {
  if (t <= env[0].t) return env[0].g;
  for (let i = 1; i < env.length; i++) if (t <= env[i].t) { const a = env[i - 1], b = env[i]; return b.t === a.t ? b.g : a.g + ((b.g - a.g) * (t - a.t)) / (b.t - a.t); }
  return env[env.length - 1].g;
}
export function dbText(d: number) { return !isFinite(d) ? '-∞ dB' : `${d > 0 ? '+' : ''}${d.toFixed(1)} dB`; }
void $;
