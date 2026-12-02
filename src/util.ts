// Small helpers shared by the whole app.

type Attrs = Record<string, any>;
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: any[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') (el as any)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
export const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;

export function toast(msg: string, kind: 'info' | 'error' = 'info', ms = 5000) {
  const t = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}`, role: kind === 'error' ? 'alert' : 'status' }, msg);
  const box = $('#toasts');
  box.append(t);
  while (box.children.length > 3) box.firstElementChild!.remove();
  setTimeout(() => t.remove(), kind === 'error' ? ms * 1.6 : ms);
}

let idN = 0;
export const newId = (p = '') => p + Date.now().toString(36).slice(-5) + (idN++).toString(36) + Math.random().toString(36).slice(2, 6);

/** 83.456 -> "1:23.456" (or "0:05.2" with fewer decimals). */
export function fmtTime(t: number, dp = 3) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0; t = Math.abs(t);
  const m = Math.floor(t / 60), s = t - m * 60;
  const ss = s.toFixed(dp).padStart(dp ? dp + 3 : 2, '0');
  return `${neg ? '-' : ''}${m}:${ss}`;
}
export const dbToGain = (db: number) => Math.pow(10, db / 20);
export const gainToDb = (g: number) => (g <= 0 ? -Infinity : 20 * Math.log10(g));
export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

export function download(blob: Blob, name: string) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export const safeName = (s: string) => (s || 'my-audio').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'my-audio';

/** Let the page breathe during long work (keeps the progress bar moving). */
export const tick = () => new Promise(r => setTimeout(r, 0));

// ---- icons (simple line drawings) ----
const ic = (d: string, fill = false) => `<svg viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICONS: Record<string, string> = {
  play: ic('<path d="M7 4.5v15l13-7.5z"/>', true),
  pause: ic('<rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/>', true),
  stop: ic('<rect x="5.5" y="5.5" width="13" height="13" rx="2"/>', true),
  record: ic('<circle cx="12" cy="12" r="7"/>', true),
  start: ic('<path d="M6 5v14M19 5 9 12l10 7z"/>'),
  end: ic('<path d="M18 5v14M5 5l10 7-10 7z"/>'),
  loop: ic('<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/>'),
  cut: ic('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>'),
  copy: ic('<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>'),
  paste: ic('<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V2h6v2"/>'),
  del: ic('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
  silence: ic('<path d="M3 12h4M17 12h4"/><path d="M7 7v10M17 7v10" stroke-dasharray="2 2"/>'),
  trim: ic('<path d="M6 3v18M18 3v18"/><path d="M9 12h6"/>'),
  split: ic('<path d="M12 3v18"/><path d="M4 8h5v8H4zM15 8h5v8h-5z"/>'),
  dup: ic('<rect x="3" y="7" width="9" height="10" rx="1.5"/><rect x="12" y="7" width="9" height="10" rx="1.5"/>'),
  zin: ic('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>'),
  zout: ic('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M8 11h6"/>'),
  zfit: ic('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
  zsel: ic('<path d="M4 6h3M4 18h3M17 6h3M17 18h3M7 6v12M17 6v12"/>'),
  undo: ic('<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>'),
  redo: ic('<path d="m15 14 5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>'),
  mic: ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  plus: ic('<path d="M12 5v14M5 12h14"/>'),
  more: ic('<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>', true),
  import: ic('<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v3h16v-3"/>'),
  wave: ic('<path d="M3 12h2M7 8v8M11 5v14M15 9v6M19 7v10M21 12h0"/>'),
  fx: ic('<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>'),
  gen: ic('<path d="M2 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0"/>'),
  track: ic('<path d="M4 6h16M4 12h16M4 18h10"/>'),
  snap: ic('<path d="M6 3v8a6 6 0 0 0 12 0V3"/><path d="M6 7h4M14 7h4"/>'),
};
