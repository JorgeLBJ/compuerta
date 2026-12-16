// Select-only combobox: keyboard focus stays on the button and the list is announced through it.
import { esc } from './format.js';

const svg = (d, w = 12) => `<svg width="${w}" height="${w}" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const CHEVRON = svg('M2.5 4.5 6 8l3.5-3.5'), TICK = svg('M2 6.5 4.8 9 10 3.2', 13);
export const PENCIL = svg('M7.8 2.2l2 2L4.3 9.7l-2.6.6.6-2.6z');
const LOCK = svg('M2.5 5.5h7v5h-7zM4 5.5V3.8a2 2 0 0 1 4 0v1.7', 13);
const dds = {};
let menu = null;
/** Set by the app: change(target) when a value is picked, act(id, value) for action entries. */
export const on = {};
const dot = o => o.act ? '<span></span>' : 'kind' in o ? `<span class="dot ${o.kind ? '' : 'none'}" aria-hidden="true"></span>` : '';
/* options: { v: value, t: title, sub, end: text on the right, kind: environment colour, dis: reason it is disabled, sep: line above, file: sub is a file name } */
export function dd(id, value, options, { off = false, key = '', ph = 'Elegir' } = {}) {
  dds[id] = { value, options, key };
  const o = options.find(x => x.v === value);
  return `<button type="button" class="dd ${o?.kind ? 'k-' + o.kind : ''}" id="${id}" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="menu" ${off || !options.length ? 'disabled' : ''}>${o ? dot(o) : ''}<span class="v ${o && !o.ph ? '' : 'ph'}">${esc(o ? o.t : ph)}</span>${CHEVRON}</button>`;
}
function openMenu(btn) {
  closeMenu();
  const { value, options } = dds[btn.id], el = document.createElement('div');
  el.id = 'menu'; el.className = 'menu' + ('kind' in options[0] ? '' : ' plain'); el.setAttribute('role', 'listbox');
  el.setAttribute('aria-label', btn.labels?.[0]?.textContent.trim() || 'Opciones');
  el.innerHTML = options.map((o, i) => `${o.sep ? '<div class="sep" role="presentation"></div>' : ''}<div role="option" id="op-${i}" data-i="${i}" class="${o.act ? 'act' : o.kind ? 'k-' + o.kind : ''}" aria-selected="${o.v === value}" aria-disabled="${!!o.dis}">${dot(o)}<span class="ot">${esc(o.t)}</span><span class="end">${o.dis ? LOCK : esc(o.end || '')}${o.v === value ? TICK : ''}</span>${o.dis || o.sub ? `<span class="os ${o.file ? 'file' : ''}">${esc(o.dis || o.sub)}</span>` : ''}</div>`).join('');
  document.body.append(el);
  const r = btn.getBoundingClientRect(), w = Math.min(innerWidth - 16, Math.max(r.width, 'kind' in options[0] ? 290 : 0));
  const below = innerHeight - r.bottom - 14, up = below < Math.min(el.scrollHeight, 220) && r.top > below;
  Object.assign(el.style, { width: w + 'px', left: Math.max(8, r.left + w > innerWidth - 60 ? r.right - w : r.left) + 'px', maxHeight: Math.min(340, up ? r.top - 14 : below) + 'px' });
  el.classList.toggle('up', up); el.style[up ? 'bottom' : 'top'] = (up ? innerHeight - r.top + 6 : r.bottom + 6) + 'px';
  btn.setAttribute('aria-expanded', 'true'); menu = { btn, el, y: r.top, i: -1, q: '', qt: 0 };
  const sel = options.findIndex(o => o.v === value && !o.dis); mark(sel >= 0 ? sel : options.findIndex(o => !o.dis));
}
export function closeMenu() {
  if (!menu) return; menu.btn.setAttribute('aria-expanded', 'false'); menu.btn.removeAttribute('aria-activedescendant'); menu.el.remove(); menu = null;
}
function mark(i, scroll = true) {
  if (!menu || i < 0) return; menu.i = i;
  menu.el.querySelectorAll('[role="option"]').forEach((x, n) => { x.classList.toggle('on', n === i); if (n === i && scroll) x.scrollIntoView({ block: 'nearest' }); });
  menu.btn.setAttribute('aria-activedescendant', 'op-' + i);
}
function pick(i) {
  const { id } = menu.btn, { value, options, key } = dds[id], o = options[i]; if (!o || o.dis) return;
  closeMenu(); document.getElementById(id)?.focus();
  if (o.act) return on.act?.(id, value);
  if (o.v !== value) on.change?.({ id, value: o.v, type: 'dropdown', dataset: key ? { e: key } : {} });
}
document.addEventListener('click', ev => {
  const op = ev.target.closest('#menu [role="option"]'); if (op) return pick(+op.dataset.i);
  if (ev.target.closest('#menu')) return;
  const b = ev.target.closest('.dd'), was = menu?.btn; closeMenu(); if (b && b !== was) openMenu(b);
});
document.addEventListener('pointermove', ev => { const op = ev.target.closest?.('#menu [role="option"]'); if (op && op.ariaDisabled !== 'true' && +op.dataset.i !== menu.i) mark(+op.dataset.i, false); });
document.addEventListener('keydown', ev => {
  const b = ev.target.closest?.('.dd'); if (!b || ev.ctrlKey || ev.metaKey) return;
  const k = ev.key, open = ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(k);
  if (!menu) { if (open) { ev.preventDefault(); openMenu(b); } return; }
  const ops = dds[b.id].options, en = ops.map((o, i) => o.dis ? -1 : i).filter(i => i >= 0), at = en.indexOf(menu.i);
  if (k === 'Tab') return closeMenu();
  if (k === 'Escape') closeMenu();
  else if (k === 'ArrowDown') mark(en[Math.min(en.length - 1, at + 1)]);
  else if (k === 'ArrowUp') mark(en[Math.max(0, at - 1)]);
  else if (k === 'Home') mark(en[0]); else if (k === 'End') mark(en.at(-1));
  else if (k === 'Enter' || (k === ' ' && !menu.q)) pick(menu.i);
  else if (k.length === 1) {
    clearTimeout(menu.qt); menu.q += k.toLowerCase(); const m = menu; m.qt = setTimeout(() => m.q = '', 600);
    mark(en.find(i => ops[i].t.toLowerCase().startsWith(m.q)) ?? -1);
  } else return;
  ev.preventDefault();
});
document.addEventListener('mousedown', ev => { if (ev.target.closest('#menu')) ev.preventDefault(); });
addEventListener('resize', closeMenu);
document.addEventListener('scroll', ev => { if (menu && ev.target !== menu.el && Math.abs(menu.btn.getBoundingClientRect().top - menu.y) > 2) closeMenu(); }, true);

