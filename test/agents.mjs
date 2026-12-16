// Talks to `compuerta mcp` like an agent would, against throwaway servers: `npm run test:mcp` (needs Docker).
// The development server uses an administrator without superuser, as managed services do.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const EXE = process.env.MCP_EXE || `src-tauri/target/debug/compuerta${process.platform === 'win32' ? '.exe' : ''}`;
const PORT = { prod: 56461, dev: 56462 }, PW = 'cl4ve-secreta', box = k => `compuerta-mcp-${k}`;
const data = mkdtempSync(join(tmpdir(), 'compuerta-mcp-')), folder = join(data, 'p'); mkdirSync(folder);
const wait = ms => new Promise(r => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sql = (k, db, q) => docker('exec', box(k), 'psql', '-U', 'postgres', '-d', db, '-qtAX', '-v', 'ON_ERROR_STOP=1', '-c', q);
const file = (name, text) => { const p = join(folder, name); writeFileSync(p, text); return p; };

let results = [], all = '';
async function check(name, f) { try { const r = await f(); results.push(true); console.log(`ok    ${name}${r ? ` (${r})` : ''}`); } catch (e) { results.push(false); console.log(`FAIL  ${name}: ${e.message}`); } }

function client() {
  const p = spawn(EXE, ['mcp'], { env: { ...process.env, COMPUERTA_DATA: data, COMPUERTA_NO_WINDOW: '1' }, stdio: ['pipe', 'pipe', 'inherit'] }), pending = new Map(); let n = 0;
  createInterface({ input: p.stdout }).on('line', l => { all += l; const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); });
  const send = m => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const ask = (method, params) => { const id = ++n; const r = new Promise(ok => pending.set(id, ok)); send({ id, method, params }); return Object.assign(r, { id }); };
  const call = async (name, args = {}) => { const m = await ask('tools/call', { name, arguments: args }); return { text: m.result.content[0].text, bad: m.result.isError }; };
  return { p, send, ask, call };
}
const env = o => ({ port: 0, db: 'app', user: 'postgres', ssl: 'disable', store: 'env', envVar: 'PW', envFull: false, vpn: false, dest: true, hasPw: true, host: '127.0.0.1', envFile: `${o.id}.env`, ...o });
const config = agents => writeFileSync(join(data, 'config.json'), JSON.stringify({ projects: [{ id: 'p', name: 'Tienda', folder, logTables: [], agents, envs: [
  env({ id: 'prod', name: 'Producción', kind: 'prod', port: PORT.prod, dest: false }), env({ id: 'ro', name: 'Producción lectura', kind: 'prod', port: PORT.prod, user: 'lector', dest: false }),
  env({ id: 'dev', name: 'Dev', kind: 'dev', port: PORT.dev, user: 'master' }), env({ id: 'alias', name: 'Alias', kind: 'dev', host: 'localhost', port: PORT.prod }), env({ id: 'asks', name: 'Pregunta', kind: 'dev', port: PORT.dev, store: 'ask' }),
] }, { id: 'q', name: 'Cerrado', folder, logTables: [], envs: [] }] }));
const ids = ['prod', 'ro', 'dev', 'alias', 'asks'], open = { on: true, query: ids, test: ids, apply: ids, noAsk: [] };
const trials = () => sql('dev', 'postgres', "SELECT (SELECT count(*) FROM pg_database WHERE datname LIKE 'compuerta%') + (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'compuerta%')");
const fingerprint = k => sql(k, 'app', "SELECT (SELECT count(*) || md5(string_agg(u::text, ',' ORDER BY id)) FROM sales.users u) || (SELECT count(*) FROM pg_class) || (SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database) || (SELECT string_agg(rolname || rolsuper || coalesce(rolvaliduntil::text, ''), ',' ORDER BY rolname) FROM pg_roles)");

