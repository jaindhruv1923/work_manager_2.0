'use strict';
// Security tests for the task board server. Starts throwaway servers with throwaway data and attacks them.
// Run:  node tests/security.test.js        (from the task_board folder)

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const results = [];
const rnd = () => crypto.randomBytes(9).toString('base64url');
const pw = () => 'Zq' + rnd() + '7!';          // a fresh strong password every time; never printed

/**
 * Records the result of a single security test assertion.
 * @param {string} name - Human-readable description of the test check.
 * @param {boolean} ok - Truthy if the test assertion passed, falsy otherwise.
 * @param {any} [detail] - Additional debugging information on failure.
 */
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail: ok ? '' : String(detail ?? '') }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- tiny HTTP client with a cookie jar ---------- */
/**
 * Creates a new empty cookie jar object for tracking session cookies.
 * @returns {Object<string, string>} A dictionary mapping cookie names to values.
 */
function makeJar() { return {}; }

/**
 * Formats a cookie jar object into an HTTP Cookie header string.
 * @param {Object} jar - Cookie jar dictionary.
 * @returns {string} Formatted Cookie header value or empty string.
 */
function formatJarCookies(jar) {
  if (!jar || typeof jar !== 'object') return '';
  const entries = Object.entries(jar);
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join('; ') : '';
}

/**
 * Updates a cookie jar with response Set-Cookie headers.
 * @param {Object} jar - Cookie jar dictionary to update.
 * @param {string[]} setCookieHeaders - Array of Set-Cookie header strings.
 */
function updateJarCookies(jar, setCookieHeaders) {
  if (!jar || typeof jar !== 'object') return;
  for (const cookieHeader of setCookieHeaders) {
    if (typeof cookieHeader !== 'string') continue;
    const [kv, ...attrs] = cookieHeader.split(';');
    const eqIndex = kv.indexOf('=');
    if (eqIndex < 0) continue;
    const name = kv.slice(0, eqIndex).trim();
    const val = kv.slice(eqIndex + 1).trim();
    if (!name) continue;
    const isExpired = attrs.some(a => /^\s*max-age=0/i.test(a));
    if (isExpired || !val) delete jar[name]; else jar[name] = val;
  }
}

/**
 * Performs an HTTP request against the test server instance.
 * @param {number} port - The local port number the server is listening on.
 * @param {Object} [o={}] - Request configuration options (method, path, body, headers, jar, app, host, noBoard).
 * @returns {Promise<{status: number, headers: Object, setCookie: string[], text: string, json: any}>} Resolves with the response details.
 */
function request(port, o = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: o.host || `127.0.0.1:${port}`, ...(o.noBoard ? {} : { 'X-Board': String(o.app || 7) }), ...(o.headers || {}) };
    let payload;
    if (o.body !== undefined) {
      payload = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const cookieHeader = formatJarCookies(o.jar);
    if (cookieHeader) headers.Cookie = cookieHeader;
    const r = http.request({ host: '127.0.0.1', port, method: o.method || 'GET', path: o.path || '/', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
        const setc = [].concat(res.headers['set-cookie'] || []);
        updateJarCookies(o.jar, setc);
        resolve({ status: res.statusCode, headers: res.headers, setCookie: setc, text, json });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

/* ---------- start/stop throwaway servers ---------- */
/**
 * Spawns a throwaway instance of the task board server for testing.
 * @param {number} port - The port number for the server to listen on.
 * @param {string} dataDir - Temporary directory path for server data storage.
 * @param {Object} [env={}] - Additional environment variables for the server process.
 * @returns {Promise<{proc: import('child_process').ChildProcess, exited: number|null}>} Resolves with the spawned process reference and exit status.
 */
function startServer(port, dataDir, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [SERVER], { env: { ...process.env, BOARD_PORT: String(port), BOARD_DATA_DIR: dataDir, ...env }, stdio: 'ignore' });
    let exited = null; p.on('exit', code => { exited = code; });
    (async () => {
      for (let i = 0; i < 60; i++) {
        if (exited !== null) return resolve({ proc: p, exited });
        try { const r = await request(port, { path: '/api/ping', noBoard: true }); if (r.status === 200) return resolve({ proc: p, exited: null }); } catch (_) { /* not yet */ }
        await sleep(100);
      }
      reject(new Error('server did not start'));
    })();
  });
}
const tmpDir = tag => fs.mkdtempSync(path.join(os.tmpdir(), 'board-' + tag + '-'));
const T = (d, id, title, section, extra = {}) => ({ id, title, note: '', due: '', section, person: '', movedAt: null, feedbackIn: false, trail: [], createdAt: new Date().toISOString(), ...extra });

