import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvText } from '../ui/envtext.js';
import { duration, size, esc } from '../ui/format.js';

test('reads a connection URL with an encoded password', () => {
  const e = {};
  assert.equal(parseEnvText('DATABASE_URL="postgres://ana:p%40ss@db.test:5999/qa?sslmode=disable"', e), 6);
  assert.deepEqual(e, { host: 'db.test', port: 5999, db: 'qa', user: 'ana', pw: 'p@ss', ssl: 'disable' });
});
test('reads .env lines and remembers the variable name', () => {
  const e = {};
  parseEnvText("# x\r\nDB_HOST=h\r\nDB_PORT=5434\r\nDB_NAME=d\r\nDB_USER=u\r\nPROD_DB_PASSWORD='a#b'\r\n", e);
  assert.deepEqual(e, { host: 'h', port: 5434, db: 'd', user: 'u', pw: 'a#b', envVar: 'PROD_DB_PASSWORD' });
});
test('ignores text without connection data', () => { const e = {}; assert.equal(parseEnvText('hola\nFOO=1', e), 0); assert.deepEqual(e, {}); });
test('formats values', () => {
  assert.deepEqual([size(0), size(500), size(212000000), duration(59.6), duration(125)], ['0 KB', '1 KB', '202.2 MB', '1 min 0 s', '2 min 5 s']);
  assert.equal(esc(`<a b="c">'`), '&lt;a b=&quot;c&quot;&gt;&#39;');
});
