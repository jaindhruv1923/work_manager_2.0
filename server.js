'use strict';
// Task board server. Serves the page and the saved tasks, and decides who may see or change what.
// Runs only on this PC (127.0.0.1) unless you deliberately change BOARD_BIND. No internet, no packages.

const http = require('http');
const fs = require('fs');
const path = require('path');
const createStore = require('./store');
const createAuth = require('./auth');

const PORT = Number(process.env.BOARD_PORT) || 4173;
const BIND = process.env.BOARD_BIND || '127.0.0.1';
const DIR = __dirname;
const DATA_DIR = process.env.BOARD_DATA_DIR || DIR;
const TRUST_PROXY = process.env.BOARD_TRUST_PROXY === '1';   // only behind your own HTTPS proxy
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`,
  ...(process.env.BOARD_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)]);
// Page/server version. A window showing an older page reloads itself (see app.js).
const SERVER_APP = Number(process.env.BOARD_APP) || 7;   // (BOARD_APP is only for testing)
const LOG = path.join(DATA_DIR, 'board.log');

/**
 * @param {string} msg
 */
function log(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()}  ${msg}\n`); } catch (_) { /* ignore */ }
}

const store = createStore(DATA_DIR, log);
let auth;
try { auth = createAuth(DATA_DIR, log); } catch (e) { log('FATAL: ' + e.message); console.error(e.message); process.exit(1); }

/* ---------- small helpers ---------- */
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
/**
 * @param {http.ServerResponse} res
 * @param {number} code
 * @param {any} body
 * @param {string} [type]
 * @param {Object} [extra]
 */
