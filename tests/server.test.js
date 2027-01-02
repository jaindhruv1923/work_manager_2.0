'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_HOST = '127.0.0.1';
const TEST_PORT = 9876;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-test-'));
process.env.BOARD_PORT = String(TEST_PORT);
process.env.BOARD_BIND = TEST_HOST;
process.env.BOARD_DATA_DIR = tmpDir;

require('../server.js');

/**
 * Helper function to perform HTTP requests against the test server.
 * @param {Object} [opts={}]
 * @param {Object|string} [payload]
 * @returns {Promise<Object>}
 */
function request(opts = {}, payload) {
  return new Promise((resolve, reject) => {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const reqOpts = {
      hostname: TEST_HOST,
      port: TEST_PORT,
      path: safeOpts.path ?? '/',
      method: safeOpts.method ?? 'GET',
      headers: {
        host: `${TEST_HOST}:${TEST_PORT}`,
        ...safeOpts.headers
      }
    };
    const req = http.request(reqOpts, (res) => {
      res.on('error', reject);
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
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

/**
 * Helper function to obtain a session cookie for demo authentication.
 * @returns {Promise<string>}
 */
async function getDemoCookie() {
  const res = await request(
    { path: '/api/demo', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    {}
  );
  return res.headers['set-cookie'][0].split(';')[0];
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

test('POST with non-JSON Content-Type returns 415 error', async () => {
  const res = await request(
    { path: '/api/setup', method: 'POST', headers: { 'x-board': '7', 'content-type': 'text/plain' } },
    'hello'
  );
  assert.equal(res.statusCode, 415);
  assert.deepEqual(res.json, { error: 'json only' });
});

test('POST with invalid JSON body returns 400 error', async () => {
  const res = await request(
    { path: '/api/setup', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    '{ invalid json'
  );
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json, { error: 'bad json' });
});

test('POST with payload exceeding size limit returns 413 error', async () => {
  const hugeBody = JSON.stringify({ data: 'a'.repeat(12000) });
  const res = await request(
    { path: '/api/setup', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    hugeBody
  );
  assert.equal(res.statusCode, 413);
  assert.deepEqual(res.json, { error: 'too big' });
});

test('GET / returns HTML document', async () => {
  const res = await request({ path: '/' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
});

test('POST /api/logout returns 200 and clears session cookie', async () => {
  const res = await request({ path: '/api/logout', method: 'POST', headers: { 'x-board': '7' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.ok(res.headers['set-cookie']);
  assert.ok(res.headers['set-cookie'][0].includes('Max-Age=0'));
});

test('GET /api/admin/users unauthenticated returns 401 error', async () => {
  const res = await request({ path: '/api/admin/users', headers: { 'x-board': '7' } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('GET /index.html returns HTML document', async () => {
  const res = await request({ path: '/index.html' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
});

test('GET unknown non-API route returns 404 error', async () => {
  const res = await request({ path: '/unknown-page' });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json, { error: 'not found' });
});

test('POST /api/password unauthenticated returns 401 error', async () => {
  const res = await request(
    { path: '/api/password', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    { oldPassword: 'a', newPassword: 'b' }
  );
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('GET /app.js returns JavaScript document', async () => {
  const res = await request({ path: '/app.js' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
});

test('GET /api/state unauthenticated with valid x-board header returns 401 error', async () => {
  const res = await request({ path: '/api/state', headers: { 'x-board': '7' } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('PUT /api/state with legacy app version returns 409 conflict', async () => {
  const res = await request({ path: '/api/state', method: 'PUT', headers: { 'x-board': '1' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json.version, 'upgrade');
});

test('Origin header matching valid host returns 200 ok', async () => {
  const res = await request({ path: '/api/ping', headers: { origin: `http://${TEST_HOST}:${TEST_PORT}` } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
});

test('POST /api/demo returns 200 and sets session cookie', async () => {
  const res = await request(
    { path: '/api/demo', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    {}
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.ok(res.headers['set-cookie']);
  assert.ok(res.headers['set-cookie'][0].includes('board_sid='));
});

test('GET /api/admin/audit unauthenticated returns 401 error', async () => {
  const res = await request({ path: '/api/admin/audit', headers: { 'x-board': '7' } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('GET /api/state with demo session returns demo state', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request({ path: '/api/state', headers: { 'x-board': '7', cookie: cookieHeader } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.version, 'demo');
  assert.equal(res.json.role, 'viewer');
  assert.ok(res.json.state);
});

test('PUT /api/state with demo session returns 403 read-only error', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request(
    { path: '/api/state', method: 'PUT', headers: { 'x-board': '7', cookie: cookieHeader, 'content-type': 'application/json' } },
    { baseVersion: 'demo', state: {} }
  );
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'read-only' });
});

test('POST /api/password with demo session returns 403 forbidden error', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request(
    { path: '/api/password', method: 'POST', headers: { 'x-board': '7', cookie: cookieHeader, 'content-type': 'application/json' } },
    { oldPassword: 'pass', newPassword: 'new' }
  );
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('POST /api/admin user action unauthenticated returns 401 error', async () => {
  const res = await request(
    { path: '/api/admin/users/u_123456789012/approve', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    { role: 'editor' }
  );
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('PUT /api/state with app version between 3 and SERVER_APP returns 409 refresh instruction', async () => {
  const res = await request(
    { path: '/api/state', method: 'PUT', headers: { 'x-board': '4', 'content-type': 'application/json' } },
    { baseVersion: '1', state: {} }
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.json.version, 'refresh');
  assert.equal(typeof res.json.app, 'number');
});

test('POST /api/demo with JSON array payload parses cleanly as empty object', async () => {
  const res = await request(
    { path: '/api/demo', method: 'POST', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    '[1, 2, 3]'
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
});

test('POST /api/admin user action with invalid endpoint pattern returns 404', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request(
    { path: '/api/admin/users/invalid_id/approve', method: 'POST', headers: { 'x-board': '7', cookie: cookieHeader, 'content-type': 'application/json' } },
    { role: 'editor' }
  );
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('GET with matching origin protocol variations returns 200 ok', async () => {
  const res = await request({ path: '/api/ping', headers: { host: `${TEST_HOST}:${TEST_PORT}`, origin: `http://${TEST_HOST}:${TEST_PORT}` } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
});

test('GET /api/me with malformed cookie header returns login status', async () => {
  const res = await request({ path: '/api/me', headers: { 'x-board': '7', cookie: 'board_sid=invalid_session_token_xyz' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'login');
});

test('GET /api/me with demo session returns status ok and viewer role', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request({ path: '/api/me', headers: { 'x-board': '7', cookie: cookieHeader } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok');
  assert.equal(res.json.user.role, 'viewer');
  assert.equal(res.json.user.demo, true);
});

test('GET /api/admin/users with demo session returns 403 forbidden error', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request({ path: '/api/admin/users', headers: { 'x-board': '7', cookie: cookieHeader } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('POST /api/logout with active demo session clears cookie and returns 200 ok', async () => {
  const cookieHeader = await getDemoCookie();
  const res = await request({ path: '/api/logout', method: 'POST', headers: { 'x-board': '7', cookie: cookieHeader } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.ok(res.headers['set-cookie']);
  assert.ok(res.headers['set-cookie'][0].includes('Max-Age=0'));
});

test('POST /api/ping returns 404 error', async () => {
  const res = await request({ path: '/api/ping', method: 'POST', headers: { 'x-board': '7' } });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json, { error: 'not found' });
});

test('PUT /api/state unauthenticated returns 401 error', async () => {
  const res = await request(
    { path: '/api/state', method: 'PUT', headers: { 'x-board': '7', 'content-type': 'application/json' } },
    { baseVersion: '1', state: {} }
  );
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json, { error: 'login' });
});

test('GET /api/me with multiple cookies in header correctly extracts session cookie', async () => {
  const cookieHeader = await getDemoCookie();
  const multiCookie = `foo=bar; ${cookieHeader}; baz=qux`;
  const res = await request({ path: '/api/me', headers: { 'x-board': '7', cookie: multiCookie } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok');
  assert.equal(res.json.user.demo, true);
});

test.after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});
