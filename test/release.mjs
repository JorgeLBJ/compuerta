// Checks a built program without Docker: it opens, answers as an MCP server and, when there is a
// local Postgres (PGPORT, PGUSER, PGPASSWORD), copies a database. Usage: node test/release.mjs <program>
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const exe = process.argv[2], data = mkdtempSync(join(tmpdir(), 'compuerta-release-')), { PGPORT, PGUSER, PGPASSWORD } = process.env;
const env = { ...process.env, COMPUERTA_DATA: data, COMPUERTA_NO_WINDOW: '1' }, wait = ms => new Promise(r => setTimeout(r, ms));
writeFileSync(join(data, 'a.env'), `PW=${PGPASSWORD}\n`); writeFileSync(join(data, 'a.sql'), 'CREATE TABLE trial(id int);');
writeFileSync(join(data, 'config.json'), JSON.stringify({ projects: [{ id: 'p', name: 'P', folder: data, agents: { on: true, query: ['a'], test: ['a'] }, envs: [{ id: 'a', name: 'A', kind: 'local', host: 'localhost', port: +PGPORT || 5432, db: 'postgres', user: PGUSER || 'postgres', ssl: 'disable', store: 'env', envFile: 'a.env', envVar: 'PW', dest: true, hasPw: true }] }] }));

const p = spawn(exe, ['mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] }), open = new Map(); let n = 0;
createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); open.get(m.id)?.(m); });
const ask = (method, params) => Promise.race([new Promise(r => { open.set(++n, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); }), wait(60000).then(() => { throw new Error(`${method}: no answer`); })]);
const call = async (name, args) => { const r = (await ask('tools/call', { name, arguments: { project: 'P', environment: 'A', ...args } })).result; assert(!r.isError, r.content[0].text); return r.content[0].text; };
assert.equal((await ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'release' } })).result.serverInfo.name, 'compuerta');
assert.equal((await ask('tools/list')).result.tools.length, 5);
if (PGPORT) { assert.match(await call('query', { sql: 'SELECT 41 + 1 AS n' }), /42/); console.log(await call('test_scripts', { files: [join(data, 'a.sql')] })); }
const gone = new Promise(r => p.once('exit', r)); p.stdin.end(); assert.equal(await gone, 0);

const app = spawn(exe, [], { env, stdio: 'inherit' }); let code; app.once('exit', c => code = c);
await wait(+process.env.KEEP_OPEN || 8000); assert.equal(code, undefined, 'the app closed by itself');
if (process.env.SCREEN) try { execFileSync('screencapture', ['-x', process.env.SCREEN]); } catch (e) { console.log('No screenshot:', e.message); }
app.kill();
console.log(`The program opens and answers${PGPORT ? ', and works with Postgres' : ''}`); process.exit(0);
