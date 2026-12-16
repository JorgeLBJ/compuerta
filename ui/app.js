import { esc, size, duration, when, dumpDate } from './format.js';
import { dd, closeMenu, on, PENCIL } from './dropdown.js';
import { parseEnvText } from './envtext.js';
import { engram } from './engram.js';
import { agentView, status as agentStatus, toggled, request } from './agents.js';

const { core, dialog, event } = window.__TAURI__;
const call = (cmd, args) => core.invoke(cmd, args);
const $ = s => document.querySelector(s);
const KINDS = { prod: 'Producción', dev: 'Desarrollo', local: 'Local' };
const MODES = { backup: ['Respaldar', 'Guarda una copia en un archivo'], restore: ['Restaurar un respaldo', 'Usa un archivo que ya tienes'], both: ['Respaldar y restaurar', 'Copia de un entorno a otro'] };

let snap = { config: { projects: [] }, folders: {}, tools: null, toolsError: null, os: '' };
const ui = { page: '', tab: 'move', route: {}, env: {}, drafts: {}, msg: null, filter: 'all', open: null, log: false };
const dumps = {}, runs = {}, logs = {}, reach = {};
let job = null, live = [], asked = '';

const projects = () => snap.config.projects;
const project = () => projects().find(p => p.id === ui.page);
const byId = (p, id) => p.envs.find(e => e.id === id);
const running = () => job?.status === 'run';
const files = p => dumps[p.id] || [];
const addr = e => `${e.host || 'Sin host'}:${e.port}`;
const keychain = () => ({ macos: 'Llavero de macOS', windows: 'Credenciales de Windows' }[snap.os] || 'Llavero del sistema');
const route = p => ui.route[p.id] ??= { mode: 'backup', src: p.envs[0]?.id || '', dst: '', dump: '', logs: false, keep: false, jobs: 4, grants: {} };
/** What must be typed to replace a database. The engine applies the same rule on its own. */
const confirmWord = e => e.kind === 'local' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(e.host.toLowerCase()) ? 'CONFIRMAR' : e.host;

function setMode(p, mode) {
  const r = route(p); r.mode = mode;
  if (mode !== 'restore' && !byId(p, r.src)) r.src = p.envs[0]?.id || '';
  const free = p.envs.filter(e => e.dest && (mode === 'restore' || e.id !== r.src));
  if (mode === 'backup') r.dst = ''; else if (!free.some(e => e.id === r.dst)) r.dst = (free.find(e => e.kind === 'local') || free[0])?.id || '';
}
/** The environments the current action uses. */
function ends(p) { const r = route(p); return { r, s: r.mode === 'restore' ? undefined : byId(p, r.src), d: r.mode === 'backup' ? undefined : byId(p, r.dst) }; }

/* ---------- Data ---------- */
async function load() {
  snap = await call('snapshot');
  if (!project() && ui.page !== 'engram') ui.page = projects()[0]?.id || '';
  await loadFiles();
}
async function loadFiles(p = project()) {
  if (!p) return;
  [dumps[p.id], runs[p.id]] = await Promise.all([call('dumps', { project: p.id }), call('history', { project: p.id })]);
  const r = route(p);
  if (!files(p).some(f => f.name === r.dump)) r.dump = files(p)[0]?.name || '';
}
/** Looks whether the servers in use answer, and refreshes only the checklist. */
async function probe(force) {
  const p = project(); if (!p || ui.tab !== 'move' || running()) return;
  const { s, d } = ends(p);
  await Promise.all([s, d].filter(Boolean).map(async e => {
    const key = `${e.id}|${addr(e)}`, old = reach[e.id];
    if (old?.key === key && (old.busy || (!force && Date.now() - old.at < 15000))) return;
    reach[e.id] = { ...(old?.key === key ? old : {}), key, busy: true };
    const err = await call('reach', { project: p.id, id: e.id }).then(() => '', x => String(x));
    reach[e.id] = { key, err, at: Date.now() };
    if (project() === p && $('.checks')) { $('.checks').innerHTML = checkItems(p); paintJob(); }
  }));
}

