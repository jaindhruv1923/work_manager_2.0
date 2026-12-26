'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-test-'));
process.env.BOARD_PORT = '9876';
process.env.BOARD_BIND = '127.0.0.1';
process.env.BOARD_DATA_DIR = tmpDir;

require('../server.js');

function request(opts = {}, payload) {
  return new Promise((resolve, reject) => {
    const reqOpts = {
      hostname: '127.0.0.1',
      port: 9876,
      path: opts.path ?? '/',
      method: opts.method ?? 'GET',
      headers: {
        host: '127.0.0.1:9876',
        ...opts.headers
      }
    };
    const req = http.request(reqOpts, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ statusCode: res.statusCode, headers: res.headers, raw: data, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) {
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      req.write(body);
    }
    req.end();
  });
}

test('GET /api/ping returns 200 ok', async () => {
  const res = await request({ path: '/api/ping' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
});

test('Host header validation rejects invalid host', async () => {
  const res = await request({ path: '/api/ping', headers: { host: 'evil.com' } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('Origin header validation rejects mismatched origin', async () => {
  const res = await request({ path: '/api/ping', headers: { origin: 'http://evil.com' } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('GET unknown endpoint returns 404', async () => {
  const res = await request({ path: '/api/unknown' });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json, { error: 'not found' });
});

test('GET /api/me returns initial setup status when unconfigured', async () => {
  const res = await request({ path: '/api/me' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'setup');
  assert.equal(typeof res.json.app, 'number');
});

test('GET /api/state with legacy app version returns upgrade notice', async () => {
  const res = await request({ path: '/api/state', headers: { 'x-board': '1' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.version, 'upgrade');
  assert.ok(Array.isArray(res.json.state.tasks));
});

test('GET /favicon.ico returns 204 no content', async () => {
  const res = await request({ path: '/favicon.ico' });
  assert.equal(res.statusCode, 204);
  assert.equal(res.raw, '');
});

test('GET /api/state with app version between 3 and SERVER_APP returns refresh instruction', async () => {
  const res = await request({ path: '/api/state', headers: { 'x-board': '4' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.version, 'refresh');
});

test('API request missing x-board header returns 403 forbidden', async () => {
  const res = await request({ path: '/api/setup', method: 'POST' });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test.after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});
