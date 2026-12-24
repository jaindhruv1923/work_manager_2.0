'use strict';
// auth.js: accounts, sign-in sessions, approval, attempt limits and the activity log.
// No packages. Passwords are never stored: only a salted scrypt hash. Session tokens are stored only as hashes.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Creates and returns the authentication and session management module instance.
 * 
 * @param {string} dataDir - Directory path where auth.json, audit.jsonl, and setup codes are stored.
 * @param {function(string): void} log - Logging function for errors and status messages.
 * @returns {Object} An object containing authentication methods, session handlers, and audit tools.
 */
module.exports = function createAuth(dataDir, log) {
  const FILE = path.join(dataDir, 'auth.json');
  const AUDIT = path.join(dataDir, 'audit.jsonl');
  const CODE_FILE = path.join(dataDir, 'setup-code.txt');

  const IDLE_MS = 30 * 864e5;        // signed out after 30 days without use
  const MAX_AGE_MS = 90 * 864e5;     // and never stays signed in longer than 90 days
  const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
  const MAX_PENDING = 50, MAX_USERS = 500;

  /* ---------- storage (fails closed: a damaged file stops the server instead of re-opening setup) ---------- */
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
      return { users: Array.isArray(j.users) ? j.users : [], sessions: j.sessions && typeof j.sessions === 'object' ? j.sessions : {} };
    } catch (e) {
      if (e.code === 'ENOENT') return { users: [], sessions: {} };
      throw new Error('auth.json is damaged: ' + e.message);
    }
  }
  let db = load();
  const mtime = () => { try { return fs.statSync(FILE).mtimeMs; } catch (err) { return 0; } };
  let seenMtime = mtime();
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, FILE);
    seenMtime = mtime();
  }
  // If the account file was changed from outside (for example by reset_owner_password.js), pick that up.
  function fresh() {
    const m = mtime();
    if (m && m !== seenMtime) {
      try { db = load(); seenMtime = m; } catch (e) { log('auth.json changed but cannot be read: ' + e.message); }
    }
  }
  const now = () => Date.now();
  const iso = () => new Date().toISOString();
  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  const newId = () => 'u_' + crypto.randomBytes(6).toString('hex');

  /* ---------- audit log ---------- */
  let auditCount = 0;
  function audit(who, ip, action, detail) {
    try {
      fs.appendFileSync(AUDIT, JSON.stringify({ at: iso(), who: String(who || '').slice(0, 120), ip: String(ip || '').slice(0, 64), action, detail: String(detail || '').slice(0, 400) }) + '\n');
      if (++auditCount % 100 === 0 && fs.statSync(AUDIT).size > 1024 * 1024) {
        const lines = fs.readFileSync(AUDIT, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(AUDIT, lines.slice(-500).join('\n') + '\n');
      }
    } catch (e) { log('audit failed: ' + e.message); }
  }
  function readAudit(n = 100) {
    try {
      const lines = fs.readFileSync(AUDIT, 'utf8').split('\n').filter(Boolean).slice(-Math.min(n, 300));
      return lines.map(l => { try { return JSON.parse(l); } catch (err) { return null; } }).filter(Boolean).reverse();
    } catch (err) { return []; }
  }

  /* ---------- checks ---------- */
  const normEmail = v => String(v || '').trim().toLowerCase();
  const normName = v => String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  function checkInput({ name, email, password }) {
    if (!name || name.length > 60) return 'Please enter your name (up to 60 characters).';
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email) || email.length > 254) return 'Please enter a valid email address.';
    if (typeof password !== 'string' || password.length < 10) return 'Use a password of at least 10 characters.';
    if (password.length > 200) return 'That password is too long (200 characters at most).';
    const emailPrefix = email.split('@')[0];
    if (password.toLowerCase().includes(emailPrefix) && emailPrefix.length >= 4) return 'The password should not contain your email name.';
    return '';
  }

  /* ---------- passwords ---------- */
  function hashPassword(pw) {
    return new Promise((resolve, reject) => {
      const salt = crypto.randomBytes(16);
      crypto.scrypt(pw, salt, 32, SCRYPT, (e, key) => (e ? reject(e) : resolve(`scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`)));
    });
  }
  function verifyPassword(pw, stored) {
    return new Promise(resolve => {
      const parts = String(stored).split('$');
      if (parts[0] !== 'scrypt' || parts.length !== 6) return resolve(false);
      const [, N, r, p, saltB, keyB] = parts;
      const salt = Buffer.from(saltB, 'base64'), want = Buffer.from(keyB, 'base64');
      crypto.scrypt(pw, salt, want.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem }, (e, key) => resolve(!e && key.length === want.length && crypto.timingSafeEqual(key, want)));
    });
  }
  let dummy = null;   // so an unknown email takes as long to reject as a wrong password
  const dummyHash = async () => dummy || (dummy = await hashPassword(crypto.randomBytes(12).toString('hex')));

  /* ---------- attempt limits (in memory) ---------- */
  const fails = new Map();
  function locked(key) { const f = fails.get(key); return !!f && f.until > now(); }
  function recordFail(key, max, windowMs = 15 * 60e3) {
    const t = now(); let f = fails.get(key);
    if (!f || t - f.first > windowMs) f = { n: 0, first: t, until: 0 };
    f.n++; if (f.n >= max) f.until = t + windowMs;
    fails.set(key, f);
    if (fails.size > 5000) for (const [k, v] of fails) if (v.until < t && t - v.first > windowMs) fails.delete(k);
  }
  const clearFail = key => fails.delete(key);
  const signups = new Map();
  function signupAllowed(ip) {
    const t = now(); const list = (signups.get(ip) || []).filter(x => t - x < 3600e3);
    if (list.length >= 5) { signups.set(ip, list); return false; }
    list.push(t); signups.set(ip, list); return true;
  }

  /* ---------- sessions ---------- */
  function pruneSessions() {
    const t = now(); let changed = false;
    for (const [h, s] of Object.entries(db.sessions)) {
      if (t - s.seen > IDLE_MS || t - s.created > MAX_AGE_MS || !db.users.some(u => u.id === s.uid)) { delete db.sessions[h]; changed = true; }
    }
    if (changed) save();
  }
  function startSession(uid) {
    const token = crypto.randomBytes(32).toString('base64url');
    db.sessions[sha(token)] = { uid, created: now(), seen: now() };
    const mine = Object.entries(db.sessions).filter(([, s]) => s.uid === uid).sort((a, b) => a[1].created - b[1].created);
    while (mine.length > 10) delete db.sessions[mine.shift()[0]];   // at most 10 devices per person
    return token;
  }
  /* ---------- "just visiting": a read-only look at the demo board, with no account ---------- */
  // Kept in memory only (a restart simply ends them), so visitors never fill auth.json or appear in the people list.
  const DEMO_USER = Object.freeze({ id: 'u_demo', name: 'Sample Visitor', email: 'visitor@sample.example', role: 'viewer', status: 'approved', demo: true });
  const demoSessions = new Map();
  const DEMO_IDLE_MS = 12 * 3600e3, DEMO_MAX_MS = 24 * 3600e3, DEMO_CAP = 500;
  const demoHits = new Map();
  function startDemo(ip) {
    if (!hasOwner()) return { error: 'This board is not set up yet.', code: 409 };
    const t = now(); const list = (demoHits.get(ip) || []).filter(x => t - x < 3600e3);
    if (list.length >= 20) { demoHits.set(ip, list); return { error: 'Too many demo visits from this device. Try again later.', code: 429 }; }
    list.push(t); demoHits.set(ip, list);
    for (const [h, s] of demoSessions) if (t - s.seen > DEMO_IDLE_MS || t - s.created > DEMO_MAX_MS) demoSessions.delete(h);
    while (demoSessions.size >= DEMO_CAP) demoSessions.delete(demoSessions.keys().next().value);   // drop the oldest
    const token = crypto.randomBytes(32).toString('base64url');
    demoSessions.set(sha(token), { created: t, seen: t });
    audit('visitor', ip, 'demo_visit', 'opened the demo board');
    return { ok: true, token };
  }

  function sessionFrom(token) {
    fresh();
    if (!token || typeof token !== 'string' || token.length > 100) return null;
    const h = sha(token);
    const d = demoSessions.get(h);
    if (d) {
      const t = now();
      if (t - d.seen > DEMO_IDLE_MS || t - d.created > DEMO_MAX_MS) { demoSessions.delete(h); return null; }
      d.seen = t;
      return { user: DEMO_USER, hash: h, demo: true };
    }
    const s = db.sessions[h];
    if (!s) return null;
    const t = now();
    if (t - s.seen > IDLE_MS || t - s.created > MAX_AGE_MS) { delete db.sessions[h]; save(); return null; }
    const user = db.users.find(u => u.id === s.uid);
    if (!user) { delete db.sessions[h]; save(); return null; }
    if (t - s.seen > 3600e3) { s.seen = t; save(); }
    return { user, hash: h };
  }
  const endSession = hash => { demoSessions.delete(hash); if (db.sessions[hash]) { delete db.sessions[hash]; save(); } };
  function endAllFor(uid, exceptHash) {
    for (const [h, s] of Object.entries(db.sessions)) if (s.uid === uid && h !== exceptHash) delete db.sessions[h];
    save();
  }
  pruneSessions();

  /* ---------- accounts ---------- */
  const hasOwner = () => { fresh(); return db.users.some(u => u.role === 'owner'); };
  const pub = u => ({ id: u.id, name: u.name, email: u.email, role: u.role, status: u.status, createdAt: u.createdAt, approvedAt: u.approvedAt, lastLoginAt: u.lastLoginAt });
  const ownerName = () => { const o = db.users.find(u => u.role === 'owner'); return o ? o.name : ''; };
  const pendingCount = () => db.users.filter(u => u.status === 'pending').length;

  // While nobody owns the board yet, a one-time setup code is kept in setup-code.txt (needed unless you are on this very PC).
  function ensureSetupCode() {
    if (hasOwner()) { try { fs.unlinkSync(CODE_FILE); } catch (err) { /* none */ } return; }
    if (!fs.existsSync(CODE_FILE)) fs.writeFileSync(CODE_FILE, crypto.randomBytes(9).toString('base64url') + '\n', { mode: 0o600 });
  }
  function codeMatches(code) {
    try {
      const want = sha(fs.readFileSync(CODE_FILE, 'utf8').trim()), got = sha(String(code || '').trim());
      return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
    } catch (err) { return false; }
  }
  ensureSetupCode();

  const fail = (error, code) => ({ error, code });

  async function setupOwner(body, { local, ip }) {
    if (hasOwner()) return fail('This board is already set up.', 409);
    if (!local) {
      if (locked('setup:' + ip)) return fail('Too many attempts. Try again later.', 429);
      if (!codeMatches(body.code)) { recordFail('setup:' + ip, 5); audit('', ip, 'setup_denied', ''); return fail('That setup code is not right.', 403); }
    }
    const input = { name: normName(body.name), email: normEmail(body.email), password: body.password };
    const bad = checkInput(input); if (bad) return fail(bad, 400);
    const pass = await hashPassword(input.password);
    if (hasOwner()) return fail('This board is already set up.', 409);
    const u = { id: newId(), name: input.name, email: input.email, pass, role: 'owner', status: 'approved', createdAt: iso(), approvedAt: iso(), lastLoginAt: iso() };
    db.users.push(u);
    const token = startSession(u.id); save();
    ensureSetupCode();
    audit(u.email, ip, 'setup', 'owner account created');
    return { ok: true, token, user: u };
  }

  async function signup(body, { ip }) {
    if (!hasOwner()) return fail('This board is not set up yet.', 409);
    if (!signupAllowed(ip)) return fail('Too many requests from this device. Try again in an hour.', 429);
    const input = { name: normName(body.name), email: normEmail(body.email), password: body.password };
    const bad = checkInput(input); if (bad) return fail(bad, 400);
    if (db.users.length >= MAX_USERS || pendingCount() >= MAX_PENDING) return fail('Too many open requests right now. Please try again later.', 429);
    if (db.users.some(u => u.email === input.email)) return fail('That email already has an account. Try signing in instead.', 409);
    const pass = await hashPassword(input.password);
    if (db.users.some(u => u.email === input.email)) return fail('That email already has an account. Try signing in instead.', 409);
    const u = { id: newId(), name: input.name, email: input.email, pass, role: 'viewer', status: 'pending', createdAt: iso(), approvedAt: null, lastLoginAt: iso() };
    db.users.push(u);
    const token = startSession(u.id); save();
    audit(u.email, ip, 'request_access', `${u.name} asked for access`);
    return { ok: true, token, user: u };
  }

  async function login(body, { ip }) {
    fresh();
    const email = normEmail(body.email), k1 = 'u:' + email + '|' + ip, k2 = 'ip:' + ip;
    if (locked(k1) || locked(k2)) return fail('Too many attempts. Wait a few minutes and try again.', 429);
    const u = db.users.find(x => x.email === email);
    const pw = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const good = await verifyPassword(pw, u ? u.pass : await dummyHash());
    if (!u || !good) {
      recordFail(k1, 6); recordFail(k2, 30);
      audit(email, ip, 'login_failed', '');
      return fail('Wrong email or password.', 401);
    }
    clearFail(k1);
    u.lastLoginAt = iso();
    const token = startSession(u.id); save();
    audit(u.email, ip, 'login', '');
    return { ok: true, token, user: u };
  }

  async function changePassword(user, body, { ip, keepHash }) {
    if (!(await verifyPassword(String(body.current || '').slice(0, 200), user.pass))) { audit(user.email, ip, 'password_change_failed', ''); return fail('Your current password is not right.', 403); }
    const bad = checkInput({ name: user.name, email: user.email, password: body.next }); if (bad) return fail(bad, 400);
    user.pass = await hashPassword(body.next);
    endAllFor(user.id, keepHash);   // every other device is signed out
    audit(user.email, ip, 'password_changed', '');
    return { ok: true };
  }

  // Used only by reset_owner_password.js, which runs on this PC: proof that whoever runs it can already read the files.
  async function resetOwnerPassword(newPassword) {
    fresh();
    const o = db.users.find(u => u.role === 'owner');
    if (!o) return fail('There is no owner account yet. Open the board and create one.', 404);
    const bad = checkInput({ name: o.name, email: o.email, password: newPassword }); if (bad) return fail(bad, 400);
    o.pass = await hashPassword(newPassword);
    endAllFor(o.id);                       // signed out everywhere, with the new password
    audit(o.email, 'this PC', 'password_reset', 'owner password reset with the local tool');
    save();
    return { ok: true, email: o.email };
  }

  /* ---------- admin actions (the route checks that the caller is the owner) ---------- */
  const find = id => db.users.find(u => u.id === id);
  const isRole = r => r === 'viewer' || r === 'editor';
  function adminAct(action, id, role, actor, ip) {
    const u = find(id);
    if (!u) return fail('No such person.', 404);
    if (u.role === 'owner') return fail('The owner account cannot be changed here.', 400);
    if (action === 'approve') {
      if (!isRole(role)) return fail('Choose Viewer or Editor.', 400);
      u.status = 'approved'; u.role = role; u.approvedAt = iso();
      audit(actor.email, ip, 'approve', `${u.name} approved as ${role}`);
    } else if (action === 'role') {
      if (!isRole(role) || u.status !== 'approved') return fail('Choose Viewer or Editor for an approved person.', 400);
      u.role = role; audit(actor.email, ip, 'role', `${u.name} is now ${role}`);
    } else if (action === 'block') {
      u.status = 'blocked'; endAllFor(u.id); audit(actor.email, ip, 'block', `${u.name} blocked`);
    } else if (action === 'unblock') {
      if (u.status !== 'blocked') return fail('That person is not blocked.', 400);
      u.status = 'approved'; audit(actor.email, ip, 'unblock', `${u.name} unblocked`);
    } else if (action === 'remove') {
      db.users = db.users.filter(x => x.id !== id); endAllFor(id); audit(actor.email, ip, 'remove', `${u.name} removed`);
    } else return fail('Unknown action.', 400);
    save();
    return { ok: true };
  }

  return {
    hasOwner, ownerName, pendingCount, pub,
    listUsers: () => db.users.filter(u => u.role !== 'owner').map(pub).sort((a, b) => (a.status === 'pending' ? -1 : 1) - (b.status === 'pending' ? -1 : 1) || b.createdAt.localeCompare(a.createdAt)),
    setupOwner, signup, login, changePassword, adminAct, resetOwnerPassword, startDemo,
    sessionFrom, endSession, audit, readAudit,
    cookieMaxAge: Math.floor(IDLE_MS / 1000)
  };
};
