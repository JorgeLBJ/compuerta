// Drives the real Windows build against simulated production, dev and local servers in
// throwaway containers. `npm run build` first, then `npm run smoke`. Needs Docker.
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const EXE = process.env.SMOKE_EXE || 'src-tauri/target/release/compuerta.exe', CDP = 9337, IMAGE = 'pgvector/pgvector:pg16';
const PW = { prod: "Pr0d#'x $y", dev: 'dev-secret-1', local: 'local-secret-1' };
const PORT = { prod: 56451, dev: 56452, local: 56453 };
const box = k => `compuerta-smoke-${k}`;
const data = mkdtempSync(join(tmpdir(), 'compuerta-smoke-')), folder = join(data, 'Compuerta', 'Tienda');
const wait = ms => new Promise(r => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sql = (k, db, q) => docker('exec', box(k), 'psql', '-U', 'postgres', '-d', db, '-qtAX', '-v', 'ON_ERROR_STOP=1', '-c', q);
const ready = async k => { for (let i = 0; i < 120; i++) { try { docker('exec', box(k), 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'); return; } catch { await wait(500); } } throw new Error(`${k} did not start`); };
const shot = process.env.SMOKE_SHOTS;
const engramData = join(data, 'engram'); mkdirSync(engramData); const engram = (...a) => execFileSync('engram', a, { encoding: 'utf8', env: { ...process.env, ENGRAM_DATA_DIR: engramData }, stdio: ['ignore', 'pipe', 'ignore'] });
// The installed app may have its own passwords here.
const credentials = () => (execFileSync('cmdkey', ['/list'], { encoding: 'latin1' }).match(/compuerta/gi) || []).length, ownCredentials = credentials();

const results = [];
async function check(name, f) {
  const t = Date.now();
  try { const note = await f(); results.push(true); console.log(`ok    ${name}${note ? ` (${note})` : ''} ${((Date.now() - t) / 1000).toFixed(1)}s`); }
  catch (e) {
    results.push(false); console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').slice(0, 6).join('\n      ')}`);
    const log = await w?.evaluate(async p => { const { invoke } = window.__TAURI__.core; const h = await invoke('history', { project: p }); return h[0] && invoke('run_log', { id: h[0].id }); }, await w.evaluate(() => document.querySelector('[data-page]')?.dataset.page)).catch(() => '');
    const lines = (log || '').split('\n'), at = lines.findIndex(l => /error/i.test(l)); if (at >= 0) console.log('      log: ' + lines.slice(Math.max(0, at - 3), at + 12).join('\n           '));
    if (shot && w) await w.screenshot({ path: join(shot, `smoke-fail-${results.length}.png`) }).catch(() => {});
    await w?.evaluate(() => document.querySelector('#dlg[open]')?.close()).catch(() => {});
    if (await w?.isVisible('#cancel').catch(() => false)) { await w.click('#cancel'); await idle(); }
  }
}

let app, agent, browser, w; const pageErrors = [];
async function open() {
  app = spawn(EXE, { env: { ...process.env, ENGRAM_DATA_DIR: engramData, COMPUERTA_DATA: data, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP} --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion` }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`); } catch { await wait(500); } }
  assert(browser, 'the app did not open');
  w = browser.contexts()[0].pages()[0]; w.setDefaultTimeout(10000);
  w.on('pageerror', e => pageErrors.push(e.message)); w.on('console', m => m.type() === 'error' && pageErrors.push(m.text()));
  await w.waitForSelector('.welcome, .tabs');
}
const look = (...a) => execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'test/window.ps1', '-id', String(app.pid), ...a], { encoding: 'utf8' }).trim();
const visible = () => look() === 'visible', askToClose = () => assert.equal(look('-close'), 'visible');
const until = async (f, what) => { for (let i = 0; i < 40; i++) { if (await f()) return; await wait(250); } throw new Error(what); };
const secondCopy = async () => { const two = spawn(EXE, { env: { ...process.env, COMPUERTA_DATA: data }, stdio: 'ignore' }), code = await Promise.race([new Promise(r => two.once('exit', r)), wait(8000).then(() => 'still open')]); if (code === 'still open') two.kill(); assert.notEqual(code, 'still open'); };
/** The window hides when closed. The process is ended here because the tray menu cannot be driven. */
async function close() {
  const gone = new Promise(r => app.once('exit', r)); app.kill(); await gone;
  await browser.close().catch(() => {}); browser = undefined;
}
const text = s => w.textContent(s);
const pick = async (id, name) => { await w.click(id); await w.click(`#menu [role=option]:has(.ot:text-is("${name}"))`); };
const tab = t => w.click(`[data-tab=${t}]`);
const idle = (ms = 180000) => w.waitForFunction(() => document.querySelector('#cancel')?.hidden, null, { timeout: ms });
const status = async () => `${await text('#jt')} | ${await text('#jd')}`;
const toReady = () => w.waitForFunction(() => !document.querySelector('#go').disabled);
async function dialog(value) { await w.waitForSelector('#dlg[open]'); if (value !== undefined) await w.fill('#dlgI', value); await w.click('#dlgOk'); }
async function saved() { await w.waitForFunction(() => document.querySelector('#saveEnv')?.disabled); }
async function run(...answers) { await toReady(); await w.click('#go'); for (const a of answers) { await dialog(a); await wait(120); } }
const dumps = () => (existsSync(folder) ? readdirSync(folder) : []).filter(f => /dump/.test(f)).sort();
/** Everything a restore has to reproduce, as one comparable line. */
let crashed = false; // a killed server skips sequence numbers when it recovers
const print = (k, logs = false) => { const f = sql(k, 'tienda_db', `SELECT concat_ws('|',
  (SELECT count(*) || md5(string_agg(t::text, ',' ORDER BY id)) FROM tienda.users t WHERE id <= 5000), (SELECT count(*) FROM tienda.users),
  (SELECT md5(string_agg(d::text, ',' ORDER BY id)) FROM portal_touch.documents d), (SELECT count(*) FROM tienda.active_users), (SELECT total FROM tienda.totals),
  tienda.full_name('A','B'), (SELECT last_value FROM tienda.users_id_seq), (SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE schemaname IN ('tienda','portal_touch')),
  (SELECT string_agg(conname, ',' ORDER BY conname) FROM pg_constraint c JOIN pg_namespace n ON n.oid = connamespace WHERE nspname IN ('tienda','portal_touch') AND contype <> 'n'),
  (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal), (SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension)${logs ? ', (SELECT count(*) FROM tienda.custom_logs)' : ''})`).split('|'); return f.filter((_, i) => !crashed || i !== 6).join('|'); };

try {
  console.log('Starting simulated servers...');
  for (const k of ['prod', 'dev', 'local']) {
    try { docker('rm', '-fv', box(k)); } catch { /* not there */ }
    const ssl = k === 'local' ? [] : ['-c', 'ssl=on', '-c', 'ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem', '-c', 'ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key'];
    docker('run', '-d', '--name', box(k), '-e', `POSTGRES_PASSWORD=${PW[k]}`, '-p', `127.0.0.1:${PORT[k]}:5432`, IMAGE, ...ssl, ...(k === 'prod' ? ['-c', 'log_statement=mod'] : []));
  }
  for (const k of ['prod', 'dev', 'local']) { await ready(k); sql(k, 'postgres', 'CREATE DATABASE tienda_db'); }
  // Like RDS: production refuses connections without SSL.
  docker('exec', box('prod'), 'sh', '-c', `sed -i 's/^host all all all/hostssl all all all/' "$PGDATA/pg_hba.conf"`); sql('prod', 'postgres', 'SELECT pg_reload_conf()');
  sql('prod', 'tienda_db', `CREATE EXTENSION "uuid-ossp"; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector; CREATE SCHEMA tienda; CREATE SCHEMA portal_touch;
    CREATE TYPE tienda.role AS ENUM ('admin','user');
    CREATE TABLE tienda.users(id bigserial PRIMARY KEY, name text NOT NULL, email text UNIQUE, role tienda.role DEFAULT 'user', data jsonb, created timestamptz);
    INSERT INTO tienda.users(name, email, data, created) SELECT 'Ñandú ' || g, 'u' || g || '@example.test', jsonb_build_object('k', md5(g::text), 'h', md5((g * 7)::text)), '2026-01-01'::timestamptz + g * interval '1 min' FROM generate_series(1, 700000) g;
    CREATE INDEX users_name_trgm ON tienda.users USING gin (name gin_trgm_ops);
    CREATE TABLE portal_touch.documents(id int PRIMARY KEY, user_id bigint REFERENCES tienda.users(id), body text, emb vector(3));
    INSERT INTO portal_touch.documents SELECT g, g, E'line\\n"quoted" \\\\ ' || g, '[1,2,3]' FROM generate_series(1, 3000) g;
    CREATE VIEW tienda.active_users AS SELECT * FROM tienda.users WHERE id % 2 = 0; CREATE MATERIALIZED VIEW tienda.totals AS SELECT count(*) AS total FROM tienda.users;
    CREATE FUNCTION tienda.full_name(a text, b text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT a || ' ' || b $$;
    CREATE FUNCTION tienda.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.created = now(); RETURN NEW; END $$;
    CREATE TRIGGER users_touch BEFORE UPDATE ON tienda.users FOR EACH ROW EXECUTE FUNCTION tienda.touch();
    CREATE TABLE tienda.custom_logs(id int, m text); INSERT INTO tienda.custom_logs SELECT g, repeat('log ', 50) FROM generate_series(1, 20000) g;`);
  sql('dev', 'postgres', 'CREATE ROLE app_dev LOGIN'); sql('dev', 'tienda_db', 'CREATE TABLE old_dev(x int)'); sql('local', 'tienda_db', 'CREATE TABLE old_local(x int)');
  const first = print('prod', true).split('|'), logMark = new Date().toISOString();

  await open();
  await check('creates a project and fills production from a URL', async () => {
    await w.click('.welcome [data-act=newProject]'); await dialog('Tienda'); await w.waitForSelector('#e-host');
    await w.click('[data-act=paste]'); await dialog(`postgres://postgres:${encodeURIComponent(PW.prod).replace(/'/g, '%27')}@localhost:${PORT.prod}/tienda_db?sslmode=require`);
    await w.waitForFunction(p => document.querySelector('#e-port').value === p, String(PORT.prod)); assert(!await w.isChecked('#e-dest'));
  });
  await check('explains a wrong password and a missing SSL', async () => {
    const result = async () => { await w.click('[data-act=test]'); await w.waitForFunction(() => { const t = document.querySelector('.msg').textContent; return t && !/Conectando/.test(t); }); return text('.msg'); };
    await w.fill('#e-pw', 'nope'); assert.match(await result(), /clave no son correctos/);
    await w.fill('#e-pw', PW.prod); assert.match(await result(), /Conexión correcta. Postgres 16/);
    await pick('#e-ssl', 'Sin SSL'); const m = await result(); assert.match(m, /exige SSL/); await pick('#e-ssl', 'Obligatorio'); return m;
  });
  await check('saves production in a .env and keeps its password out of the configuration', async () => {
    await w.fill('#e-name', 'Producción'); await w.click('label:has(#e-store-env)'); await w.fill('#e-envFile', 'prod.env'); await w.fill('#e-envVar', 'PROD_DB_PASSWORD'); await w.click('#saveEnv'); await saved();
    assert.match(readFileSync(join(folder, 'prod.env'), 'utf8'), /^PROD_DB_PASSWORD=/); assert(!readFileSync(join(data, 'config.json'), 'utf8').includes(PW.prod));
  });
  await check('saves dev in the keychain and local asking every time', async () => {
    await w.click('[data-act=newEnv]'); await pick('#e-kind', 'Desarrollo'); await w.fill('#e-name', 'Dev'); await w.fill('#e-port', String(PORT.dev)); await w.fill('#e-db', 'tienda_db'); await pick('#e-ssl', 'Obligatorio'); await w.fill('#e-pw', PW.dev); await w.click('#saveEnv'); await saved();
    await w.click('[data-act=newEnv]'); await w.fill('#e-name', 'Local'); await w.fill('#e-port', String(PORT.local)); await w.fill('#e-db', 'tienda_db'); await w.click('label:has(#e-store-ask)'); await w.click('#saveEnv'); await saved();
    assert(!readFileSync(join(data, 'config.json'), 'utf8').includes(PW.dev));
  });
  await check('production is locked as a destination', async () => {
    await tab('move'); await w.click('#mode-both'); await w.click('#dst');
    assert.equal(await w.getAttribute('#menu [role=option]:has(.ot:text-is("Producción"))', 'aria-disabled'), 'true'); await w.keyboard.press('Escape');
    await w.click('[data-act=logTables]'); await dialog('tienda.custom_logs'); await wait(400);
  });
  await check('backs up production with progress', async () => {
    await w.click('#mode-backup'); await run(); const seen = [];
    while (await w.isVisible('#cancel')) { seen.push(parseFloat(await w.evaluate(() => document.querySelector('#jb').style.width))); await wait(250); }
    assert.match(await status(), /Respaldo de Producción listo/); assert.equal(dumps().length, 1);
    const run1 = seen.filter(x => x < 100); assert(run1.every((x, i) => !i || x >= run1[i - 1]), 'progress went back'); assert(run1.some(x => x > 5 && x < 90), `no intermediate progress: ${run1}`);
    return `${await text('#jd')}`;
  });
  await check('restores that backup to local, identical and without log data', async () => {
    await w.click('#useNow'); await run(PW.local, 'CONFIRMAR'); await idle(); assert.match(await status(), /^Restaurado en Local/);
    assert.equal(print('local'), print('prod')); assert.equal(sql('local', 'tienda_db', 'SELECT count(*) FROM tienda.custom_logs'), '0'); assert.equal(sql('local', 'tienda_db', "SELECT to_regclass('old_local') IS NULL"), 't');
    assert.equal(dumps().length, 1, 'it should not create another backup');
  });
  await check('copies production to dev with log data and permissions', async () => {
    await w.click('#mode-both'); await pick('#src', 'Producción'); await pick('#dst', 'Dev'); await w.check('#o-logs'); await w.fill('#grant', 'app_dev');
    await run('localhost'); await idle(); assert.match(await status(), /^Restaurado en Dev/);
    assert.equal(print('dev', true), print('prod', true)); assert.equal(sql('dev', 'tienda_db', "SELECT has_table_privilege('app_dev', 'tienda.users', 'INSERT')"), 't');
  });
  await check('backs up dev too', async () => {
    await w.click('#mode-backup'); await pick('#src', 'Dev'); await run(); await idle(); assert.match(await status(), /Respaldo de Dev listo/);
  });
  await check('refuses another name for the production server', async () => {
    await tab('envs'); await w.click('[data-act=newEnv]'); await pick('#e-kind', 'Desarrollo'); await w.fill('#e-name', 'Engaño'); await w.fill('#e-host', '127.0.0.1'); await w.fill('#e-port', String(PORT.prod)); await w.fill('#e-db', 'tienda_db'); await pick('#e-ssl', 'Obligatorio'); await w.fill('#e-pw', PW.prod); await w.click('#saveEnv'); await saved();
    await tab('move'); await w.click('#mode-restore'); await pick('#dst', 'Engaño'); await run('127.0.0.1'); await idle(); const s = await status(); assert.match(s, /protegido.*no se tocó/);
    assert.equal(print('prod', true), first.join('|')); return s;
  });
  await check('refuses a damaged backup without touching local', async () => {
    const good = dumps().at(-1), all = readFileSync(join(folder, good)), bad = 'tienda_db_20991231_235959.dump'; writeFileSync(join(folder, bad), all.subarray(0, Math.floor(all.length * 0.7)));
    const was = print('local'); await tab('hist'); await tab('move'); await wait(500); await w.click('#mode-restore'); await w.click('#dump'); await w.click(`#menu [role=option]:has-text("${bad}")`); await pick('#dst', 'Local');
    await run(PW.local, 'CONFIRMAR'); await idle(); assert.match(await status(), /dañado o incompleto.*no se tocó/); assert.equal(print('local'), was); rmSync(join(folder, bad)); await tab('hist'); await tab('move'); await wait(500);
  });
  await check('cancels a backup and leaves no partial file', async () => {
    const n = dumps().length; await w.click('#mode-backup'); await pick('#src', 'Producción'); await run(); await w.waitForFunction(() => /^Respaldando/.test(document.querySelector('#jt').textContent)); await wait(800); await w.click('#cancel'); await idle();
    assert.match(await status(), /^Cancelado/); assert.equal(dumps().length, n);
  });
  await check('closing hides it, the job goes on, and opening it again brings it back', async () => {
    await run(); await w.waitForFunction(() => /^Respaldando/.test(document.querySelector('#jt').textContent)); assert(visible()); askToClose(); await until(() => !visible(), 'the window did not hide'); assert.equal(app.exitCode, null); await idle(); assert.match(await status(), /listo/); await secondCopy(); await until(visible, 'the window did not come back');
  });
  await check('production goes down during a backup: clear failure, no file', async () => {
    const n = dumps().length; await w.click('#mode-both'); await pick('#src', 'Producción'); await pick('#dst', 'Local'); const was = print('local');
    await run(PW.local, 'CONFIRMAR'); await w.waitForFunction(() => /^Respaldando/.test(document.querySelector('#jt').textContent)); await wait(1200); crashed = true; docker('kill', box('prod')); await idle();
    const s = await status(); assert.match(s, /No se pudo completar.*(Se cortó la conexión|no responde).*no se tocó/); assert.equal(dumps().length, n); assert.equal(print('local'), was.split('|').filter((_, i) => i !== 6).join('|'));
    await tab('hist'); await tab('move'); await w.waitForFunction(() => /No se llega a Producción/.test(document.querySelector('.checks').textContent), null, { timeout: 40000 }); assert(await w.isDisabled('#go'));
    docker('start', box('prod')); await ready('prod'); await w.waitForFunction(() => /Producción responde/.test(document.querySelector('.checks').textContent), null, { timeout: 40000 }); return s;
  });
  await check('local goes down during a restore: says it is incomplete, and restoring again fixes it', async () => {
    await w.click('#mode-restore'); await pick('#dst', 'Local'); await run(PW.local, 'CONFIRMAR'); await w.waitForFunction(() => /^Restaurando/.test(document.querySelector('#jt').textContent), null, { timeout: 60000 }); docker('kill', box('local')); await idle();
    const s = await status(); assert.match(s, /incompleta/); docker('start', box('local')); await ready('local'); await w.waitForFunction(() => /Local responde/.test(document.querySelector('.checks').textContent), null, { timeout: 40000 });
    await run(PW.local, 'CONFIRMAR'); await idle(); assert.match(await status(), /^Restaurado en Local/); assert.equal(print('local'), print('prod')); return s;
  });
  await check('production was only read', async () => {
    assert.equal(print('prod', true), first.filter((_, i) => i !== 6).join('|'));
    const log = execFileSync('docker', ['logs', '--since', logMark, box('prod')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) + execFileSync('sh', ['-c', `docker logs --since ${logMark} ${box('prod')} 2>&1 >/dev/null`], { encoding: 'utf8' });
    const writes = log.split('\n').filter(l => /statement: /.test(l)); assert.deepEqual(writes, [], writes[0]);
  });
  await check('history survives a restart and holds no passwords', async () => {
    await close(); await open(); await tab('hist'); await w.waitForSelector('.hrow'); const rows = await w.$$eval('.hrow > button', x => x.map(i => i.innerText)); assert(rows.length >= 11, `${rows.length} rows`);
    const all = readFileSync(join(data, 'history.db')).toString('latin1') + readFileSync(join(data, 'config.json'), 'latin1'); for (const p of Object.values(PW)) assert(!all.includes(p), 'password found');
    return `${rows.length} runs, ${rows.filter(r => /Completado/.test(r)).length} completed`;
  });
  await check('a second copy does not open', async () => {
    await secondCopy();
  });
  let n = 0; const waiting = new Map(), script = (name, text) => { const p = join(folder, name); writeFileSync(p, text); return p; };
  const say = m => agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'), request = (method, params) => new Promise(r => { waiting.set(++n, r); say({ id: n, method, params }); });
  const tool = async (name, args) => { const r = (await Promise.race([request('tools/call', { name, arguments: { project: 'Tienda', environment: 'Dev', ...args } }), wait(90000).then(() => { throw new Error(`${name} did not answer`); })])).result; return { text: r.content[0].text, bad: r.isError }; };
  const noAsk = () => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).projects[0].agents.noAsk.length > 0;
  const columns = () => sql('dev', 'tienda_db', "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'tienda' AND table_name = 'users' AND column_name LIKE 'agent_%'");
  await check('an agent connects with the permissions of the window and the saved password', async () => {
    await tab('agents'); assert.match(await text('.cmd code'), /compuerta\.exe" mcp$/); await w.click('#ag-on'); await w.waitForFunction(() => document.querySelectorAll('[data-k=test]:checked').length >= 2);
    assert.equal(await w.locator('.perm > div:has-text("Producción") .sw').count(), 1); assert(!await w.isChecked('.perm > div:has-text("Producción") .sw'));
    agent = spawn(EXE, ['mcp'], { env: { ...process.env, COMPUERTA_DATA: data }, stdio: ['pipe', 'pipe', 'ignore'] }); createInterface({ input: agent.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } }); await w.waitForSelector('.agst.on', { timeout: 15000 }); assert.match(await text('.agst'), /Claude Code conectado/);
    assert((await tool('query', { sql: 'SELECT 1' })).bad); assert((await tool('query', { sql: 'SELECT 1', environment: 'Producción' })).bad);
    const r = await tool('test_scripts', { files: [script('a1.sql', 'ALTER TABLE tienda.users ADD agent_one int;')] }); assert(!r.bad, r.text); assert.equal(columns(), '0'); await w.waitForFunction(() => /Prueba de 1 script/.test(document.querySelector('.agst').textContent));
  });
  await check('asks for approval even when hidden, and obeys the answer', async () => {
    assert((await tool('apply_scripts', { files: [join(folder, 'a1.sql')] })).bad); const dev = '.perm > div:has-text("Dev")'; await w.click(`${dev} [data-k=apply]`); await w.waitForSelector(`${dev} [data-k=noAsk]`);
    askToClose(); await until(() => !visible(), 'the window did not hide'); let r = tool('apply_scripts', { files: [join(folder, 'a1.sql')] }); await until(visible, 'the window did not come back'); await w.waitForSelector('#dlg[open]'); assert.match(await text('#dlg'), /ADD agent_one[^]*Ya se probaron/);
    if (shot) await w.screenshot({ path: join(shot, 'smoke-approve.png') });
    await w.click('#dlgNo'); r = await r; assert(r.bad); assert.match(r.text, /rechazó/); assert.equal(columns(), '0');
    r = tool('apply_scripts', { files: [join(folder, 'a1.sql')] }); await w.waitForSelector('#dlg[open]'); await w.click('#dlgOk'); r = await r; assert(!r.bad, r.text); assert.equal(columns(), '1');
    await w.click(`${dev} [data-k=noAsk]`); await w.click('#dlgOk'); await until(() => noAsk(), 'it was not saved'); r = await tool('apply_scripts', { files: [script('a2.sql', 'ALTER TABLE tienda.users ADD agent_two int;')] }); assert(!r.bad, r.text); assert.equal(columns(), '2');
  });
  await check('the request closes by itself when the agent leaves, and it stays in the history', async () => {
    await w.click('.perm > div:has-text("Dev") [data-k=noAsk]'); await until(() => !noAsk(), 'it was not saved'); tool('apply_scripts', { files: [join(folder, 'a2.sql')] }).catch(() => {}); await w.waitForSelector('#dlg[open]'); agent.stdin.end(); await w.waitForFunction(() => !document.querySelector('#dlg').open); await w.waitForFunction(() => !document.querySelector('.agst.on'), null, { timeout: 15000 });
    await tab('hist'); await pick('#filter', 'Pedidos de agentes'); const rows = await w.$$eval('.hrow', x => x.map(i => i.innerText)); assert(rows.length >= 6 && rows.every(x => /Pedido por Claude Code/.test(x)), rows.join()); await pick('#filter', 'Todos');
  });
  await check('exports and imports memories with the real Engram', async () => {
    for (const [p, m] of [['uno', 'primera'], ['uno', 'segunda'], ['dos', 'tercera']]) engram('save', m, `memoria ${m}`, '--project', p);
    const choose = v => w.evaluate(v => { window.__TAURI__.dialog.open = async () => v; }, v), out = join(data, 'out'); mkdirSync(out); await w.click('[data-page=engram]'); await w.waitForSelector('[data-mem=uno]'); await w.click('[data-mem=uno]'); await w.click('[data-mem=dos]'); await choose(out);
    await w.click('#go'); await w.waitForFunction(() => /exportadas/.test(document.querySelector('#jt').textContent)); assert.deepEqual(readdirSync(out).sort(), ['dos.json', 'uno.json']);
    engram('delete', 'project', 'uno', '--hard'); writeFileSync(join(out, 'otro.txt'), 'x'); await w.click('[data-mtab=in]'); await w.evaluate(p => window.__TAURI__.event.emit('tauri://drag-drop', { paths: p, position: { x: 1, y: 1 } }), ['dos.json', 'uno.json', 'otro.txt'].map(f => join(out, f))); await w.waitForSelector('.impl'); assert.match(await text('.impl'), /uno\.json[^]*2 memorias[^]*No es una exportación/);
    if (shot) await w.screenshot({ path: join(shot, 'smoke-import.png') });
    await w.click('#go'); await w.waitForFunction(() => /importadas/.test(document.querySelector('#jt').textContent)); assert.match(engram('projects', 'list'), /uno +2 obs/); await w.click('[data-mtab=out]'); assert.match(await text('#m-list'), /uno\s*2/); await w.click('[data-page]:not([data-page=engram])');
  });
  if (shot) for (const t of ['move', 'envs', 'hist']) { await tab(t); await wait(900); await w.screenshot({ path: join(shot, `smoke-${t}.png`) }); }
  await check('deleting the project clears the keychain and keeps the backups', async () => {
    const n = dumps().length; await tab('envs'); await w.click('[data-act=delProject]'); await dialog(); await w.waitForSelector('.welcome'); assert.equal(dumps().length, n);
    assert.equal(credentials(), ownCredentials);
  });
  await check('the interface reported no errors', async () => assert.deepEqual(pageErrors, []));
  await close();
} catch (e) { results.push(false); console.log('FAIL  setup:', e.message); }
finally {
  agent?.kill(); app?.kill(); await browser?.close().catch(() => {});
  for (const k of ['prod', 'dev', 'local']) { try { docker('rm', '-fv', box(k)); } catch { /* already gone */ } }
  await wait(1000); try { rmSync(data, { recursive: true, force: true }); } catch { console.log('Could not delete', data); }
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