async function main() {
  /* ======================= server A: normal life ======================= */
  const dirA = tmpDir('A'), portA = 43111;
  const A = await startServer(portA, dirA);
  const owner = makeJar(), mgr = makeJar(), ed = makeJar(), anon = makeJar();
  const ownerPw = pw(), mgrPw = pw(), edPw = pw();
  const get = (jar, p, o = {}) => request(portA, { jar, path: p, ...o });
  const post = (jar, p, body, o = {}) => request(portA, { jar, method: 'POST', path: p, body, ...o });
  const put = (jar, body, o = {}) => request(portA, { jar, method: 'PUT', path: '/api/state', body, ...o });

  // --- before anyone owns the board ---
  let r = await get(anon, '/api/me');
  check('Before setup: /api/me says "setup" and a local visit needs no code', r.json && r.json.status === 'setup' && r.json.needsCode === false, r.text);
  r = await get(anon, '/api/state');
  check('Before setup: no data is handed out and nothing is created', r.status === 401 && !fs.existsSync(path.join(dirA, 'tasks.json')), r.status);
  r = await post(anon, '/api/signup', { name: 'Early Bird', email: 'early@example.com', password: pw() });
  check('Before setup: signing up is refused', r.status === 409, r.status);
  r = await post(anon, '/api/demo', {});
  check('Before setup: the demo is not available either', r.status === 409, r.status);
  r = await post(anon, '/api/setup', { name: 'Owner', email: 'owner@example.com', password: 'short' });
  check('Setup refuses a weak password', r.status === 400, r.status);
  r = await post(owner, '/api/setup', { name: 'Alex Owner', email: 'owner@example.com', password: ownerPw });
  const sc = r.setCookie.join(' ');
  check('Setup creates the owner and signs in', r.status === 200 && owner.board_sid, r.text);
  check('Sign-in cookie is HttpOnly + SameSite=Strict + long-lived', /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /Max-Age=\d{6,}/i.test(sc), sc);
  r = await post(anon, '/api/setup', { name: 'Intruder', email: 'intruder@example.com', password: pw() });
  check('A second setup (takeover attempt) is refused', r.status === 409, r.status);
  r = await get(owner, '/api/me');
  check('/api/me shows the owner as signed in', r.json.status === 'ok' && r.json.user.role === 'owner', r.text);

  // --- what is stored on disk ---
  const authText = fs.readFileSync(path.join(dirA, 'auth.json'), 'utf8');
  check('auth.json never contains a plain password', !authText.includes(ownerPw), '');
  check('auth.json never contains the raw sign-in token (only its hash)', !authText.includes(owner.board_sid), '');
  check('Passwords are stored as salted scrypt hashes', /"pass": "scrypt\$32768\$8\$1\$/.test(authText), authText.slice(0, 200));
  check('The one-time setup code file is gone once the owner exists', !fs.existsSync(path.join(dirA, 'setup-code.txt')), '');

  // --- put some data in as the owner (including a private task) ---
  r = await get(owner, '/api/state');
  const base = r.json;
  const secrets = { id: 'p1', title: 'Salary talk prep', section: 'todo', person: 'HR Person', private: true };
  const stateOwner = {
    version: 2, settings: { trail: true }, sections: base.state.sections, people: ['Zoya (client)', 'HR Person'],
    tasks: [T(0, 'a1', 'Sales dashboard', 'wait', { person: 'Zoya (client)' }), T(0, 'p1', secrets.title, secrets.section, { person: secrets.person, private: true }), T(0, 'a2', 'Revenue report', 'doing')]
  };
  r = await put(owner, { state: stateOwner, baseVersion: base.version });
  check('Owner can save tasks (with a private one)', r.status === 200, r.text);

  // --- an unapproved person gets nothing ---
  r = await post(mgr, '/api/signup', { name: 'Meera Manager', email: 'meera@example.com', password: mgrPw });
  check('A manager can request access (and is signed in as "pending")', r.status === 200 && mgr.board_sid, r.text);
  r = await get(mgr, '/api/me');
  check('Pending manager: /api/me says "pending" and names the owner', r.json.status === 'pending' && r.json.ownerName === 'Alex Owner', r.text);
  r = await get(mgr, '/api/state');
  check('Pending manager: tasks are refused (403) and nothing leaks', r.status === 403 && !/Sales|Salary|tasks/.test(r.text), r.text);
  r = await put(mgr, { state: stateOwner, baseVersion: 'x' });
  check('Pending manager cannot write', r.status === 403, r.status);
  r = await get(mgr, '/api/admin/users');
  check('Pending manager cannot open the admin panel', r.status === 403, r.status);
  r = await get(anon, '/api/admin/users');
  check('A stranger cannot open the admin panel (401)', r.status === 401, r.status);
  r = await post(mgr, '/api/admin/users/u_000000000000/approve', { role: 'editor' });
  check('Pending manager cannot approve themselves or anyone', r.status === 403, r.status);

  // --- the owner approves ---
  r = await get(owner, '/api/admin/users');
  const mgrRec = r.json.users.find(u => u.email === 'meera@example.com');
  check('Owner sees the pending request', mgrRec && mgrRec.status === 'pending' && !('pass' in mgrRec), JSON.stringify(r.json));
  check('The owner-only user list never exposes password hashes', !/scrypt/.test(r.text), '');
  r = await get(owner, '/api/me');
  check('Owner gets a pending count for the badge', r.json.pending === 1, r.text);
  r = await post(owner, `/api/admin/users/${mgrRec.id}/approve`, { role: 'viewer' });
  check('Owner approves as Viewer', r.status === 200, r.text);
  r = await get(mgr, '/api/me');
  check('The manager is in immediately (no new sign-in needed)', r.json.status === 'ok' && r.json.user.role === 'viewer', r.text);

  // --- viewer rights ---
  r = await get(mgr, '/api/state');
  const viewerState = r.json;
  check('Viewer can read the board', r.status === 200 && viewerState.state.tasks.some(t => t.title === 'Sales dashboard'), r.text);
  check('Viewer never receives private tasks', !viewerState.state.tasks.some(t => t.id === 'p1') && !/Salary/.test(r.text), r.text);
  check('Viewer never receives names that only appear on private tasks', !viewerState.state.people.includes('HR Person') && !/HR Person/.test(r.text), r.text);
  r = await put(mgr, { state: viewerState.state, baseVersion: viewerState.version });
  check('Viewer cannot change anything (403)', r.status === 403, r.status);
  r = await get(mgr, '/api/admin/users');
  check('Viewer cannot open the admin panel', r.status === 403, r.status);
  r = await post(mgr, `/api/admin/users/${mgrRec.id}/role`, { role: 'editor' });
  check('Viewer cannot promote themselves', r.status === 403, r.status);

  // --- promote to editor: edits merge safely ---
  r = await post(owner, `/api/admin/users/${mgrRec.id}/role`, { role: 'editor' });
  check('Owner promotes to Editor', r.status === 200, r.text);
  r = await get(mgr, '/api/state'); let es = r.json;
  const edited = JSON.parse(JSON.stringify(es.state));
  edited.tasks.find(t => t.id === 'a2').title = 'Revenue report (reviewed by Meera)';
  edited.tasks.push(T(0, 'e1', 'Added by the editor', 'todo', { private: true }));              // tries to create a private task
  edited.sections.push({ id: 'c-hackme1', name: 'Hacked section', color: 1, collapsed: false });  // tries to change sections
  edited.tasks.push(T(0, 'p1', 'Overwritten secret', 'done'));                                   // tries to overwrite a private task by id
  edited.settings = { trail: false };
  r = await put(mgr, { state: edited, baseVersion: es.version });
  check('Editor can save edits', r.status === 200, r.text);
  r = await get(owner, '/api/state'); const after = r.json.state;
  check('Editor edit is saved', after.tasks.some(t => t.title === 'Revenue report (reviewed by Meera)'), '');
  const priv = after.tasks.find(t => t.id === 'p1');
  check('Private task survives an editor save untouched', priv && priv.title === secrets.title && priv.private === true && priv.person === 'HR Person', JSON.stringify(priv));
  const e1 = after.tasks.find(t => t.id === 'e1');
  check('Editor cannot make a task private', e1 && !e1.private, JSON.stringify(e1));
  check('Editor cannot add sections or change settings', !after.sections.some(s => s.id === 'c-hackme1') && after.settings.trail === true, JSON.stringify(after.sections.map(s => s.id)));
  check('Private task keeps its place in the order', after.tasks.findIndex(t => t.id === 'p1') === 1, after.tasks.map(t => t.id).join(','));
  r = await get(owner, '/api/admin/audit');
  check('The activity log records the editor\'s change', r.json.entries.some(e => e.action === 'edit' && /Revenue report/.test(e.detail)), r.text);

  // --- editor deletes a task; stale saves are refused ---
  r = await get(mgr, '/api/state'); es = r.json;
  const pruned = JSON.parse(JSON.stringify(es.state)); pruned.tasks = pruned.tasks.filter(t => t.id !== 'e1');
  r = await put(mgr, { state: pruned, baseVersion: es.version });
  check('Editor can delete a task they can see', r.status === 200, r.text);
  r = await put(mgr, { state: pruned, baseVersion: 'old-version' });
  check('A save made on stale data is refused (409) and returns the editor\'s own view', r.status === 409 && !/Salary/.test(r.text), r.text);
  r = await get(owner, '/api/state');
  check('Owner still has the private task after the editor deleted another', r.json.state.tasks.some(t => t.id === 'p1'), '');

  // --- block, unblock, remove ---
  r = await post(owner, `/api/admin/users/${mgrRec.id}/block`, {});
  check('Owner blocks the manager', r.status === 200, r.text);
  r = await get(mgr, '/api/state');
  check('A blocked manager is cut off at once (no data)', r.status !== 200 && !/Sales/.test(r.text), r.status + ' ' + r.text);
  r = await post(mgr, '/api/login', { email: 'meera@example.com', password: mgrPw });
  r = await get(mgr, '/api/state');
  check('Signing in again while blocked still gives no data', r.status === 403 && !/Sales/.test(r.text), r.status + ' ' + r.text);
  r = await post(owner, `/api/admin/users/${mgrRec.id}/unblock`, {});
  r = await get(mgr, '/api/state');
  check('After unblocking the manager is back in with the same role', r.status === 200, r.status);
  r = await post(owner, '/api/admin/users/u_ffffffffffff/block', {});
  check('Unknown person id is a clean 404', r.status === 404, r.status);

  // second person: viewer, then removed
  r = await post(ed, '/api/signup', { name: 'Omar Editor', email: 'omar@example.com', password: edPw });
  r = await get(owner, '/api/admin/users'); const edRec = r.json.users.find(u => u.email === 'omar@example.com');
  await post(owner, `/api/admin/users/${edRec.id}/approve`, { role: 'viewer' });
  r = await post(owner, `/api/admin/users/${edRec.id}/remove`, {});
  check('Owner can remove a person', r.status === 200, r.text);
  r = await get(ed, '/api/state');
  check('A removed person\'s old session no longer works', r.status === 401, r.status);
  r = await post(makeJar(), '/api/login', { email: 'omar@example.com', password: edPw });
  check('A removed person cannot sign in', r.status === 401, r.status);
  r = await post(owner, `/api/admin/users/${(await get(owner, '/api/me')).json.user.id}/block`, {});
  check('The owner account cannot be blocked or removed through the panel', r.status === 400 || r.status === 404, r.status);

  // --- password change ---
  const mgrJar2 = makeJar();
  r = await post(mgrJar2, '/api/login', { email: 'meera@example.com', password: mgrPw });
  check('Sign-in works with the right password', r.status === 200, r.text);
  r = await post(mgr, '/api/password', { current: 'wrong-wrong-wrong', next: pw() });
  check('Changing password needs the current password', r.status === 403, r.status);
  const mgrNew = pw();
  r = await post(mgr, '/api/password', { current: mgrPw, next: mgrNew });
  check('Password can be changed', r.status === 200, r.text);
  r = await get(mgrJar2, '/api/state');
  check('Other devices are signed out after a password change', r.status === 401, r.status);
  r = await get(mgr, '/api/state');
  check('The device that changed it stays signed in', r.status === 200, r.status);
  r = await post(makeJar(), '/api/login', { email: 'meera@example.com', password: mgrPw });
  check('The old password stops working', r.status === 401, r.status);

  // --- sign out ---
  const oldCookie = mgr.board_sid;
  r = await post(mgr, '/api/logout', {});
  check('Sign-out clears the cookie', r.status === 200 && !mgr.board_sid, JSON.stringify(mgr));
  r = await get({ board_sid: oldCookie }, '/api/state');
  check('A copied old cookie is dead after sign-out', r.status === 401, r.status);
  r = await get({ board_sid: 'AAAA' + rnd() }, '/api/state');
  check('A made-up cookie gets nothing', r.status === 401, r.status);

  // --- sign-in attacks ---
  r = await post(makeJar(), '/api/login', { email: 'meera@example.com', password: 'nope-nope-nope-1' });
  const wrongPw = r;
  r = await post(makeJar(), '/api/login', { email: 'ghost-user@example.com', password: 'nope-nope-nope-1' });
  check('Unknown email and wrong password look identical (no account guessing)', wrongPw.status === 401 && r.status === 401 && wrongPw.json.error === r.json.error, wrongPw.text + ' / ' + r.text);
  let locked = 0, last;
  for (let i = 0; i < 8; i++) { last = await post(makeJar(), '/api/login', { email: 'meera@example.com', password: 'bad-guess-' + i + '!!' }); if (last.status === 429) { locked = i + 1; break; } }
  check('Repeated wrong guesses lock that email on that device (429)', locked > 0 && locked <= 7, 'locked after ' + locked);
  r = await post(makeJar(), '/api/login', { email: 'meera@example.com', password: mgrNew });
  check('Even the right password is refused while locked', r.status === 429, r.status);
  r = await post(makeJar(), '/api/login', { email: 'owner@example.com', password: ownerPw });
  check('The owner is not locked out by someone guessing a different account', r.status === 200, r.status);

  // --- request hygiene ---
  r = await get(anon, '/api/me', { host: 'evil.example.com' });
  check('A wrong Host header is refused (DNS-rebinding guard)', r.status === 403, r.status);
  r = await get(anon, '/api/me', { headers: { Origin: 'http://evil.example.com' } });
  check('A cross-site Origin is refused', r.status === 403, r.status);
  r = await post(owner, '/api/logout', {}, { headers: { Origin: 'http://evil.example.com' } });
  check('A cross-site sign-out/POST is refused', r.status === 403, r.status);
  r = await get(anon, '/api/me', { noBoard: true });
  check('API calls without the page header are refused', r.status === 403, r.status);
  r = await post(anon, '/api/login', 'email=a&password=b', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  check('Form-style (cross-site-able) POSTs are refused (415)', r.status === 415, r.status);
  r = await post(anon, '/api/login', 'x'.repeat(20000), { headers: { 'Content-Type': 'application/json' } });
  check('Oversized request bodies are refused', r.status === 413 || r.status === 400, r.status);
  r = await post(anon, '/api/login', '{not json', { headers: { 'Content-Type': 'application/json' } });
  check('Broken JSON is a clean 400, not a crash', r.status === 400, r.status);
  r = await get(anon, '/api/ping', { noBoard: true });
  check('The server is still alive after all that', r.status === 200, r.status);

  // --- old pages (from before this version) never get data ---
  r = await get(owner, '/api/state', { app: 2 });
  check('A very old page (v2) only gets a notice, even with a valid sign-in', r.status === 200 && r.json.version === 'upgrade' && !/Sales/.test(r.text), r.text.slice(0, 200));
  r = await get(owner, '/api/state', { app: 6 });
  check('A page one version behind gets an empty answer that tells it to refresh', r.json.app === 7 && r.json.state.tasks.length === 0, r.text.slice(0, 200));
  r = await put(owner, { state: stateOwner, baseVersion: 'x' }, { app: 6 });
  check('A page one version behind can no longer save', r.status === 409 && r.json.state.tasks.length === 0, r.status);

  // --- "just visiting": the demo board ---
  const vis = makeJar();
  const usersBefore = JSON.parse(fs.readFileSync(path.join(dirA, 'auth.json'), 'utf8')).users.length;
  r = await post(vis, '/api/demo', {});
  check('A visitor can open the demo with no account', r.status === 200 && vis.board_sid, r.text);
  r = await get(vis, '/api/me');
  check('A visitor is a read-only "viewer" with a sample name and email', r.json.status === 'ok' && r.json.user.role === 'viewer' && r.json.user.demo === true && r.json.user.email === 'visitor@sample.example', r.text);
  r = await get(vis, '/api/state');
  const demo = r.json;
  check('The visitor gets the made-up demo board', r.status === 200 && demo.state.tasks.length >= 6 && demo.state.tasks.every(t => t.id.startsWith('demo-')), r.text.slice(0, 200));
  const realWords = /Sales dashboard|Revenue report|Salary talk|Zoya|HR Person|Review the budget|Reviewed by Meera/i;
  check('No real task, name or private task ever reaches a visitor', !realWords.test(r.text), r.text.slice(0, 300));
  check('The demo board includes faded copies to show the trail', demo.state.tasks.some(t => t.trail.length > 0), '');
  r = await put(vis, { state: demo.state, baseVersion: demo.version });
  check('A visitor cannot change anything (403)', r.status === 403, r.status);
  r = await get(vis, '/api/admin/users');
  check('A visitor cannot open the admin panel', r.status === 403, r.status);
  r = await post(vis, '/api/password', { current: 'x', next: pw() });
  check('A visitor cannot change a password', r.status === 403, r.status);
  const afterUsers = JSON.parse(fs.readFileSync(path.join(dirA, 'auth.json'), 'utf8'));
  check('Visitors never become accounts and never fill the account file', afterUsers.users.length === usersBefore && !Object.values(afterUsers.sessions).some(s => !s.uid), usersBefore + ' / ' + afterUsers.users.length);
  r = await get(owner, '/api/admin/users');
  check('Visitors do not appear in the owner\'s people list', !r.json.users.some(u => /visitor|sample/i.test(u.email + u.name)), r.text);
  r = await get(owner, '/api/admin/audit');
  check('The owner can see that someone opened the demo', r.json.entries.some(e => e.action === 'demo_visit'), r.text.slice(0, 200));
  r = await post(vis, '/api/logout', {});
  r = await get({ board_sid: 'x' }, '/api/me');
  const visOld = makeJar(); visOld.board_sid = 'copied-demo-cookie';
  r = await get(visOld, '/api/state');
  check('A made-up demo cookie gets nothing', r.status === 401, r.status);
  r = await get(vis, '/api/state');
  check('After leaving the demo the visitor has no access any more', r.status === 401, r.status);
  let demoLimited = 0;
  for (let i = 0; i < 25; i++) { r = await post(makeJar(), '/api/demo', {}); if (r.status === 429) { demoLimited = i + 1; break; } }
  check('Opening the demo over and over from one device is limited (429)', demoLimited > 0, 'no limit hit');

  // --- static files ---
  r = await get(anon, '/', { noBoard: true });
  check('The page is served with a strict Content-Security-Policy', r.status === 200 && /script-src 'self'/.test(r.headers['content-security-policy'] || '') && /frame-ancestors 'none'/.test(r.headers['content-security-policy'] || ''), r.headers['content-security-policy']);
  check('Security headers are present', r.headers['x-frame-options'] === 'DENY' && r.headers['x-content-type-options'] === 'nosniff' && r.headers['referrer-policy'] === 'no-referrer', JSON.stringify(r.headers));
  for (const p of ['/tasks.json', '/auth.json', '/store.js', '/auth.js', '/server.js', '/audit.jsonl', '/setup-code.txt', '/board.log', '/../server.js', '/..%2fserver.js', '/backups/', '/%2e%2e/auth.json']) {
    r = await get(anon, p, { noBoard: true });
    check(`Private file is not downloadable: ${p}`, r.status === 404 || r.status === 403, r.status);
  }

  // --- sign-up flood ---
  let flood = 0;
  for (let i = 0; i < 9; i++) { r = await post(makeJar(), '/api/signup', { name: 'Flood ' + i, email: `flood${i}@example.com`, password: pw() }); if (r.status === 429) { flood = i + 1; break; } }
  check('Sign-up spam from one device is slowed down (429)', flood > 0, 'no limit hit');

  A.proc.kill();

  /* ======================= server B: first-run takeover attempts ======================= */
  const dirB = tmpDir('B'), portB = 43112;
  const B = await startServer(portB, dirB);
  const rb = (o) => request(portB, o);
  let rr = await rb({ path: '/api/me', headers: { 'X-Forwarded-For': '203.0.113.9' } });
  check('Behind a proxy (forwarded headers) the first-run setup needs a code', rr.json.status === 'setup' && rr.json.needsCode === true, rr.text);
  const codeFile = path.join(dirB, 'setup-code.txt');
  check('A one-time setup code was written next to the data', fs.existsSync(codeFile), '');
  rr = await rb({ method: 'POST', path: '/api/setup', headers: { 'X-Forwarded-For': '203.0.113.9' }, body: { name: 'Stranger', email: 'stranger@example.com', password: pw() } });
  check('Setup through a proxy without the code is refused', rr.status === 403, rr.status);
  rr = await rb({ method: 'POST', path: '/api/setup', host: 'localhost:' + portB, headers: { 'X-Forwarded-Host': 'board.example.com' }, body: { name: 'Stranger', email: 'stranger@example.com', password: pw(), code: 'wrong-code' } });
  check('Setup with a wrong code is refused', rr.status === 403, rr.status);
  const code = fs.readFileSync(codeFile, 'utf8').trim();
  rr = await rb({ method: 'POST', path: '/api/setup', headers: { 'X-Forwarded-For': '203.0.113.9' }, body: { name: 'Real Owner', email: 'real@example.com', password: pw(), code } });
  check('Setup with the right code works', rr.status === 200, rr.text);
  check('The setup code file is deleted after use', !fs.existsSync(codeFile), '');
  B.proc.kill();

  /* ======================= server C: damaged account file ======================= */
  const dirC = tmpDir('C'), portC = 43113;
  fs.writeFileSync(path.join(dirC, 'auth.json'), '{ this is not valid json');
  const C = await startServer(portC, dirC);
  check('A damaged auth.json stops the server instead of re-opening setup (fails closed)', C.exited !== null && C.exited !== 0, 'exit=' + C.exited);
  try { C.proc.kill(); } catch (_) { /* gone */ }

  /* ======================= server D: Secure cookie behind HTTPS proxy ======================= */
  const dirD = tmpDir('D'), portD = 43114;
  const D = await startServer(portD, dirD, { BOARD_TRUST_PROXY: '1', BOARD_HOSTS: 'board.example.com' });
  rr = await request(portD, { method: 'POST', path: '/api/setup', host: 'board.example.com', headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.7' }, body: { name: 'Hosted Owner', email: 'hosted@example.com', password: pw(), code: fs.readFileSync(path.join(dirD, 'setup-code.txt'), 'utf8').trim() } });
  check('Behind an HTTPS proxy the sign-in cookie is marked Secure', rr.status === 200 && /;\s*Secure/i.test(rr.setCookie.join(' ')), rr.status + ' ' + rr.setCookie.join(' '));
  D.proc.kill();

  /* ======================= server E: forgotten owner password (local reset tool) ======================= */
  const dirE = tmpDir('E'), portE = 43115;
  const E = await startServer(portE, dirE);
  const oj = makeJar(), oldPw = pw(), newPw = pw();
  await request(portE, { method: 'POST', path: '/api/setup', jar: oj, body: { name: 'Forgetful Owner', email: 'forgetful@example.com', password: oldPw } });
  const runTool = (lines) => new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'reset_owner_password.js')], { env: { ...process.env, BOARD_DATA_DIR: dirE }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('exit', code => resolve({ code, out }));
    p.stdin.write(lines.join('\n') + '\n'); p.stdin.end();
  });
  let tr = await runTool([pw(), pw()]);
  check('Reset tool refuses two different passwords and changes nothing', tr.code !== 0, tr.out);
  tr = await runTool(['short', 'short']);
  check('Reset tool refuses a weak password', tr.code !== 0, tr.out);
  r = await request(portE, { method: 'POST', path: '/api/login', jar: makeJar(), body: { email: 'forgetful@example.com', password: oldPw } });
  check('After the refused resets the old password still works', r.status === 200, r.status);
  tr = await runTool([newPw, newPw]);
  check('Reset tool sets a new owner password while the server keeps running', tr.code === 0 && /Done/.test(tr.out), tr.out);
  r = await request(portE, { path: '/api/state', jar: oj });
  check('The reset signs the owner out everywhere', r.status === 401, r.status);
  r = await request(portE, { method: 'POST', path: '/api/login', jar: makeJar(), body: { email: 'forgetful@example.com', password: oldPw } });
  check('The old password stops working after the reset', r.status === 401, r.status);
  r = await request(portE, { method: 'POST', path: '/api/login', jar: makeJar(), body: { email: 'forgetful@example.com', password: newPw } });
  check('The new password works', r.status === 200, r.status);
  const authE = fs.readFileSync(path.join(dirE, 'auth.json'), 'utf8');
  check('The new password is not stored in plain text either', !authE.includes(newPw), '');
  E.proc.kill();

  /* ---------- report ---------- */
  const failed = results.filter(x => !x.ok);
  for (const x of results) console.log((x.ok ? 'PASS  ' : 'FAIL  ') + x.name + (x.ok ? '' : '\n        -> ' + x.detail));
  console.log(`\n${results.length - failed.length}/${results.length} passed` + (failed.length ? `, ${failed.length} FAILED` : ''));
  for (const d of [dirA, dirB, dirC, dirD, dirE]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error('TEST RUNNER ERROR', e); process.exit(2); });
