// Takes the README screenshots: the real interface in a browser, with an invented backend.
// Nothing here connects to a database. Run: npm run shots
import { chromium } from 'playwright-core';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), img = join(root, 'docs/img');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const only = process.argv[2];

/** Runs inside the page, before the app. Stands in for the Tauri side with example data. */
function backend() {
  const env = o => ({ port: 5432, db: 'tienda', user: 'postgres', ssl: 'require', store: 'keychain', envFile: '', envVar: 'DB_PASSWORD', envFull: false, vpn: false, dest: true, hasPw: true, ...o });
  const projects = [
    { id: 'p1', name: 'Tienda', folder: '', logTables: ['ventas.registro_accesos', 'ventas.eventos_web'], agents: { on: true, query: ['local'], test: ['dev', 'local'], apply: ['dev', 'local'], noAsk: ['local'] }, envs: [
      env({ id: 'prod', name: 'Producción', kind: 'prod', host: 'prod.db.ejemplo.com', user: 'solo_lectura', dest: false, vpn: true }),
      env({ id: 'dev', name: 'Dev', kind: 'dev', host: 'dev.db.ejemplo.com', vpn: true }),
      env({ id: 'local', name: 'Local', kind: 'local', host: 'localhost', port: 5434, ssl: 'disable', store: 'env', envFile: 'local.env', envFull: true }),
    ] },
    { id: 'p2', name: 'Reservas', folder: '', logTables: [], agents: { on: false, query: [], test: [], apply: [], noAsk: [] }, envs: [env({ id: 'r1', name: 'Producción', kind: 'prod', host: 'reservas.db.ejemplo.com', dest: false })] },
  ];
  const MB = 2 ** 20, f = (d, mb) => ({ name: `tienda_${d}.dump`, bytes: mb * MB, at: '2026-12-15T10:00:00' });
  const files = [f('20261215_093012', 412.6), f('20261212_181544', 409.1), f('20261205_090231', 398.7), f('20261128_170905', 391.2)];
  const run = (id, at, src, dst, file, secs, status = 'ok', message = '') => ({ id, at, src, dst, srcId: '', dstId: '', file: file?.name || '', bytes: file?.bytes || 0, secs, status, message });
  const history = [
    { ...run('0', '2026-12-15T15:41:20', '', '', null, 4), by: 'Claude Code', title: 'Prueba de 2 scripts para Dev' },
    run('1', '2026-12-15T09:30:12', 'Producción', 'Local', files[0], 342), run('2', '2026-12-12T18:40:03', '', 'Dev', files[1], 287),
    run('3', '2026-12-12T18:15:44', 'Producción', '', files[1], 164), run('4', '2026-12-08T11:22:10', 'Producción', 'Dev', null, 12, 'fail', 'No responde dev.db.ejemplo.com:5432. Este entorno necesita VPN: revisa que esté conectada'),
    run('5', '2026-12-05T09:02:31', 'Producción', 'Local', files[2], 331), run('6', '2026-11-28T17:09:05', 'Producción', '', files[3], 158),
  ];
  const log = ['pg_dump prod.db.ejemplo.com:5432/tienda', 'pg_dump: dumping contents of table "ventas.pedidos"', 'pg_dump: dumping contents of table "ventas.productos"', 'pg_restore localhost:5434/tienda', 'pg_restore: finished item 3412 TABLE DATA pedidos', 'pg_restore: finished item 3590 INDEX pedidos_fecha_idx', 'ANALYZE: terminado'].join('\n');
  const api = {
    snapshot: () => ({ config: { projects, toolsDir: '' }, folders: { p1: 'C:\\Users\\tu-usuario\\Compuerta\\Tienda', p2: 'C:\\Users\\tu-usuario\\Compuerta\\Reservas' }, tools: 'Postgres 18.3', toolsError: null, os: 'windows', program: 'C:\\Users\\tu-usuario\\AppData\\Local\\Compuerta\\compuerta.exe' }),
    dumps: a => a.project === 'p1' ? files : [], history: a => a.project === 'p1' ? history : [], run_log: () => log, reach: () => null, answer: () => null,
    agent_state: () => [['Claude Code'], window.asking ? [{ id: 'a', project: 'Tienda', client: 'Claude Code', env: 'Dev', target: 'dev.db.ejemplo.com:5432/tienda', tested: true, files: [{ name: '014_descuentos.sql', sql: 'ALTER TABLE ventas.pedidos\n  ADD COLUMN descuento numeric(10,2) NOT NULL DEFAULT 0;\n\nCREATE INDEX pedidos_descuento_idx\n  ON ventas.pedidos (descuento) WHERE descuento > 0;' }, { name: '015_permisos.sql', sql: 'GRANT SELECT ON ventas.pedidos TO reportes;' }] }] : []],
    engram_projects: () => [['tienda', 412], ['tienda-api', 268], ['reservas', 190], ['panel-ventas', 143], ['app-movil', 97], ['reportes', 64], ['sitio-web', 52], ['facturacion', 38], ['notificaciones', 21], ['infraestructura', 14], ['pruebas', 0], ['borrador', 0]].map(([name, count]) => ({ name, count })),
    start: a => new Promise(() => { // never ends: the picture is taken halfway
      const send = e => a.events.onmessage(e);
      log.split('\n').slice(0, 5).forEach(line => send({ type: 'log', line }));
      send({ type: 'progress', phase: 'restore', detail: 'TABLE DATA pedidos', pct: 72, fill: [100, 46] });
    }),
  };
  window.__TAURI__ = { core: { invoke: async (c, a) => { if (!api[c]) throw `Not simulated: ${c}`; return api[c](a); }, Channel: class {} }, dialog: {}, event: { listen() {} } };
}

