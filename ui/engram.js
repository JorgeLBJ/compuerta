import { esc } from './format.js';

export const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
const INSTALL = 'brew install gentleman-programming/tap/engram';

/** The Engram screen. `app` gives what it shares with the rest of the window. */
export function engram(app) {
  const ui = { tab: 'out', list: undefined, error: '', loading: false, q: '', zero: false, pick: new Set(), files: [] };
  const good = () => ui.files.filter(f => f.ok);

  async function load() {
    if (ui.loading) return;
    ui.loading = true; ui.error = ''; app.render();
    // undefined: not read yet. null: Engram is not installed.
    try { ui.list = await app.call('engram_projects'); } catch (e) { ui.error = String(e); ui.list = undefined; }
    ui.loading = false;
    const names = new Set((ui.list || []).map(m => m.name)); for (const m of ui.pick) if (!names.has(m)) ui.pick.delete(m);
    app.render();
  }
  function rows() {
    const q = ui.q.trim().toLowerCase(), off = app.running() ? 'disabled' : '';
    const list = ui.list.filter(m => (m.count || ui.zero) && m.name.toLowerCase().includes(q));
    return list.map(m => `<label title="${esc(m.name)}"><input type="checkbox" data-mem="${esc(m.name)}" ${ui.pick.has(m.name) ? 'checked' : ''} ${off}><span class="mn">${esc(m.name)}</span><span class="mc">${m.count}</span></label>`).join('')
      || `<p class="hint" style="padding:14px 0">Ningún proyecto coincide con «${esc(ui.q)}».</p>`;
  }
  const bar = label => `<div class="run k-local"><div aria-live="polite"><div class="t" id="jt"></div><div class="d" id="jd"></div></div>
    <div class="acts"><button class="btn txt" data-act="log" id="logb">${app.logOpen() ? 'Ocultar registro' : 'Ver registro'}</button><button class="btn" data-act="cancel" id="cancel">Cancelar</button><button class="btn pri" data-act="run" id="go">${esc(label)}</button></div>
    <div class="bar"><i id="jb"></i></div></div>${app.logOpen() ? '<pre class="log" id="jl" tabindex="0"></pre>' : ''}`;

  function body() {
    const off = app.running() ? 'disabled' : '', out = ui.tab === 'out';
    if (ui.error) return [`<div class="state"><h1>No se pudo leer Engram</h1><p>${esc(ui.error)}</p><div class="acts"><button class="btn" data-mem-act="load">Intentar de nuevo</button></div></div>`];
    if (ui.list === undefined) return [out ? `<p class="hint" role="status" style="margin-bottom:16px">Buscando proyectos en Engram…</p><div class="plist sk" aria-hidden="true">${Array.from({ length: 18 }, (_, i) => `<i style="width:${[78, 62, 88, 54, 70][i % 5]}%"></i>`).join('')}</div>` : '<p class="hint" role="status">Buscando Engram…</p>'];
    if (ui.list === null) return [`<div class="state"><h1>No encontramos Engram</h1><p>${out ? 'Sin él no hay memorias que exportar desde este equipo.' : 'Hace falta para importar memorias en este equipo.'} El resto de Compuerta funciona igual.</p>
      ${app.os() === 'macos' ? `<p class="hint">Instálalo con este comando:</p><div class="cmd"><code>${INSTALL}</code><button class="btn" data-copy="${INSTALL}">Copiar</button></div>` : '<button class="btn pri" data-mem-act="site">Abrir la página de descarga</button>'}
      <div class="acts"><button class="btn" data-mem-act="load">Buscar de nuevo</button><button class="btn" data-mem-act="find">Elegir dónde está</button></div></div>`];
    if (!out) {
      if (!ui.files.length) return ['<div class="state drop"><h1>Arrastra aquí los archivos exportados</h1><p>Son los archivos JSON que creaste en el otro equipo. Puedes soltar varios a la vez.</p><button class="btn pri" data-mem-act="choose">Elegir archivos</button></div>'];
      const total = good().reduce((a, f) => a + f.count, 0);
      return [`<p class="hint" style="margin-bottom:12px">Se suman a las memorias de este equipo. Las que ya tienes no se repiten.</p><div class="impl">${ui.files.map((f, i) => `<div><span style="min-width:0"><b>${esc(f.name)}</b><span class="hint ${f.ok ? '' : 'msg bad'}">${f.ok ? `Proyecto ${esc(f.project)}` : 'No es una exportación de Engram. Se omitirá.'}</span></span><span class="mc">${f.ok ? plural(f.count, 'memoria', 'memorias') : ''}</span><button class="btn txt" data-drop="${i}" aria-label="Quitar ${esc(f.name)}" ${off}>Quitar</button></div>`).join('')}</div>
        <button class="btn" style="margin-top:14px" data-mem-act="choose" ${off}>Agregar más archivos</button><span class="hint" style="margin-left:12px">o arrástralos aquí</span>`, bar(`Importar ${plural(total, 'memoria', 'memorias')}`)];
    }
    const empty = ui.list.filter(m => !m.count).length, full = ui.list.length - empty;
    if (!full) return ['<div class="state"><h1>Engram todavía no tiene memorias</h1><p>Cuando tus agentes guarden algo, sus proyectos aparecerán aquí. Si las tienes en otro equipo, usa Importar.</p></div>'];
    return [`<div class="mbar"><input class="in" id="m-q" type="search" placeholder="Buscar entre ${full} proyectos" aria-label="Buscar proyecto" value="${esc(ui.q)}" autocomplete="off" spellcheck="false">${empty ? `<label><input type="checkbox" id="m-zero" ${ui.zero ? 'checked' : ''}> Mostrar también ${empty} sin memorias</label>` : ''}<button class="btn txt" data-mem-act="load" ${off}>Actualizar</button></div>
      <div class="plist" id="m-list">${rows()}</div>`, bar(`Exportar ${plural(ui.pick.size, 'proyecto', 'proyectos')}`)];
  }

  async function add(paths) {
    if (app.running() || !paths?.length) return;
    for (const f of await app.call('engram_inspect', { paths })) { const i = ui.files.findIndex(x => x.path === f.path); i < 0 ? ui.files.push(f) : ui.files[i] = f; }
    app.setJob(null); app.render();
  }
  async function start() {
    const out = ui.tab === 'out';
    if (app.running() || (out ? !ui.pick.size : !good().length)) return;
    let dir = '';
    if (out) { dir = await app.dialog.open({ directory: true, title: 'Carpeta para las memorias exportadas' }); if (!dir) return; }
    const j = { page: 'engram', kind: ui.tab, status: 'run', title: out ? 'Exportando memorias' : 'Importando memorias', detail: '', pct: 0, fill: [0, 0], log: [] };
    app.setJob(j);
    const events = new app.Channel();
    events.onmessage = e => { if (e.type === 'log') j.log.push(e.line); else if (j.status === 'run' && !j.stopping) Object.assign(j, { pct: e.pct, detail: e.detail }); app.paint(); };
    app.render();
    try {
      if (out) {
        const made = await app.call('engram_export', { projects: [...ui.pick], dir, events });
        Object.assign(j, { status: 'ok', title: 'Memorias exportadas', detail: `${plural(made.length, 'archivo', 'archivos')} en ${dir}` });
      } else {
        const list = good(), total = list.reduce((a, f) => a + f.count, 0);
        await app.call('engram_import', { paths: list.map(f => f.path), events });
        Object.assign(j, { status: 'ok', title: 'Memorias importadas', detail: `${plural(total, 'memoria', 'memorias')} de ${plural(list.length, 'archivo', 'archivos')}` });
        ui.files = [];
      }
      j.pct = 100;
    } catch (e) { Object.assign(j, { status: 'fail', title: j.stopping ? 'Cancelado' : 'No se pudo completar', detail: String(e), pct: 0 }); }
    if (!out) await load();
    app.render();
  }

  return {
    start, load, add,
    view() {
      const tab = (k, t) => `<button role="tab" id="mtab-${k}" data-mtab="${k}" aria-selected="${ui.tab === k}">${t}</button>`, [main, foot = ''] = body();
      return `<div class="tabs" role="tablist">${tab('out', 'Exportar')}${tab('in', 'Importar')}</div><div class="body" role="tabpanel" aria-labelledby="mtab-${ui.tab}">${main}</div>${!foot && app.job()?.kind === ui.tab ? bar('Importar') : foot}`;
    },
    open() { if (ui.list === undefined && !ui.error) load(); },
    /** Files can be dropped anywhere on the import tab. */
    accepts: () => ui.tab === 'in' && !!ui.list && !app.running(),
    job: () => app.job()?.page === 'engram' && app.job().kind === ui.tab ? app.job() : null,
    ready: () => ui.tab === 'in' ? [good().length > 0, ui.files.length ? 'Revisa los archivos.' : 'Agrega archivos para importar.', 'Ningún archivo se puede importar.'] : [ui.pick.size > 0, 'Se crea un archivo por proyecto.', 'Elige al menos un proyecto.'],
    tab: () => ui.tab,
    click(x) {
      if (x.mtab) { ui.tab = x.mtab; app.render(); return true; }
      if (x.drop) { if (!app.running()) { ui.files.splice(+x.drop, 1); app.setJob(null); app.render(); } return true; }
      const act = { load, site: () => app.call('engram_site'),
        choose: async () => add([await app.dialog.open({ multiple: true, title: 'Archivos exportados de Engram', filters: [{ name: 'JSON', extensions: ['json'] }] })].flat().filter(Boolean)),
        find: async () => { const path = await app.dialog.open({ title: 'Programa engram' }); if (path) { await app.call('set_engram', { path }); await load(); } } }[x.memAct];
      return act ? (act() ?? true) : false;
    },
    input(t) { if (t.id !== 'm-q') return false; ui.q = t.value; document.querySelector('#m-list').innerHTML = rows(); return true; },
    change(t) {
      if (t.id === 'm-zero') { ui.zero = t.checked; app.render(); return true; }
      if (t.dataset.mem === undefined) return false;
      t.checked ? ui.pick.add(t.dataset.mem) : ui.pick.delete(t.dataset.mem);
      if (!app.running()) app.setJob(null);
      document.querySelector('#go').textContent = `Exportar ${plural(ui.pick.size, 'proyecto', 'proyectos')}`; app.paint(); return true;
    },
  };
}
