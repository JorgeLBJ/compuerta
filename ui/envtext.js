/** Fills `e` from a postgres:// URL or `.env` lines. Returns how many fields were recognised. */
export function parseEnvText(text, e) {
  const found = new Set();
  const set = (k, v) => { if (v !== undefined && v !== '') { e[k] = v; found.add(k); } };
  const url = text.match(/postgres(?:ql)?:\/\/[^\s"']+/);
  if (url) try {
    const u = new URL(url[0].replace(/^postgres(ql)?:/, 'http:'));
    set('host', u.hostname); set('port', +(u.port || 5432)); set('db', decodeURIComponent(u.pathname.slice(1)));
    set('user', decodeURIComponent(u.username)); set('pw', decodeURIComponent(u.password));
    const ssl = u.searchParams.get('sslmode'); if (ssl) set('ssl', ssl === 'disable' ? 'disable' : 'require');
  } catch { /* not a usable URL: the lines below may still help */ }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/i); if (!m) continue;
    const k = m[1].toUpperCase(), v = m[2].replace(/^(["'])(.*)\1$/, '$2');
    if (/(^|_)(PASSWORD|PGPASSWORD)$/.test(k)) { if (v) { set('pw', v); e.envVar = m[1]; } }
    else if (/(DB|POSTGRES|PG)_?HOST$/.test(k)) set('host', v);
    else if (/(DB|POSTGRES|PG)_?PORT$/.test(k)) set('port', +v || 5432);
    else if (/(DB_NAME|POSTGRES_DB|PGDATABASE|DB_DATABASE)$/.test(k)) set('db', v);
    else if (/(DB|POSTGRES|PG)_?USER(NAME)?$/.test(k)) set('user', v);
  }
  return found.size;
}