const SHOTS = {
  traspaso: async p => { await p.click('#mode-both'); await p.click('#go'); await p.fill('#dlgI', 'CONFIRMAR'); await p.click('#dlgOk'); await p.waitForFunction(() => /^Restaurando/.test(document.querySelector('#jt').textContent)); },
  restaurar: async p => { await p.click('#mode-restore'); await p.click('#dump'); await p.waitForSelector('#menu [role=option]'); },
  confirmar: async p => { await p.click('#mode-restore'); await p.click('#dst'); await p.click('#menu [role=option]:has-text("Dev")'); await p.click('#go'); await p.fill('#dlgI', 'dev.db.ejem'); },
  entornos: async p => { await p.click('#tab-envs'); },
  historial: async p => { await p.click('#tab-hist'); await p.click('#h-1'); await p.waitForFunction(() => /pg_dump/.test(document.querySelector('.hdet pre').textContent)); },
  agentes: async p => { await p.click('#tab-agents'); await p.waitForSelector('.agst.on', { timeout: 8000 }); },
  aprobar: async p => { await p.click('#tab-agents'); await p.evaluate(() => { window.asking = true; }); await p.waitForSelector('#dlg[open]', { timeout: 8000 }); await p.click('summary >> nth=0'); },
  engram: async p => { await p.click('[data-page=engram]'); for (const m of ['tienda', 'tienda-api', 'reservas']) await p.click(`[data-mem="${m}"]`); },
};

const browser = await chromium.launch({ channel: process.env.SHOTS_BROWSER || 'chrome' });
try {
  const ctx = await browser.newContext({ viewport: { width: 1120, height: 780 }, deviceScaleFactor: 2, locale: 'es', reducedMotion: 'reduce' });
  await ctx.addInitScript(backend);
  await ctx.route('http://app.test/**', r => {
    const file = join(root, 'ui', new URL(r.request().url()).pathname);
    return existsSync(file) ? r.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] }) : r.fulfill({ status: 404 });
  });
  const icon = readFileSync(join(root, 'src-tauri/icons/128x128.png')).toString('base64');
  for (const [name, steps] of Object.entries(SHOTS).filter(([n]) => !only || n === only)) {
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.setFixedTime(new Date('2026-12-15T16:00:00'));
    await page.goto('http://app.test/index.html');
    await page.waitForSelector('.checks li.ok'); await steps(page); await page.waitForTimeout(500);
    if (errors.length) throw new Error(`${name}: ${errors[0]}`);
    const shot = (await page.screenshot()).toString('base64'); await page.close();

    const frame = await browser.newPage({ viewport: { width: 1280, height: 972 }, deviceScaleFactor: 1.5 });
    await frame.setContent(`<style>
      body { margin: 0; height: 100vh; display: grid; place-items: center; background: radial-gradient(90% 120% at 15% 0%, #4C86EC, transparent 70%), radial-gradient(70% 90% at 100% 100%, #2FAE86, transparent 65%), #1C469C; }
      .w { width: 1120px; border-radius: 12px; overflow: hidden; box-shadow: 0 30px 70px rgba(8,24,64,.45), 0 4px 14px rgba(8,24,64,.3); background: #fff; }
      .t { height: 38px; display: flex; align-items: center; gap: 9px; padding: 0 14px; font: 13px "Segoe UI", system-ui, sans-serif; color: #1B2430; border-bottom: 1px solid #D5DAE1; }
      img { display: block; width: 100%; } .t img { width: 18px; }
    </style><div class="w"><div class="t"><img src="data:image/png;base64,${icon}">Compuerta</div><img src="data:image/png;base64,${shot}"></div>`);
    await frame.waitForFunction(() => [...document.images].every(i => i.complete && i.naturalWidth));
    await frame.screenshot({ path: join(img, `${name}.png`) }); await frame.close();
    console.log(`docs/img/${name}.png`);
  }
} finally { await browser.close(); }
