export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const size = b => b >= 1e9 ? `${(b / 2 ** 30).toFixed(1)} GB` : b >= 1e5 ? `${(b / 2 ** 20).toFixed(1)} MB` : `${Math.max(b ? 1 : 0, Math.round(b / 1024))} KB`;
export const duration = s => s < 59.5 ? `${Math.round(s)} s` : `${Math.floor(Math.round(s) / 60)} min ${Math.round(s) % 60} s`;
export const when = iso => {
  const d = new Date(iso), o = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' };
  if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
  return d.toLocaleString('es', o);
};
/** The scripts and the app both name dumps `<base>_YYYYMMDD_HHMMSS.dump`; other names fall back to the file date. */
export const dumpDate = d => {
  const m = d.name.match(/_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)?/);
  const t = m && `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
  return when(t && !isNaN(new Date(t)) ? t : d.at);
};
