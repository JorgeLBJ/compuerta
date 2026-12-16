import { esc, when } from './format.js';

const PERMS = { query: ['Consultar', 'Solo lectura'], test: ['Probar scripts', 'En una copia temporal'], apply: ['Aplicar scripts', 'Cambia la base'] };
const list = (p, k) => p.agents[k] || [];
const has = (p, e, k) => list(p, k).includes(e.id);

export const command = (program, os) => `claude mcp add --scope user compuerta -- ${os === 'windows' || /\s/.test(program) ? `"${program}"` : program} mcp`;

function state(p, live, runs) {
  const last = (runs || []).find(r => r.by), note = last ? `Último pedido: ${when(last.at)}, ${last.title}` : 'Aquí verás qué fue lo último que pidió.';
  if (!p.agents.on) return ['', 'Los agentes están desactivados en este proyecto', 'Cualquier pedido se rechaza.'];
  if (live.length) return ['on', `${live.join(', ')} ${live.length === 1 ? 'conectado' : 'conectados'}`, note];
  return ['', last ? 'Ningún agente conectado ahora' : 'Ningún agente se ha conectado todavía', note];
}
export const status = (p, live, runs) => { const [on, t, h] = state(p, live, runs); return `<div class="agst ${on}" role="status"><i aria-hidden="true"></i><span><b>${esc(t)}</b><span class="hint">${esc(h)}</span></span>${(runs || []).some(r => r.by) ? '<button class="btn" data-tab="hist">Ver historial</button>' : ''}</div>`; };

export function agentView(p, { live, runs, program, os }) {
  const on = p.agents.on, dis = on ? '' : 'disabled';
  const cell = (e, k) => e.kind === 'prod' && k !== 'query' ? '<span class="hint">No disponible</span>'
    : `<span><input type="checkbox" role="switch" class="sw" id="ag-${k}-${e.id}" data-ag="${e.id}" data-k="${k}" aria-label="${PERMS[k][0]} en ${esc(e.name)}" ${has(p, e, k) ? 'checked' : ''} ${dis}>${k === 'apply' && has(p, e, k) ? `<label class="noask"><input type="checkbox" id="ag-noAsk-${e.id}" data-ag="${e.id}" data-k="noAsk" ${has(p, e, 'noAsk') ? 'checked' : ''} ${dis}> Sin preguntarme</label>` : ''}</span>`;
  const asks = p.envs.filter(e => e.store === 'ask').map(e => e.name);
  return `<div class="swrow"><input type="checkbox" role="switch" class="sw" id="ag-on" ${on ? 'checked' : ''}><label for="ag-on"><b>Permitir agentes en ${esc(p.name)}</b><span class="hint">Usan tus entornos a través de la app. Nunca reciben las claves.</span></label></div>
  ${p.envs.length ? `<div class="perm"><div><b>Entorno</b>${Object.values(PERMS).map(([t, h]) => `<span><b>${t}</b><span class="hint">${h}</span></span>`).join('')}</div>
    ${p.envs.map(e => `<div class="k-${e.kind}"><span class="en"><span class="dot"></span>${esc(e.name)}</span>${Object.keys(PERMS).map(k => cell(e, k)).join('')}</div>`).join('')}</div>
    <ul class="notes"><li>Con Consultar, el agente lee los datos que devuelve la base, incluidos los personales.</li>${p.envs.some(e => e.kind === 'prod') ? '<li>Producción solo acepta consultas, y con una cuenta de solo lectura.</li>' : ''}${asks.length ? `<li>${esc(asks.join(', '))}: la clave se pide cada vez, así que los agentes no pueden usarlo. Guárdala en Entornos si quieres permitirlo.</li>` : ''}</ul>`
    : '<p class="hint" style="margin-bottom:26px">Agrega un entorno para darle permisos.</p>'}
  <div id="agst">${status(p, live, runs)}</div>
  <h3 style="margin-bottom:2px">Conectar Claude Code</h3><p class="hint">Ejecuta esto una sola vez en tu terminal. No usa ningún puerto: Claude Code inicia Compuerta cuando la necesita.</p>
  <div class="cmd"><code>${esc(command(program, os))}</code><button class="btn" data-copy="${esc(command(program, os))}">Copiar</button></div>`;
}

/** The permissions after touching a switch, or null when the person backs out. */
export async function toggled(p, t, ask) {
  const a = structuredClone(p.agents);
  if (t.id === 'ag-on') {
    a.on = t.checked;
    // The first time, start with what cannot change any environment.
    if (a.on && !['query', 'test', 'apply'].some(k => list(p, k).length)) { a.query = p.envs.filter(e => e.kind === 'local').map(e => e.id); a.test = p.envs.filter(e => e.kind !== 'prod').map(e => e.id); }
    return a;
  }
  const e = p.envs.find(x => x.id === t.dataset.ag), k = t.dataset.k;
  if (t.checked) {
    const warn = k === 'query' && e.kind === 'prod' ? { title: 'Permitir consultas en producción', html: 'El agente podrá leer datos reales de tus clientes. No podrá modificar nada.', ok: 'Permitir consultas' }
      : k === 'noAsk' ? { title: `Aplicar en ${e.name} sin preguntarte`, html: `El agente podrá cambiar o borrar datos de <code>${esc(e.host)}:${esc(e.port)}/${esc(e.db)}</code> sin que lo apruebes. Cada pedido queda en el historial.`, ok: 'Aplicar sin preguntar' } : null;
    if (warn && !await ask({ ...warn, danger: true })) return null;
  }
  a[k] = list(p, k).filter(id => id !== e.id).concat(t.checked ? e.id : []);
  if (k === 'apply' && !t.checked) a.noAsk = list(p, 'noAsk').filter(id => id !== e.id);
  return a;
}

/** What the person sees before accepting. The text shown is the text that will run. */
export const request = a => ({
  title: `${a.client} quiere aplicar ${a.files.length === 1 ? '1 script' : `${a.files.length} scripts`} en ${a.env}`, no: 'Rechazar', ok: `Aplicar en ${a.env}`, danger: true, wide: true,
  html: `${esc(a.project)}, <code>${esc(a.target)}</code><div class="files">${a.files.map(f => `<details ${a.files.length === 1 ? 'open' : ''}><summary>${esc(f.name)}</summary><pre tabindex="0">${esc(f.sql)}</pre></details>`).join('')}</div><span class="msg ${a.tested ? 'good' : 'bad'}">${a.tested ? 'Ya se probaron sin errores en una copia temporal.' : 'No se probaron antes en una copia.'}</span>`,
});