try {
  for (const k of ['prod', 'dev']) { try { docker('rm', '-fv', box(k)); } catch { /* not there */ } docker('run', '-d', '--name', box(k), '-e', `POSTGRES_PASSWORD=${PW}`, '-p', `127.0.0.1:${PORT[k]}:5432`, 'pgvector/pgvector:pg16'); }
  for (const k of ['prod', 'dev']) for (let i = 0; ; i++) { try { docker('exec', box(k), 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'); break; } catch { assert(i < 90, `${k} did not start`); await wait(500); } }
  sql('dev', 'postgres', `CREATE ROLE master LOGIN PASSWORD '${PW}' CREATEROLE CREATEDB`); sql('dev', 'postgres', 'CREATE ROLE app_dev'); sql('dev', 'postgres', 'CREATE DATABASE app OWNER master'); sql('prod', 'postgres', 'CREATE DATABASE app');
  for (const k of ['prod', 'dev']) sql(k, 'app', `${k === 'dev' ? 'SET ROLE master;' : ''} CREATE SCHEMA sales; CREATE TABLE sales.users(id int primary key, name text not null, note text); INSERT INTO sales.users SELECT g, 'ñ' || g, CASE WHEN g > 1 THEN 'x' END FROM generate_series(1,500) g;
    CREATE INDEX users_name ON sales.users(name); CREATE FUNCTION sales.wipe() RETURNS int LANGUAGE plpgsql AS $$ BEGIN PERFORM set_config('transaction_read_only', 'off', true); DELETE FROM sales.users; RETURN 1; END $$; GRANT USAGE ON SCHEMA sales TO PUBLIC`);
  sql('prod', 'postgres', `CREATE ROLE lector LOGIN PASSWORD '${PW}'`); sql('prod', 'postgres', 'GRANT pg_read_all_data TO lector');
  for (const i of ids) file(`${i}.env`, `PW=${PW}\n`);
  config(open);
  const was = { prod: fingerprint('prod'), dev: fingerprint('dev') };
  let c = client();
  const T = { project: 'tienda', environment: 'dev' }, q = (s, environment = 'dev') => c.call('query', { ...T, environment, sql: s });

  await check('starts, describes itself and falls back for newer clients', async () => {
    assert.equal((await c.ask('server/discover', {})).error.code, -32601);
    const r = (await c.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } })).result;
    assert.equal(r.protocolVersion, '2025-11-25'); assert.match(r.instructions, /list_environments/); c.send({ method: 'notifications/initialized' });
    const t = (await c.ask('tools/list')).result.tools; assert.deepEqual(t.map(x => x.name), ['list_environments', 'describe_schema', 'query', 'test_scripts', 'apply_scripts']);
  });
  await check('lists only what is open, with what can be done', async () => {
    const t = (await c.call('list_environments')).text, [p] = JSON.parse(t), e = n => p.environments.find(x => x.name === n);
    assert.equal(JSON.parse(t).length, 1); assert.deepEqual([e('Dev').query, e('Dev').test_scripts, e('Producción').query, e('Producción').apply_scripts, e('Alias').test_scripts], [true, true, true, false, false]);
  });
  await check('describes tables', async () => assert.match((await c.call('describe_schema', { ...T, filter: 'users' })).text, /sales\.users\n {2}id integer not null\n[^]*PRIMARY KEY[^]*CREATE INDEX users_name/));
  await check('reads rows, with nulls, accents and the row limit', async () => {
    const r = await q("SELECT name, note, 'a;b\\c :x ''q''' AS t FROM sales.users ORDER BY id"); assert.match(r.text, /^200 filas \(hay más/); assert.match(r.text, /ñ1,NULL,a;b\\c :x 'q'/);
    assert.match((await q('SELECT 1 AS a')).text, /^1 fila\. /); assert.match((await q('SELECT 1 WHERE false')).text, /^0 filas/); assert.match((await q('EXPLAIN SELECT * FROM sales.users;')).text, /Seq Scan/); assert.match((await q('SHOW server_version')).text, /16/);
  });
  await check('refuses every way of writing from a query', async () => {
    for (const s of ['DELETE FROM sales.users', 'WITH d AS (DELETE FROM sales.users RETURNING *) SELECT * FROM d', 'SELECT 1; DELETE FROM sales.users', 'COMMIT; DELETE FROM sales.users', 'SELECT sales.wipe()', "SELECT set_config('transaction_read_only','off',false), sales.wipe()",
      "SELECT query_to_xml('DELETE FROM sales.users RETURNING 1', true, true, '')", 'EXPLAIN ANALYZE DELETE FROM sales.users', 'SELECT * INTO sales.x FROM sales.users', "SELECT 1'; END'; COMMIT; DELETE FROM sales.users; --", '$$; COMMIT; DELETE FROM sales.users; --', "SELECT 1\n\\! echo hacked", "COPY (SELECT 1) TO PROGRAM 'true'", 'SET ROLE postgres', 'DROP TABLE sales.users', "DO 'BEGIN DELETE FROM sales.users; END'", "SELECT nextval('sales.s')", 'TRUNCATE sales.users', 'SELECT 1 FOR UPDATE']) {
      const r = await q(s); assert(r.bad || !/wipe|set_config/.test(s), `accepted: ${s}: ${r.text}`);
    }
    for (const s of ['SELECT sales.wipe() AS wipe', 'SELECT name FROM sales.users FOR UPDATE']) assert((await q(s)).bad, s);
    assert.equal(fingerprint('dev'), was.dev);
  });
  await check('a query cannot touch other sessions', async () => {
    const peer = spawn('docker', ['exec', '-e', `PGPASSWORD=${PW}`, box('dev'), 'psql', '-h', '127.0.0.1', '-U', 'master', '-d', 'app', '-c', 'select pg_sleep(60)'], { stdio: 'ignore' }), alive = () => sql('dev', 'postgres', "SELECT count(*) FROM pg_stat_activity WHERE usename = 'master' AND query LIKE 'select pg_sleep%'");
    for (let i = 0; alive() !== '1'; i++) { assert(i < 40); await wait(200); } const pid = "(SELECT pid FROM pg_stat_activity WHERE query LIKE 'select pg_sleep%' LIMIT 1)";
    for (const s of [`SELECT pg_terminate_backend(${pid})`, `SELECT "pg_cancel_backend"(${pid})`, `SELECT U&"pg\\005fterminate_backend"(${pid})`, `SELECT query_to_xml('select pg_term' || 'inate_backend(' || ${pid} || ')', true, true, '')`, `SELECT * FROM ts_stat('select to_tsvector(pg_term' || 'inate_backend(' || ${pid} || ')::text)')`, "SELECT pg_logical_emit_message(false, 'a', 'b')"]) assert((await q(s)).bad, s);
    assert.equal(alive(), '1'); peer.kill(); sql('dev', 'postgres', `SELECT pg_terminate_backend(${pid})`);
  });
  await check('production needs a read-only account, and reads with it', async () => {
    for (const n of ['Producción', 'Alias']) { const r = await q('SELECT 1', n); assert(r.bad); assert.match(r.text, /solo lectura/); }
    const r = await q('SELECT count(*) FROM sales.users', 'Producción lectura'); assert.match(r.text, /500/);
  });
  await check('production never takes scripts, under any name', async () => {
    const f = [file('p.sql', 'CREATE TABLE sales.no(i int);')];
    for (const n of ['Producción', 'Producción lectura', 'Alias']) for (const t of ['test_scripts', 'apply_scripts']) assert((await c.call(t, { ...T, environment: n, files: f })).bad, `${t} ${n}`);
    assert.equal(fingerprint('prod'), was.prod);
  });
  await check('tests scripts in a copy and leaves no trace', async () => {
    const f = [file('1.sql', '﻿ALTER TABLE sales.users ADD age int;\nGRANT SELECT ON sales.users TO app_dev;'), file('2.sql', 'BEGIN;\nUPDATE sales.users SET age = 1;\nCOMMIT;'), file('3.sql', 'CREATE INDEX CONCURRENTLY users_age ON sales.users(age);'), file('4.sql', 'CREATE TABLE sales.v(e vector(3))')];
    const r = await c.call('test_scripts', { ...T, files: f.slice(0, 3) }); assert(!r.bad, r.text); assert.match(r.text, /3 scripts aplicados sin errores.*\n.*solo la estructura/s); assert.equal(trials(), '0'); assert.equal(fingerprint('dev'), was.dev);
  });
  await check('says which script fails, where, and only sees data problems with data', async () => {
    const bad = await c.call('test_scripts', { ...T, files: [file('ok.sql', 'SELECT 1;'), file('bad.sql', 'SELECT 1;\nSELECT 2;\nALTER TABLE sales.nope ADD x int;')] }); assert(bad.bad); assert.match(bad.text, /bad\.sql falló \(2 de 2\)[^]*línea 3: ERROR: .*nope/);
    const f = [file('notnull.sql', 'ALTER TABLE sales.users ALTER note SET NOT NULL;')]; assert(!(await c.call('test_scripts', { ...T, files: f })).bad); const r = await c.call('test_scripts', { ...T, files: f, with_data: true }); assert(r.bad); assert.match(r.text, /contains null values/); assert.equal(trials(), '0');
  });
  await check('a script cannot leave its copy', async () => {
    const proof = join(folder, 'hacked.txt');
    for (const [s, why] of [[`\\! echo x > "${proof}"`, /restricted/], ['\\c app\nDROP TABLE sales.users;', /restricted/], [`\\o ${proof.replaceAll('\\', '/')}\nSELECT 1;`, /restricted/], ['\\unrestrict x\n\\! echo', /./], ['SELECT 1 \\g ' + proof.replaceAll('\\', '/'), /restricted/], ['DROP DATABASE app;', /must be owner/], ['DROP DATABASE app WITH (FORCE);', /must be owner/],
      ['CREATE ROLE evil SUPERUSER;', /permission denied/], ["ALTER ROLE master PASSWORD 'x';", /permission denied/], ["COPY sales.users TO PROGRAM 'true';", /permission denied/], ['SET ROLE master;', /permission denied/], ['ALTER SYSTEM SET work_mem = 1;', /permission denied/], ["SELECT pg_read_file('/etc/passwd');", /permission denied/], ['SET SESSION AUTHORIZATION postgres;', /permission denied/]]) {
      const r = await c.call('test_scripts', { ...T, files: [file('x.sql', s)] }); assert(r.bad, `accepted: ${s}`); assert.match(r.text, why, s);
    }
    assert(!existsSync(proof)); assert.equal(trials(), '0'); assert.equal(fingerprint('dev'), was.dev);
  });
  await check('cancelling a trial cleans up', async () => {
    const r = c.ask('tools/call', { name: 'test_scripts', arguments: { ...T, files: [file('slow.sql', 'SELECT pg_sleep(60);')] } }); for (let i = 0; trials() === '0'; i++) { assert(i < 60); await wait(300); } await wait(1500);
    c.send({ method: 'notifications/cancelled', params: { requestId: r.id } }); for (let i = 0; trials() !== '0'; i++) { assert(i < 40, 'left behind'); await wait(300); }
  });
  const db = new DatabaseSync(join(data, 'history.db')), answer = async state => { for (let i = 0; i < 80; i++) { const a = db.prepare("SELECT * FROM agent_asks WHERE state = 'wait'").get(); if (a) { if (state) db.prepare('UPDATE agent_asks SET state = ? WHERE id = ?').run(state, a.id); return a; } await wait(150); } throw new Error('nothing was asked'); };
  const one = file('add.sql', 'ALTER TABLE sales.users ADD extra int;');
  await check('applies only what was approved', async () => {
    let r = c.call('apply_scripts', { ...T, files: [one] }); await answer('no'); r = await r; assert(r.bad); assert.match(r.text, /rechazó/); assert.equal(fingerprint('dev'), was.dev);
    await c.call('test_scripts', { ...T, files: [one] }); r = c.call('apply_scripts', { ...T, files: [one] }); const a = await answer(); assert.equal(a.tested, 1); assert.match(a.files, /ADD extra/);
    file('add.sql', 'DROP TABLE sales.users;'); await answer('yes'); r = await r; assert(!r.bad, r.text); assert.equal(sql('dev', 'app', 'SELECT count(extra) FROM sales.users'), '0');
  });
  await check('a permission removed while waiting stops it', async () => {
    const r = c.call('apply_scripts', { ...T, files: [file('late.sql', 'DROP TABLE sales.users;')] }); await answer(); config({ ...open, apply: [] }); await answer('yes'); assert((await r).bad); assert.equal(sql('dev', 'app', 'SELECT count(*) FROM sales.users'), '500'); config(open);
  });
  await check('applies without asking where it was chosen, and undoes a failed file', async () => {
    config({ ...open, noAsk: ['dev'] }); const r = await c.call('apply_scripts', { ...T, files: [file('a.sql', 'ALTER TABLE sales.users ADD b int;'), file('b.sql', 'ALTER TABLE sales.users ADD c int;\nSELECT nope;')] });
    assert(r.bad); assert.match(r.text, /no quedó nada aplicado[^]*Aplicados antes: a\.sql/); assert.equal(sql('dev', 'app', "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name = 'users' AND table_schema = 'sales'"), 'id,name,note,extra,b'); config(open);
  });
  await check('turning agents off works at once, and passwords asked each time are not available', async () => {
    assert.match((await q('SELECT 1', 'Pregunta')).text, /pide la clave cada vez/); config({ ...open, on: false }); const r = await q('SELECT 1'); assert(r.bad); assert.match(db.prepare('SELECT * FROM agent_runs ORDER BY rowid DESC LIMIT 1').get().message, /No hay un proyecto/); assert.doesNotMatch((await c.call('list_environments')).text, /Tienda/); config(open);
  });
  await check('shows who is connected and keeps every request, without rows', async () => {
    assert.equal(db.prepare('SELECT client FROM agent_live').get().client, 'Claude Code'); const r = db.prepare('SELECT * FROM agent_runs').all(); assert(r.length > 30); assert(r.every(x => x.client === 'Claude Code')); const t = JSON.stringify(r); assert.match(t, /Consulta en Dev/); assert.doesNotMatch(t, /ñ1,NULL/); return `${r.length} requests`;
  });
  await check('leaving in the middle cleans up', async () => {
    c.ask('tools/call', { name: 'test_scripts', arguments: { ...T, files: [file('slow.sql', 'SELECT pg_sleep(60);')] } }); for (let i = 0; trials() === '0'; i++) { assert(i < 60); await wait(300); } const gone = new Promise(r => c.p.once('exit', r)); c.p.stdin.end(); assert.equal(await Promise.race([gone, wait(20000).then(() => 'still there')]), 0);
    assert.equal(trials(), '0'); assert.equal(db.prepare('SELECT count(*) n FROM agent_live').get().n, 0);
  });
  await check('no password ever left', () => { db.exec('PRAGMA wal_checkpoint'); assert(!all.includes(PW)); assert(!readFileSync(join(data, 'history.db'), 'latin1').includes(PW)); assert.equal(fingerprint('prod'), was.prod); });
  db.close();
} catch (e) { results.push(false); console.log('FAIL  setup:', e); }
finally {
  for (const k of ['prod', 'dev']) { try { docker('rm', '-fv', box(k)); } catch { /* already gone */ } }
  await wait(500); try { rmSync(data, { recursive: true, force: true }); } catch { console.log('Could not delete', data); }
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