/* ---------- Dialog and toast ---------- */
function ask({ title, html = '', ok, no = 'Cancelar', wide, expect, field, area, value = '', secret, optional, danger }) {
  return new Promise(res => {
    $('#dlgT').textContent = title;
    const ph = esc(expect || field || area || '');
    $('#dlgB').innerHTML = `<div>${html}</div>` + (area ? `<textarea class="in" id="dlgI" rows="6" aria-label="${esc(title)}" placeholder="${ph}"></textarea>`
      : expect || field ? `<input class="in" id="dlgI" type="${secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" aria-label="${esc(title)}" placeholder="${ph}">` : '<br>');
    const i = $('#dlgI'), b = $('#dlgOk'), d = $('#dlg');
    if (i) i.value = value;
    $('#dlgNo').textContent = no; b.textContent = ok; d.classList.toggle('wide', !!wide); b.className = 'btn pri' + (danger ? ' bad' : '');
    const valid = () => !i || optional || (expect ? i.value.trim() === expect : i.value.trim() !== '');
    b.disabled = !valid(); if (i) i.oninput = () => b.disabled = !valid();
    let out = null;
    $('#dlgF').onsubmit = e => { if (!valid()) return e.preventDefault(); out = i ? (secret ? i.value : i.value.trim()) : true; };
    $('#dlgNo').onclick = () => d.close();
    d.onclose = () => { $('#dlgB').textContent = ''; res(out); };
    d.showModal(); (i || $('#dlgNo')).focus();
  });
}
let toastT;
function toast(t) { $('#toast').textContent = t; $('#toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => $('#toast').hidden = true, 4500); }
const guarded = f => async (...a) => { try { return await f(...a); } catch (e) { toast(String(e?.message || e)); } };

/* ---------- Render ---------- */
function render() {
  closeMenu();
  const id = document.activeElement?.id, top = $('.body')?.scrollTop, view = `${ui.page}|${ui.page === 'engram' ? mem.tab() : ui.tab}`;
  const p = project();
  $('#side').innerHTML = `<h2>Proyectos</h2>${projects().map(x => `<button data-page="${x.id}" aria-current="${x === p}"><span class="sq" aria-hidden="true">${esc(x.name[0].toUpperCase())}</span><span class="n">${esc(x.name)}</span><span class="pc" data-pc="${x.id}"></span></button>`).join('')}<button class="add" data-act="newProject">Agregar proyecto</button><h2>Memorias</h2><button data-page="engram" aria-current="${ui.page === 'engram'}"><span class="sq" aria-hidden="true">E</span><span class="n">Engram</span><span class="pc" data-pc="engram"></span></button>`;
  if (ui.page === 'engram') $('#main').innerHTML = mem.view();
  else if (!p) $('#main').innerHTML = `${banner()}<div class="welcome"><h1>Agrega tu primer proyecto</h1><p>Un proyecto agrupa los entornos de una misma base: producción, dev y tu copia local.</p><button class="btn pri" data-act="newProject">Agregar proyecto</button></div>`;
  else {
    const tab = (k, t) => `<button role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${ui.tab === k}">${t}</button>`;
    $('#main').innerHTML = `${banner()}<div class="tabs" role="tablist">${tab('move', 'Traspaso')}${tab('envs', 'Entornos')}${tab('agents', 'Agentes')}${tab('hist', 'Historial')}</div>
      <div class="body" role="tabpanel" aria-labelledby="tab-${ui.tab}">${{ move: moveView, envs: envView, hist: histView, agents: q => agentView(q, { live, runs: runs[q.id], program: snap.program, os: snap.os }) }[ui.tab](p)}</div>${ui.tab === 'move' ? runBar(p) : ''}`;
  }
  paintJob(); paintEnv();
  if (id && id !== 'dlgI') document.getElementById(id)?.focus({ preventScroll: true });
  if (render.view === view && $('.body')) $('.body').scrollTop = top;
  render.view = view;
  probe();
}
const banner = () => snap.toolsError ? `<div class="banner" role="alert"><span>${esc(snap.toolsError)}.</span><button class="btn" data-act="toolsDir">Elegir carpeta</button></div>` : '';

function checks(p) {
  const { r, s, d } = ends(p), out = [], add = (st, t, h = '') => out.push({ st, t, h });
  if (snap.toolsError) add('no', 'Faltan las herramientas de Postgres', 'Elige su carpeta en el aviso de arriba.');
  if (r.mode === 'restore') r.dump ? add('ok', 'Respaldo elegido', r.dump) : add('no', 'No hay respaldos en la carpeta', 'Usa Respaldar, o cambia la carpeta por una que ya tenga archivos .dump.');
  else if (!s) add('no', 'Falta el origen', p.envs.length ? 'Elige qué entorno respaldar.' : 'Agrega un entorno en la pestaña Entornos.');
  if (r.mode !== 'backup' && !d) add('no', 'Falta el destino', p.envs.some(e => e.dest) ? 'Elige dónde restaurar el respaldo.' : 'Ningún entorno permite restaurar. Actívalo o agrega uno en Entornos.');
  for (const e of [s, d].filter(Boolean)) {
    const x = reach[e.id];
    if (!x || x.key !== `${e.id}|${addr(e)}` || x.err === undefined) add('wait', `Buscando ${e.name}`, addr(e));
    else add(x.err ? 'no' : 'ok', x.err ? `No se llega a ${e.name}` : `${e.name} responde`, x.err || addr(e));
    if (e.store === 'ask') add('ask', `Se pedirá la clave de ${e.name}`, 'Este entorno no la guarda.');
    else if (!e.hasPw) add('no', `Falta la clave de ${e.name}`, 'Agrégala en Entornos.');
  }
  if (d) add('ask', `Se reemplazan datos en ${d.name}`, 'Se pide confirmación escrita antes de empezar.');
  return out;
}
const MARK = { ok: '✓', no: '✕', ask: '!', wait: '…' };
const checkItems = p => checks(p).map(x => `<li class="${x.st}"><span class="m" aria-hidden="true">${MARK[x.st]}</span><span><b>${esc(x.t)}</b><br><span class="hint">${esc(x.h)}</span></span></li>`).join('');

function moveView(p) {
  const { r, s, d } = ends(p), off = running(), lock = off ? 'disabled' : '', n = p.logTables.length;
  const cfg = { v: '#envs', t: 'Configurar entornos', sub: 'Host, puerto, base y clave', act: true, kind: '', sep: p.envs.length > 0 };
  const opts = why => [...p.envs.map(e => ({ v: e.id, t: e.name, sub: addr(e), kind: e.kind, dis: why(e) })), cfg];
  const dstWhy = e => !e.dest ? 'Protegido. Se cambia en Entornos' : r.mode === 'both' && e.id === r.src ? 'Ya es el origen' : '';
  const dumpOps = files(p).map(f => ({ v: f.name, t: dumpDate(f), sub: f.name, file: true, end: size(f.bytes) }));
  const host = e => `<button type="button" class="host edit" data-goenv="${e.id}" title="Cambiar host o puerto de ${esc(e.name)}"><span>${esc(addr(e))}</span>${PENCIL}</button><div class="host">${esc(e.db)}</div>`;
  const folder = `<button type="button" class="host edit" data-act="folder" title="Cambiar carpeta: ${esc(snap.folders[p.id])}" ${lock}><span>${esc(snap.folders[p.id])}</span>${PENCIL}</button>`;
  const card = {
    src: () => `<div class="node ${s ? 'k-' + s.kind : 'off'}"><label for="src">Origen</label>${dd('src', r.src, opts(() => ''), { off, ph: 'Elige un origen' })}
      ${s ? `${host(s)}<div class="role">Solo se lee</div>` : '<div class="role">Falta elegirlo</div>'}</div><div class="pipe ${s ? 'k-' + s.kind : 'off'}"><i data-fill="0"></i></div>`,
    file: () => r.mode === 'restore'
      ? `<div class="node k-file"><label for="dump">Respaldo</label>${dd('dump', r.dump, dumpOps, { off, ph: 'Ninguno todavía' })}${folder}<div class="host" title="${esc(r.dump)}">${esc(r.dump)}</div><div class="role">Se usa este archivo</div></div>`
      : `<div class="node k-file"><div class="lab">Respaldo</div><div class="fname">${esc(s?.db || 'base')}_<wbr>fecha_hora.dump</div>${folder}<div class="role">Queda guardado en esta carpeta</div></div>`,
    dst: () => `<div class="pipe ${d ? 'k-' + d.kind : 'off'}"><i data-fill="1"></i></div><div class="node ${d ? 'k-' + d.kind : 'off'}"><label for="dst">Destino</label>${dd('dst', r.dst, opts(dstWhy), { off, ph: 'Elige un destino' })}
      ${d ? `${host(d)}<div class="role">${r.keep ? 'Se restaura encima' : 'Se reemplaza completo'}</div>` : '<div class="role">Falta elegirlo</div>'}</div>`,
  };
  const opt = (k, t, h) => `<label class="opt"><input type="checkbox" id="o-${k}" data-r="${k}" ${r[k] ? 'checked' : ''} ${lock}><span><b>${t}</b><span class="hint">${h}</span></span></label>`;
  return `<div class="modes" role="group" aria-label="Qué quieres hacer">${Object.entries(MODES).map(([k, [t, h]]) => `<button id="mode-${k}" data-mode="${k}" aria-pressed="${r.mode === k}" ${lock}><b>${t}</b><span>${h}</span></button>`).join('')}</div>
  <div class="route ${r.mode === 'both' ? '' : 'two'}">${r.mode === 'restore' ? '' : card.src()}${card.file()}${r.mode === 'backup' ? '' : card.dst()}</div>
  <div class="cols"><section><h3>Opciones</h3>
    ${n ? opt('logs', 'Incluir datos de las tablas de log', `${n} ${n === 1 ? 'tabla' : 'tablas'}. Si no, se crean vacías.`) : '<p class="hint">Si tienes tablas de log pesadas, puedes dejar sus datos fuera.</p>'}
    ${r.mode === 'backup' ? '' : opt('keep', 'Conservar lo que solo existe en el destino', 'Restaura encima en vez de borrar la base y crearla de nuevo.')}
    ${r.mode === 'backup' ? '' : `<div class="form"><div class="f s2"><label for="jobs">Procesos</label><input class="in" type="number" min="1" max="16" id="jobs" value="${r.jobs}" ${lock}></div><div class="f s4"><label for="grant">Dar permisos al usuario</label><input class="in" id="grant" value="${esc(r.grants[r.dst] || '')}" placeholder="Opcional" spellcheck="false" ${lock}></div></div>`}
    <button class="btn txt" data-act="logTables" style="margin:8px 0 0 -6px" ${lock}>Editar tablas de log</button></section>
  <section><h3>Antes de empezar</h3><ul class="checks">${checkItems(p)}</ul></section></div>`;
}
function runBar(p) {
  const { r, s, d } = ends(p), kind = (d || s)?.kind || 'local';
  const label = r.mode === 'restore' ? (d ? `Restaurar en ${d.name}` : 'Restaurar') : s ? `Respaldar ${s.name}${d ? ` y restaurar en ${d.name}` : ''}` : 'Respaldar';
  return `<div class="run k-${kind}"><div aria-live="polite" style="min-width:0"><div class="t" id="jt"></div><div class="d" id="jd"></div></div>
    <div class="acts"><button class="btn txt" data-act="log" id="logb">${ui.log ? 'Ocultar registro' : 'Ver registro'}</button><button class="btn" id="useNow" hidden>Restaurar este respaldo</button><button class="btn" data-act="cancel" id="cancel">Cancelar</button><button class="btn pri" data-act="run" id="go">${esc(label)}</button></div>
    <div class="bar"><i id="jb"></i></div></div>${ui.log ? '<pre class="log" id="jl" tabindex="0"></pre>' : ''}`;
}
function paintJob() {
  document.querySelectorAll('[data-pc]').forEach(x => x.textContent = running() && job.page === x.dataset.pc ? Math.floor(job.pct) + '%' : '');
  const p = project(); if (!$('#jt') || (!p && ui.page !== 'engram')) return;
  const [ready, hint, missing] = p ? [] : mem.ready(), mine = p ? (job?.page === p.id ? job : null) : mem.job();
  const blocked = p ? checks(p).some(x => x.st === 'no') : !ready;
  $('.main').classList.toggle('busy', mine?.status === 'run');
  $('#jt').textContent = mine?.title || (blocked ? 'Falta algo para empezar' : 'Listo para empezar');
  $('#jt').className = 't ' + ({ ok: 'good', fail: 'bad', cancel: 'bad' }[mine?.status] || '');
  $('#jd').textContent = mine?.detail || (running() ? 'Hay otro traspaso en curso.' : !p ? (blocked ? missing : hint) : blocked ? 'Revisa los puntos marcados en rojo.' : { backup: 'El origen solo se lee.', restore: 'Revisa el respaldo y el destino.', both: 'Revisa el origen y el destino.' }[route(p).mode]);
  $('#jd').title = $('#jd').textContent;
  $('#jb').style.width = (mine?.pct || 0) + '%';
  $('#go').disabled = running() || blocked; $('#cancel').hidden = mine?.status !== 'run'; $('#cancel').disabled = !!mine?.stopping;
  const fresh = !!p && mine?.status === 'ok' && mine.mode === 'backup' && route(p).mode === 'backup'; if ($('#useNow')) $('#useNow').hidden = !fresh; if (fresh) $('#useNow').dataset.use = mine.file;
  [0, 1].forEach(i => { const f = $(`[data-fill="${i}"]`); if (f) f.style.width = (mine?.fill[i] || 0) + '%'; });
  const l = $('#jl');
  if (l) { const end = l.scrollHeight - l.scrollTop - l.clientHeight < 40; l.textContent = mine?.log.slice(-1500).join('\n') || 'Todavía no hay registro.'; if (end) l.scrollTop = l.scrollHeight; }
}
let frame = 0;
const paintSoon = () => frame ||= requestAnimationFrame(() => { frame = 0; paintJob(); });

/* ---------- Environments ---------- */
const newEnv = p => ({ id: 'new-' + Math.random().toString(36).slice(2), isNew: p.id, name: '', kind: p.envs.length ? 'local' : 'prod', host: p.envs.length ? 'localhost' : '', port: 5432, db: '', user: 'postgres',
  ssl: p.envs.length ? 'disable' : 'require', store: 'keychain', envFile: '', envVar: 'DB_PASSWORD', envFull: false, hasPw: false, vpn: false, dest: p.envs.length > 0 });
function currentEnv(p) {
  if (!byId(p, ui.env[p.id]) && !ui.drafts[ui.env[p.id]]) ui.env[p.id] = p.envs[0]?.id;
  const id = ui.env[p.id]; if (!id) return null;
  return ui.drafts[id] ??= structuredClone(byId(p, id));
}
const isProtected = e => e?.kind === 'prod' && !e.dest;
const isDirty = (p, id) => { const d = ui.drafts[id]; return !!d && JSON.stringify(d) !== JSON.stringify(byId(p, id)); };
const envState = (p, id, v) => isDirty(p, id) ? 'Sin guardar' : v.dest ? 'Origen y destino' : 'Solo origen';
const envLines = e => (e.envFull ? [`DB_HOST=${e.host}`, `DB_PORT=${e.port}`, `DB_NAME=${e.db}`, `DB_USER=${e.user}`] : []).concat(`${e.envVar || 'DB_PASSWORD'}=${e.hasPw || e.pw ? '••••••••' : ''}`).join('\n');
function envView(p) {
  const e = currentEnv(p), list = [...p.envs, ...Object.values(ui.drafts).filter(d => d.isNew === p.id)];
  const txt = (k, l, cls = '', type = 'text', ph = '') => `<div class="f ${cls}"><label for="e-${k}">${l}</label><input class="in" id="e-${k}" data-e="${k}" type="${type}" value="${esc(e[k])}" placeholder="${esc(ph)}" spellcheck="false" autocomplete="off"></div>`;
  const left = `<div class="elist">${list.map(x => { const v = ui.drafts[x.id] || x; return `<button class="k-${v.kind} ${x.id === e?.id ? 'on' : ''}" data-env="${x.id}" aria-pressed="${x.id === e?.id}"><b>${esc(v.name || 'Nuevo entorno')}</b><span class="hint" data-state="${x.id}">${envState(p, x.id, v)}</span></button>`; }).join('')}<button class="new" data-act="newEnv">Agregar entorno</button>
    <button class="foot" data-act="rename">Cambiar nombre del proyecto</button><button class="foot bad" data-act="delProject">Eliminar proyecto</button></div>`;
  if (!e) return `<div class="envs">${left}<div class="empty">Agrega el primer entorno: producción, dev o tu base local.</div></div>`;
  const radio = (v, t) => `<label><input type="radio" name="store" data-e="store" id="e-store-${v}" value="${v}" ${e.store === v ? 'checked' : ''}>${esc(t)}</label>`;
  return `<div class="envs">${left}<div class="form">
    ${txt('name', 'Nombre', '', 'text', KINDS[e.kind])}<div class="f"><label for="e-kind">Tipo</label>${dd('e-kind', e.kind, Object.entries(KINDS).map(([k, v]) => ({ v: k, t: v, kind: k, sub: { prod: 'Protegido: solo se lee', dev: 'Compartido con el equipo', local: 'En este equipo' }[k] })), { key: 'kind' })}</div>
    ${txt('host', 'Host', 's4', 'text', 'localhost')}${txt('port', 'Puerto', 's2', 'number')}${txt('db', 'Base', 's2')}${txt('user', 'Usuario', 's2')}
    <div class="f s2"><label for="e-ssl">SSL</label>${dd('e-ssl', e.ssl, [{ v: 'require', t: 'Obligatorio' }, { v: 'disable', t: 'Sin SSL' }], { key: 'ssl' })}</div>
    <div class="f w"><div class="l" id="storeL">Dónde se guarda la clave</div><div class="seg" role="radiogroup" aria-labelledby="storeL">${radio('keychain', keychain())}${radio('env', 'Archivo .env')}${radio('ask', 'Pedirla cada vez')}</div>
      ${e.store === 'ask' ? '<p class="hint" style="margin-top:8px">La app no la guarda. Te la pide al empezar cada traspaso.</p>' : `<div class="sub"><div class="form">
        <div class="f ${e.store === 'env' ? 's2' : 'w'}"><label for="e-pw">Clave</label><input class="in" type="password" id="e-pw" data-e="pw" value="${esc(e.pw || '')}" placeholder="${e.hasPw ? 'Ya guardada' : 'Escribe la clave'}" autocomplete="new-password"></div>
        ${e.store === 'env' ? `${txt('envFile', 'Archivo', 's2', 'text', 'dev.env')}${txt('envVar', 'Variable', 's2')}<div class="f w"><button type="button" class="btn txt" style="margin:-6px 0 6px -6px" data-act="pickEnvFile">Elegir un .env que ya existe</button><label class="opt" style="margin:0"><input type="checkbox" id="e-envFull" data-e="envFull" ${e.envFull ? 'checked' : ''}><span>Escribir también host, puerto, base y usuario</span></label><div class="envfile" id="envPrev"></div><p class="hint" style="margin-top:6px">La clave queda en texto plano. Las demás líneas del archivo no se tocan.</p></div>` : ''}</div></div>`}</div>
    <div class="f w"><label class="opt"><input type="checkbox" id="e-vpn" data-e="vpn" ${e.vpn ? 'checked' : ''}><span><b>Necesita VPN</b><span class="hint">Si no responde, la app te recuerda conectarla.</span></span></label>
      <label class="opt" style="margin:0"><input type="checkbox" id="e-dest" data-e="dest" ${e.dest ? 'checked' : ''}><span><b>Permitir restaurar aquí (reemplaza la base)</b><span class="hint">${e.kind === 'prod' ? 'Producción viene protegida. Para permitirlo hay que escribir el host.' : 'Aparece como destino en Traspaso.'}</span></span></label></div>
    <div class="formfoot"><button class="btn" data-act="paste">Pegar URL o .env</button><button class="btn" data-act="test">Probar conexión</button><span class="sp msg ${ui.msg?.ok ? 'good' : 'bad'}" role="status">${esc(ui.msg?.t || '')}</span><button class="btn bad" data-act="delEnv">${e.isNew ? 'Descartar' : 'Eliminar'}</button><button class="btn pri" data-act="saveEnv" id="saveEnv">Guardar</button></div>
  </div></div>`;
}
function paintEnv() {
  const p = project(); if (!p || ui.tab !== 'envs') return;
  const e = currentEnv(p); if (!e) return;
  if ($('#envPrev')) $('#envPrev').textContent = `# ${e.envFile || 'archivo.env'}\n${envLines(e)}`;
  $('#saveEnv').disabled = !isDirty(p, e.id);
  const st = document.querySelector(`[data-state="${e.id}"]`); if (st) st.textContent = envState(p, e.id, e);
}
/** A draft as the engine expects it: no password and no interface-only fields. */
function plain(e) { const { pw, isNew, unlock, ...rest } = e; return { ...rest, id: isNew ? '' : e.id }; }

/* ---------- History ---------- */
function histView(p) {
  const all = runs[p.id] || [], rows = all.filter(h => ui.filter === 'all' || (ui.filter === 'agents' ? h.by : (ui.filter === 'ok') === (h.status === 'ok')));
  const st = { ok: 'Completado', fail: 'Falló', cancel: 'Cancelado' };
  const title = h => h.by ? h.title : h.src && h.dst ? `${h.src} a ${h.dst}` : h.dst ? `Restauración en ${h.dst}` : `Respaldo de ${h.src}`;
  return `<div class="hbar"><span>${rows.length} ${rows.length === 1 ? 'registro' : 'registros'}</span><label for="filter">Mostrar</label>${dd('filter', ui.filter, [{ v: 'all', t: 'Todos' }, { v: 'ok', t: 'Completados' }, { v: 'bad', t: 'Fallidos y cancelados' }, { v: 'agents', t: 'Pedidos de agentes' }])}</div>
  ${rows.map(h => { const open = ui.open === h.id, has = files(p).some(f => f.name === h.file);
    return `<div class="hrow"><button id="h-${h.id}" data-h="${h.id}" aria-expanded="${open}"><span>${when(h.at)}</span><span style="min-width:0"><b>${esc(title(h))}</b><small>${esc(h.by ? `Pedido por ${h.by}` : h.file || 'Sin archivo')}</small></span><span>${h.bytes ? size(h.bytes) : ''}</span><span>${duration(h.secs)}</span><span class="st-${h.status}">${st[h.status] || esc(h.status)}</span></button>
    ${open ? `<div class="hdet">${h.message ? `<p class="msg bad">${esc(h.message)}</p>` : ''}<pre class="log" tabindex="0">${esc(logs[h.id] ?? 'Cargando…')}</pre><div class="acts">${has ? `<button class="btn" data-use="${esc(h.file)}">Restaurar este respaldo</button><button class="btn" data-reveal="${esc(h.file)}">${snap.os === 'macos' ? 'Mostrar en Finder' : 'Mostrar en el Explorador'}</button>` : ''}${h.by ? '' : `<button class="btn" data-again="${h.id}">Preparar de nuevo</button>`}</div></div>` : ''}</div>`; }).join('')
  || `<div class="empty">${all.length ? 'Nada coincide con el filtro.' : 'Aquí aparecerá cada respaldo, restauración y pedido de un agente, con su registro.'}</div>`}`;
}

/* ---------- Running ---------- */
async function start() {
  if (running()) return;
  if (ui.page === 'engram') return mem.start();
  const p = project(), { r, s, d } = ends(p), passwords = {};
  if (checks(p).some(x => x.st === 'no')) return;
  for (const e of [s, d].filter(x => x?.store === 'ask')) {
    const pw = await ask({ title: `Clave de ${e.name}`, html: `Para <code>${esc(e.user)}@${esc(addr(e))}</code>. No se guarda.`, ok: 'Continuar', field: 'Clave', secret: true });
    if (!pw) return; passwords[e.id] = pw;
  }
  let confirm = '';
  if (d) {
    const word = confirmWord(d);
    confirm = await ask({ title: `${r.keep ? 'Restaurar encima de' : 'Reemplazar'} ${d.name}`, html: `${r.keep ? 'Se sobrescriben los datos de' : 'Se borra todo el contenido de'} <code>${esc(addr(d))}/${esc(d.db)}</code>. Para seguir, escribe <code>${esc(word)}</code>`, expect: word, ok: r.keep ? 'Restaurar encima' : 'Reemplazar', danger: true });
    if (!confirm) return;
  }
  if (running()) return;
  const j = job = { page: p.id, mode: r.mode, status: 'run', title: 'Conectando', detail: '', pct: 0, fill: [0, 0], log: [] };
  const events = new core.Channel();
  events.onmessage = e => {
    if (e.type === 'log') j.log.push(e.line);
    else if (j.status === 'run' && !j.stopping) {
      const [what, bytes] = e.detail.split('|');
      Object.assign(j, { pct: e.pct, fill: e.fill }, {
        connect: { title: 'Conectando', detail: what },
        dump: { title: `Respaldando ${s?.name}`, detail: `${what || 'Leyendo el esquema'}, ${size(+bytes)} guardados` },
        verify: { title: 'Comprobando el respaldo', detail: 'Se lee completo para asegurar que sirve' },
        prepare: { title: `Preparando ${d?.name}`, detail: 'Versión, extensiones y permisos' },
        restore: { title: `Restaurando en ${d?.name}`, detail: what },
        check: { title: `Revisando ${d?.name}`, detail: 'Comparando las tablas con el respaldo' },
      }[e.phase]);
    }
    paintSoon();
  };
  render();
  const request = { project: p.id, mode: r.mode, src: r.mode === 'restore' ? '' : r.src, dst: r.mode === 'backup' ? '' : r.dst, dump: r.mode === 'restore' ? r.dump : '', logs: r.logs, keep: r.keep, jobs: r.jobs, grant: d ? (r.grants[r.dst] || '').trim() : '', confirm, passwords };
  try {
    const h = await call('start', { request, events });
    Object.assign(j, h.status === 'ok'
      ? { status: 'ok', file: h.file, pct: 100, fill: [100, 100], title: d ? `Restaurado en ${d.name}` : `Respaldo de ${s.name} listo`, detail: `${h.file}, ${size(h.bytes)}, ${duration(h.secs)}` }
      : { status: h.status, pct: 0, fill: [0, 0], title: h.status === 'cancel' ? 'Cancelado' : 'No se pudo completar', detail: h.message });
    if (h.status === 'ok' && r.mode !== 'restore') r.dump = h.file;
  } catch (e) { Object.assign(j, { status: 'fail', pct: 0, fill: [0, 0], title: 'No se pudo completar', detail: String(e) }); }
  await guarded(loadFiles)(p);
  render();
}

/* ---------- Engram and agents ---------- */
const mem = engram({ call, dialog, Channel: core.Channel, render: () => ui.page === 'engram' && render(), paint: paintSoon, running, job: () => job, setJob: j => job = j, logOpen: () => ui.log, os: () => snap.os });

/** Hears the agents: who is connected, what they did and what they are waiting for. */
async function hear() {
  const [now, asks] = await call('agent_state'), p = project(), changed = now.join() !== live.join(); live = now;
  if (p && ['agents', 'hist'].includes(ui.tab)) {
    const list = await call('history', { project: p.id }), fresh = list[0]?.id !== runs[p.id]?.[0]?.id;
    if (p === project()) {
      runs[p.id] = list;
      if (ui.tab === 'agents' && (changed || fresh) && $('#agst')) $('#agst').innerHTML = agentStatus(p, live, list);
      else if (ui.tab === 'hist' && fresh && !$('#dlg').open && !document.querySelector('.dd[aria-expanded=true]')) render();
    }
  }
  if (asked) { if (!asks.some(a => a.id === asked) && $('#dlg').open) { $('#dlg').close(); toast('El agente dejó de esperar. No se aplicó nada'); } return; }
  if (asks[0] && !$('#dlg').open) guarded(approve)(asks[0]); // not awaited: keep hearing whether the agent is still there
}
async function approve(a) {
  asked = a.id;
  try {
    const yes = await ask(request(a)); asked = ''; // the next dialog is not this one
    const still = (await call('agent_state'))[1].some(x => x.id === a.id);
    if (still) { await call('answer', { id: a.id, yes: !!yes }); toast(yes ? `Aplicando en ${a.env}. El resultado queda en el historial` : 'Pedido rechazado'); }
    else if (yes) toast('El agente ya no esperaba. No se aplicó nada');
  } finally { asked = ''; }
}
event.listen('tauri://drag-enter', () => drop(ui.page === 'engram' && mem.accepts()));
event.listen('tauri://drag-leave', () => drop(false));
event.listen('tauri://drag-drop', guarded(async e => { const ok = ui.page === 'engram' && mem.accepts(); drop(false); if (ok) await mem.add(e.payload.paths); }));
const drop = on => $('#main').classList.toggle('dropping', on);

/* ---------- Actions ---------- */
async function editProject(p, patch) { await call('save_project', { project: { ...p, ...patch } }); await load(); render(); }
const acts = {
  run: start,
  cancel: async () => { if (!running()) return; Object.assign(job, { stopping: true, title: 'Cancelando', detail: job.page === 'engram' ? 'Esperando a que termine el archivo actual' : 'Esperando a que Postgres se detenga' }); paintJob(); await call('cancel'); },
  log: () => { ui.log = !ui.log; render(); if ($('#jl')) $('#jl').scrollTop = 1e7; },
  async newProject() {
    const name = await ask({ title: 'Agregar proyecto', html: 'Un proyecto agrupa los entornos de una misma base.', ok: 'Agregar', field: 'Nombre del proyecto' }); if (!name) return;
    const id = await call('save_project', { project: { name } });
    await load(); ui.page = id; ui.tab = 'envs'; await loadFiles(); acts.newEnv();
  },
  async rename() {
    const p = project(), name = await ask({ title: 'Cambiar nombre del proyecto', html: p.folder ? '' : 'Los respaldos quedan en su carpeta actual.', ok: 'Guardar', field: 'Nombre del proyecto', value: p.name });
    if (name && name !== p.name) await editProject(p, { name, folder: snap.folders[p.id] });
  },
  async delProject() {
    const p = project();
    if (!await ask({ title: `Eliminar ${p.name}`, html: 'Se borran sus entornos y sus claves del llavero. Las bases, los respaldos y los archivos .env no se tocan.', ok: 'Eliminar', danger: true })) return;
    await call('delete_project', { id: p.id }); ui.tab = 'move'; await load(); render();
  },
  async folder() {
    const p = project(), dir = await dialog.open({ directory: true, title: 'Carpeta de respaldos' });
    if (!dir) return; await editProject(p, { folder: dir });
    toast(`${files(p).length} ${files(p).length === 1 ? 'respaldo' : 'respaldos'} en esta carpeta`);
  },
  async toolsDir() { const dir = await dialog.open({ directory: true, title: 'Carpeta con pg_dump, pg_restore y psql' }); if (dir) { await call('set_tools_dir', { dir }); await load(); render(); } },
  async logTables() {
    const p = project(), t = await ask({ title: 'Tablas de log', html: 'Una por línea, con su esquema. Sus datos quedan fuera salvo que los pidas.', ok: 'Guardar', area: 'esquema.tabla', value: p.logTables.join('\n'), optional: true });
    if (t !== null) await editProject(p, { logTables: t.split('\n') });
  },
  newEnv() { const p = project(), e = newEnv(p); ui.drafts[e.id] = e; ui.env[p.id] = e.id; ui.msg = null; render(); $('#e-name')?.focus(); },
  async pickEnvFile() { const f = await dialog.open({ title: 'Archivo .env' }); if (f) { currentEnv(project()).envFile = f; render(); } },
  async paste() {
    const e = currentEnv(project()), t = await ask({ title: 'Pegar URL o .env', html: 'La app completa los campos que reconozca. Nada se guarda hasta que presiones Guardar.', ok: 'Completar campos', area: 'postgres://usuario:clave@host:5432/base\n\no varias líneas DB_HOST=, DB_PORT=, DB_PASSWORD=' });
    if (!t) return; const n = parseEnvText(t, e);
    ui.msg = n ? { ok: true, t: `${n} ${n === 1 ? 'campo completado' : 'campos completados'}` } : { t: 'No encontré datos de conexión en ese texto' }; render();
  },
  async test() {
    const p = project(), e = currentEnv(p); let password = e.pw || null;
    if (e.store === 'ask' && !password) { password = await ask({ title: `Clave de ${e.name || 'este entorno'}`, html: 'Solo para esta prueba. No se guarda.', ok: 'Probar', field: 'Clave', secret: true }); if (!password) return; }
    ui.msg = { ok: true, t: 'Conectando…' }; render();
    const msg = await call('test_env', { project: p.id, env: { ...plain(e), name: e.name || 'Este entorno' }, password }).then(v => ({ ok: true, t: `Conexión correcta. Postgres ${v}` }), x => ({ t: String(x) }));
    if (ui.env[p.id] === e.id) { ui.msg = msg; if (project() === p) render(); }
  },
  async saveEnv() {
    const p = project(), e = currentEnv(p);
    if (!e.name.trim()) e.name = KINDS[e.kind];
    if (e.store === 'env' && !e.envFile.trim()) e.envFile = `${e.kind}.env`;
    const was = byId(p, e.id);
    if (isProtected(was) && (e.kind !== 'prod' || was.host !== e.host.trim() || was.port !== e.port) && e.unlock !== was.host) {
      const typed = await ask({ title: `${was.name} dejará de estar protegido`, html: `La app ya no impedirá escribir en ese servidor. Para confirmarlo, escribe el host actual: <code>${esc(was.host)}</code>`, expect: was.host, ok: 'Confirmar cambio', danger: true });
      if (!typed) return; e.unlock = typed;
    }
    let id;
    try { id = await call('save_env', { project: p.id, env: plain(e), password: e.store === 'ask' ? null : e.pw || null, unlock: e.unlock || null }); }
    catch (x) { ui.msg = { t: String(x) }; return render(); }
    delete ui.drafts[e.id]; ui.env[p.id] = id; ui.msg = null; await load();
    const q = project(), r = route(q); if (!byId(q, r.src)) r.src = id; if (r.dst && !byId(q, r.dst)?.dest) r.dst = '';
    delete reach[id]; render();
    toast(e.store === 'env' ? `Guardado en ${e.envFile}` : e.store === 'keychain' && e.pw ? `Guardado. La clave está en ${keychain()}` : 'Entorno guardado');
  },
  async delEnv() {
    const p = project(), e = currentEnv(p);
    if (!e.isNew) {
      const was = byId(p, e.id), prot = isProtected(was);
      const yes = await ask({ title: `Eliminar ${was.name}`, html: `Se borra esta configuración y su clave del llavero. La base, los respaldos, el historial y los archivos .env no se tocan.${prot ? `<br><br>Ese servidor dejará de estar protegido. Para seguir, escribe <code>${esc(was.host)}</code>` : ''}`, expect: prot ? was.host : undefined, ok: 'Eliminar', danger: true });
      if (!yes) return;
      await call('delete_env', { project: p.id, id: e.id, unlock: prot ? yes : null });
    }
    delete ui.drafts[e.id]; delete ui.env[p.id]; ui.msg = null; await load();
    const q = project(), r = route(q); if (!byId(q, r.src)) r.src = q.envs[0]?.id || ''; if (!byId(q, r.dst) || r.dst === r.src) r.dst = '';
    render();
  },
};
const goEnv = id => { const p = project(); if (byId(p, id)) ui.env[p.id] = id; ui.tab = 'envs'; ui.msg = null; render(); };
function reuse(x) {
  if (running()) return toast('Espera a que termine el traspaso en curso');
  const p = project(), r = route(p);
  if (x.use) { setMode(p, 'restore'); r.dump = x.use; }
  else {
    const h = runs[p.id].find(y => y.id === x.again);
    if (h.srcId && byId(p, h.srcId)) r.src = h.srcId; if (h.dstId && byId(p, h.dstId)?.dest) r.dst = h.dstId;
    if (files(p).some(f => f.name === h.file)) r.dump = h.file;
    setMode(p, h.srcId && h.dstId ? 'both' : h.dstId ? 'restore' : 'backup');
  }
  job = null; ui.tab = 'move'; render();
}
document.addEventListener('click', guarded(async ev => {
  const b = ev.target.closest('button'); if (!b || b.closest('dialog') || b.classList.contains('dd')) return; const x = b.dataset;
  if (x.act) return acts[x.act]();
  if (x.copy) { try { await navigator.clipboard.writeText(x.copy); toast('Comando copiado'); } catch { toast('No se pudo copiar. Selecciónalo a mano'); } return; }
  if (ui.page === 'engram' && (x.mtab || x.drop || x.memAct)) return mem.click(x);
  if (x.page === 'engram') { ui.page = 'engram'; render(); return mem.open(); }
  if (x.page) { ui.page = x.page; ui.msg = null; ui.open = null; render(); await loadFiles(); return render(); }
  if (x.tab) { ui.tab = x.tab; ui.msg = null; render(); if (x.tab !== 'envs') { await loadFiles(); render(); } return; }
  if (x.mode) { if (running()) return; setMode(project(), x.mode); job = null; return render(); }
  if (x.goenv) return goEnv(x.goenv);
  if (x.env) { ui.env[ui.page] = x.env; ui.msg = null; return render(); }
  if (x.h) { ui.open = ui.open === x.h ? null : x.h; render(); if (ui.open && logs[x.h] === undefined) { logs[x.h] = await call('run_log', { id: x.h }); render(); } return; }
  if (x.reveal) return call('reveal', { project: ui.page, file: x.reveal });
  if (x.use || x.again) reuse(x);
}));
document.addEventListener('input', ev => {
  const t = ev.target, k = t.dataset?.e, p = project(); if (ui.page === 'engram') return mem.input(t); if (!p) return;
  if (k && ['text', 'number', 'password'].includes(t.type)) { const e = currentEnv(p); e[k] = t.type === 'number' ? Math.min(65535, Math.max(0, Math.trunc(+t.value) || 0)) : t.value; if (k === 'pw' && !t.value) delete e.pw; paintEnv(); }
  if (t.id === 'jobs') route(p).jobs = Math.min(16, Math.max(1, Math.trunc(+t.value) || 1));
  if (t.id === 'grant') route(p).grants[route(p).dst] = t.value; // a role belongs to one server
});
const changed = guarded(async t => {
  const p = project();
  if (t.id === 'filter') { ui.filter = t.value; return render(); }
  if (ui.page === 'engram') return mem.change(t);
  if (!p) return;
  if (t.id === 'ag-on' || t.dataset.ag) {
    const agents = await toggled(p, t, ask).catch(() => null);
    if (agents) try { await call('set_agents', { project: p.id, agents }); } finally { await load(); }
    return render();
  }
  const r = route(p);
  if (['src', 'dst', 'dump'].includes(t.id)) { r[t.id] = t.value; if (r.mode === 'both' && r.src === r.dst) setMode(p, 'both'); if (!running()) job = null; return render(); }
  if (t.dataset.r) { r[t.dataset.r] = t.checked; return render(); }
  const k = t.dataset.e; if (!k || ['text', 'number', 'password'].includes(t.type)) return;
  const e = currentEnv(p);
  if (k === 'dest' && t.checked && e.kind === 'prod') {
    t.checked = false;
    if (!e.host.trim()) { ui.msg = { t: 'Completa el host primero' }; return render(); }
    const typed = await ask({ title: 'Permitir escribir en producción', html: `Un traspaso podría borrar datos reales. Para permitirlo, escribe <code>${esc(e.host.trim())}</code>`, expect: e.host.trim(), ok: 'Permitir', danger: true });
    if (!typed) return; e.unlock = typed; e.dest = true; return render();
  }
  e[k] = t.type === 'checkbox' ? t.checked : t.value;
  if (k === 'kind') { if (t.value === 'prod') e.dest = false; else if (e.isNew) e.dest = true; }
  render();
});
document.addEventListener('change', ev => changed(ev.target));
on.change = changed;
on.act = (id) => goEnv(route(project())[id]);

event.listen('close-blocked', () => toast('Hay un traspaso en curso. Cancélalo antes de cerrar.'));
setInterval(() => { if (!document.hidden) probe(); }, 5000);
let hearing = false;
setInterval(async () => { if (hearing) return; hearing = true; try { await hear(); } catch { /* shown when the app opens */ } hearing = false; }, 1500);
load().then(render, e => { $('#main').innerHTML = `<div class="welcome"><h1>No se pudo abrir</h1><p>${esc(e)}</p></div>`; });