function send(res, code, body, type = 'application/json; charset=utf-8', extra) {
  res.writeHead(code, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin', ...extra
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
/**
 * @param {http.IncomingMessage} req
 * @param {string} name
 * @returns {string}
 */
function cookie(req, name) {
  const h = req.headers.cookie; if (!h) return '';
  for (const part of h.split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
  return '';
}
/** @param {http.IncomingMessage} req */
const isSecure = req => !!req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
const sessionCookie = (req, token) => `board_sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${auth.cookieMaxAge}${isSecure(req) ? '; Secure' : ''}`;
const clearCookie = req => `board_sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isSecure(req) ? '; Secure' : ''}`;
/** @param {http.IncomingMessage} req */
function clientIp(req) {
  if (TRUST_PROXY) { const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (x) return x.slice(0, 64); }
  return String(req.socket.remoteAddress || '').replace('::ffff:', '').slice(0, 64);
}
// "On this very PC": a direct loopback connection to 127.0.0.1/localhost with no proxy headers.
// A tunnel or proxy in front of the server will not look like this, so a stranger can never claim the board that way.
/**
 * @param {http.IncomingMessage} req
 * @param {string} host
 * @returns {boolean}
 */
function isLocalDirect(req, host) {
  const a = String(req.socket.remoteAddress || '');
  if (!(a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1')) return false;
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return false;
  return !['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'via', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'x-original-host'].some(h => req.headers[h]);
}
/**
 * @param {http.IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<any>}
 */
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(Object.assign(new Error('json only'), { code: 415 }));
    let size = 0, over = false; const chunks = [];
    req.on('data', c => {
      if (over) return;                                   // stop keeping anything once it is too big
      size += c.length;
      if (size > limit) { over = true; chunks.length = 0; reject(Object.assign(new Error('too big'), { code: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); }
      catch (_) { reject(Object.assign(new Error('bad json'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}
/**
 * @param {http.ServerResponse} res
 * @param {string} name
 * @param {string} type
 */
function sendFile(res, name, type) {
  try {
    const body = fs.readFileSync(path.join(DIR, name));
    send(res, 200, body, type, type.startsWith('text/html') ? { 'Content-Security-Policy': CSP } : undefined);
  } catch (err) {
    log('file read error: ' + (err && err.message || err));
    send(res, 500, { error: 'server error' });
  }
}

// A window from before the sign-in system is still open somewhere: show it a notice and never let it save.
function legacyNotice() {
  return {
    state: { people: [], tasks: [{ id: 'upgrade', title: 'The board was upgraded. Close this window and open "Task Board" from your Desktop.',
      note: 'Your tasks are safe. Nothing in this window will be saved.', due: '', stage: 0, waitingOn: '', movedAt: null, feedbackIn: false, createdAt: new Date().toISOString() }] },
    version: 'upgrade'
  };
}

/* ---------- the web server ---------- */
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (e && e.code && typeof e.code === 'number') {
      if (e.code === 413) {   // answer first, then hang up so a huge upload is not read to the end
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.socket.destroy());
      }
      return send(res, e.code, { error: e.message });
    }
    log('error: ' + (e && e.stack || e));
    if (!res.headersSent) send(res, 500, { error: 'server error' });
  });
});
server.requestTimeout = 30000;

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handle(req, res) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!HOSTS.has(host)) return send(res, 403, { error: 'forbidden' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return send(res, 403, { error: 'forbidden' });
  const url = String(req.url || '').split('?')[0];
  const ctx = { ip: clientIp(req), local: isLocalDirect(req, host) };

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) { log('page served'); return sendFile(res, 'index.html', 'text/html; charset=utf-8'); }
  if (req.method === 'GET' && url === '/app.js') return sendFile(res, 'app.js', 'text/javascript; charset=utf-8');
  if (req.method === 'GET' && url === '/favicon.ico') return send(res, 204, '');
  if (url.startsWith('/api/')) return api(req, res, url, ctx);
  send(res, 404, { error: 'not found' });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} url
 * @param {Object} ctx
 */
async function api(req, res, url, ctx) {
  const method = req.method;
  if (method === 'GET' && url === '/api/ping') return send(res, 200, { ok: true });

  // Each page sends its own version as "X-Board: <n>". A page older than this server never gets data:
  // pages from before 3 get a notice, pages 3 and up get an empty answer that makes them refresh themselves.
  const appVer = Number(req.headers['x-board']) || 0;
  if (url === '/api/state' && appVer < SERVER_APP) {
    const code = method === 'GET' ? 200 : 409;
    if (appVer < 3) return send(res, code, legacyNotice());
    return send(res, code, { state: { sections: [], people: [], tasks: [], settings: { trail: true } }, version: 'refresh', app: SERVER_APP });
  }
  if (!appVer) return send(res, 403, { error: 'forbidden' });   // every other call must come from the page

  const sess = auth.sessionFrom(cookie(req, 'board_sid'));
  const user = sess && sess.user;
  const approved = !!user && user.status === 'approved';
  const owner = approved && user.role === 'owner';
  const setCookie = token => ({ 'Set-Cookie': sessionCookie(req, token) });
  const answer = (r, extra) => (r.error ? send(res, r.code || 400, { error: r.error }) : send(res, 200, extra || { ok: true }, undefined, r.token ? setCookie(r.token) : undefined));

  /* --- who am I --- */
  if (method === 'GET' && url === '/api/me') {
    const base = { app: SERVER_APP };
    if (!auth.hasOwner()) return send(res, 200, { ...base, status: 'setup', needsCode: !ctx.local });
    if (!user) return send(res, 200, { ...base, status: 'login' });
    if (user.status === 'pending') return send(res, 200, { ...base, status: 'pending', name: user.name, ownerName: auth.ownerName() });
    if (user.status === 'blocked') return send(res, 200, { ...base, status: 'blocked' });
    return send(res, 200, { ...base, status: 'ok', user: { id: user.id, name: user.name, email: user.email, role: user.role, demo: !!sess.demo }, ownerName: sess.demo ? '' : auth.ownerName(), pending: owner ? auth.pendingCount() : undefined });
  }

  /* --- sign up / sign in / out --- */
  if (method === 'POST' && ['/api/setup', '/api/signup', '/api/login', '/api/demo'].includes(url)) {
    const body = await readJson(req, 10 * 1024);
    if (user && url !== '/api/setup') { auth.endSession(sess.hash); }   // signing in as someone else replaces this session
    if (url === '/api/setup') return answer(await auth.setupOwner(body, ctx));
    if (url === '/api/signup') return answer(await auth.signup(body, ctx));
    if (url === '/api/demo') return answer(auth.startDemo(ctx.ip));       // "just visiting": the demo board, read-only, no account
    return answer(await auth.login(body, ctx));
  }
  if (method === 'POST' && url === '/api/logout') {
    if (sess) { if (!sess.demo) auth.audit(user.email, ctx.ip, 'logout', ''); auth.endSession(sess.hash); }
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': clearCookie(req) });
  }
  if (method === 'POST' && url === '/api/password') {
    if (sess && sess.demo) return send(res, 403, { error: 'forbidden' });
    if (!approved) return send(res, 401, { error: 'login' });
    const body = await readJson(req, 10 * 1024);
    return answer(await auth.changePassword(user, body, { ip: ctx.ip, keepHash: sess.hash }));
  }

  /* --- the tasks --- */
  if (url === '/api/state' && (method === 'GET' || method === 'PUT')) {
    if (!user) return send(res, 401, { error: 'login' });
    if (user.status === 'pending') return send(res, 403, { error: 'pending' });
    if (user.status === 'blocked') return send(res, 403, { error: 'blocked' });
    const role = user.role;

    // A visitor only ever gets the made-up demo board. The real tasks are never read for them.
    if (sess.demo) {
      if (method === 'GET') return send(res, 200, { state: store.demoState(), version: 'demo', app: SERVER_APP, role: 'viewer' });
      return send(res, 403, { error: 'read-only' });
    }

    if (method === 'GET') {
      const st = store.readState();
      return send(res, 200, { state: store.viewFor(st, role), version: store.versionOf(), app: SERVER_APP, role });
    }

    if (role === 'viewer') return send(res, 403, { error: 'read-only' });
    const body = await readJson(req, 2 * 1024 * 1024);
    const stored = store.readState();
    const current = store.versionOf();
    if (String(body.baseVersion) !== current) {
      return send(res, 409, { state: store.viewFor(stored, role), version: current, app: SERVER_APP, role });
    }
    let next;
    try { next = role === 'owner' ? store.clean(body.state) : store.mergeEditor(stored, body.state); }
    catch (_) { return send(res, 400, { error: 'bad request' }); }
    if (role !== 'owner') {
      const what = store.diffSummary(stored, next);
      if (what) auth.audit(user.email, ctx.ip, 'edit', what);
    }
    store.writeAtomic(next);
    return send(res, 200, { version: store.versionOf() });
  }

  /* --- the owner's admin panel --- */
  if (url.startsWith('/api/admin/')) {
    if (!owner) return send(res, user ? 403 : 401, { error: user ? 'forbidden' : 'login' });
    if (method === 'GET' && url === '/api/admin/users') return send(res, 200, { users: auth.listUsers() });
    if (method === 'GET' && url === '/api/admin/audit') return send(res, 200, { entries: auth.readAudit(100) });
    const m = /^\/api\/admin\/users\/(u_[0-9a-f]{12})\/(approve|role|block|unblock|remove)$/.exec(url);
    if (method === 'POST' && m) {
      const body = await readJson(req, 2 * 1024);
      return answer(auth.adminAct(m[2], m[1], body.role, user, ctx.ip));
    }
  }

  send(res, 404, { error: 'not found' });
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE') { process.exit(0); } // already running: nothing to do
  log('server error: ' + e.message);
  process.exit(1);
});

server.listen(PORT, BIND, () => log(`started on http://${BIND}:${PORT}  data=${store.FILE}  app=${SERVER_APP}`));
