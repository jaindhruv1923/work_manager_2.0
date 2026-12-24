(() => {
'use strict';

/* The four built-in sections are permanent. Sections you create come after them. */
const META = {
  todo:  { name: 'To start',          sub: 'Not started yet',      acc: '--c-todo',  deg: 0   },
  doing: { name: 'Working on',        sub: 'In progress',          acc: '--c-doing', deg: 120 },
  wait:  { name: 'Done from my side', sub: 'Waiting for feedback', acc: '--c-wait',  deg: 240 },
  done:  { name: 'Done',              sub: 'Feedback implemented', acc: '--c-done',  deg: 360 }
};
const ORDER = ['todo', 'doing', 'wait', 'done'];
const PALETTE = ['--c-p0', '--c-p1', '--c-p2', '--c-p3', '--c-p4', '--c-p5'];
const DAY = 864e5;
const MAX_CUSTOM = 30;
const APP = 7;            // page version: if the server is newer, this page reloads itself
const TRAIL_DAYS_DONE = 7; // faded copies of finished tasks disappear after this many days

const $ = s => document.querySelector(s);
const board = $('#board');
let state = { sections: [], tasks: [], people: [], settings: { trail: true } };
const trailHidden = new Set();   // sections whose "Earlier here" list you folded (not saved)
let locateId = null;
let version = null;
let dragId = null, flashId = null, popId = null, focusAdd = null;
let dirty = false, saving = false, saveTimer = null, lastDay = '';
let whoId = null, editId = null, secEditId = null, deleted = null, toastTimer = null;

/* ---------- who is using the board ---------- */
let me = null, ownerName = '';                    // me = { id, name, email, role: owner | editor | viewer }
let started = false, pendingTimer = null, syncTimer = null;
const isOwner = () => !!me && me.role === 'owner';
const canEdit = () => !!me && (me.role === 'owner' || me.role === 'editor');
// Folding sections and the trail switch are saved with the board for the owner.
// For everyone else they are only their own preference on this device, so they can never change what the owner sees.
let prefs = { collapsed: {}, trail: null };
const prefKey = () => 'boardPrefs:' + (me ? me.id : '');
function loadPrefs() { try { prefs = Object.assign({ collapsed: {}, trail: null }, JSON.parse(localStorage.getItem(prefKey()) || '{}')); } catch (_) { prefs = { collapsed: {}, trail: null }; } }
function savePrefs() { try { localStorage.setItem(prefKey(), JSON.stringify(prefs)); } catch (_) { /* private browsing */ } }
const isCollapsed = s => (isOwner() ? !!s.collapsed : (s.id in prefs.collapsed ? !!prefs.collapsed[s.id] : !!s.collapsed));
const trailOn = () => (isOwner() ? state.settings.trail !== false : (prefs.trail === null ? state.settings.trail !== false : !!prefs.trail));
function setCollapsed(s, v) {
  if (isOwner()) { s.collapsed = v; commit(); } else { prefs.collapsed[s.id] = v; savePrefs(); render(); }
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rand = n => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 't' + Date.now().toString(36) + rand(6));
const byId = id => state.tasks.find(t => t.id === id);
const secById = id => state.sections.find(s => s.id === id);
const isBuiltin = id => !!META[id];
const accOf = s => (META[s.id] ? META[s.id].acc : PALETTE[s.color % PALETTE.length]);
const titleOf = s => (META[s.id] ? META[s.id].name : s.name);
const subOf = s => (META[s.id] ? META[s.id].sub : 'Your section');

/* ---------- dates ---------- */
const startOfDay = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const dayKey = () => startOfDay(new Date()).toDateString();
function daysSince(iso) { return iso ? Math.max(0, Math.round((startOfDay(new Date()) - startOfDay(iso)) / DAY)) : null; }
function dueInfo(due) {
  if (!due) return null;
  const d = new Date(due + 'T00:00:00');
  const diff = Math.round((d - startOfDay(new Date())) / DAY);
  if (diff < -1) return { text: `Overdue ${-diff} days`, tone: 'bad' };
  if (diff === -1) return { text: 'Due yesterday', tone: 'bad' };
  if (diff === 0) return { text: 'Due today', tone: 'warn' };
  if (diff === 1) return { text: 'Due tomorrow', tone: '' };
  if (diff < 7) return { text: 'Due ' + d.toLocaleDateString('en-IN', { weekday: 'long' }), tone: '' };
  return { text: 'Due ' + d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }), tone: '' };
}
const agoText = k => (k === 0 ? 'since today' : k === 1 ? '1 day' : `${k} days`);

/* ---------- icons ---------- */
const svg = p => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const I = {
  go: svg('<path d="M3 8h9M8.5 4l4 4-4 4"/>'), ok: svg('<path d="M3.5 8.5l3 3 6-7"/>'), back: svg('<path d="M13 8H4M7.5 4l-4 4 4 4"/>'),
  edit: svg('<path d="M3 13l.8-3.2L10.6 3l2.4 2.4-6.8 6.8z"/>'), del: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  down: svg('<path d="M4 6l4 4 4-4"/>'), right: svg('<path d="M6 4l4 4-4 4"/>'),
  more: svg('<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>'),
  chat: svg('<path d="M3 4h10v6H8l-3 2.5V10H3z"/>')
};

/* ---------- movement rules ---------- */
/* Round button: built-in sections go forward one step; Done reopens; your own sections mark done. */
const nextOf = t => (t.section === 'done' ? 'doing' : t.section === 'doing' && t.feedbackIn ? 'done' : isBuiltin(t.section) ? ORDER[ORDER.indexOf(t.section) + 1] : 'done');
const prevOf = t => (t.section === 'doing' && t.feedbackIn ? 'wait' : ORDER.indexOf(t.section) > 0 ? ORDER[ORDER.indexOf(t.section) - 1] : null);
const ringTip = t => (t.section === 'done' ? 'Reopen: back to “Working on”' : nextOf(t) === 'done' ? 'Mark done' : `Move to “${titleOf(secById(nextOf(t)))}”`);
const firstIdOf = sec => { const f = state.tasks.find(t => t.section === sec); return f ? f.id : null; };

function moveTask(id, secId, beforeId) {
  const t = byId(id); if (!t || !secById(secId)) return null;
  const from = t.section;
  state.tasks = state.tasks.filter(x => x.id !== id);
  let idx = beforeId ? state.tasks.findIndex(x => x.id === beforeId) : -1;
  if (idx < 0) {
    let last = -1; state.tasks.forEach((x, i) => { if (x.section === secId) last = i; });
    idx = last < 0 ? state.tasks.length : last + 1;
  }
  state.tasks.splice(idx, 0, t);
  if (from !== secId) {
    t.section = secId; t.movedAt = new Date().toISOString();
    // remember where it was, so a faded copy can stay behind in that section
    if (!Array.isArray(t.trail)) t.trail = [];
    t.trail.push({ sec: from, to: secId, at: t.movedAt });
    if (t.trail.length > 40) t.trail.splice(0, t.trail.length - 40);
    if (from === 'wait' && (secId === 'todo' || secId === 'doing')) t.feedbackIn = true;
    if (secId === 'wait' || secId === 'done') t.feedbackIn = false;
  }
  flashId = id;
  return from;
}
function afterEnterWait(id) {
  const t = byId(id); if (!t) return;
  if (!t.person) askWho(id);
  else toast(`Waiting on ${t.person}`, 'Change', () => askWho(id));
}
function advance(id) {
  const t = byId(id); if (!t) return;
  const to = nextOf(t);
  moveTask(id, to, firstIdOf(to)); commit();
  if (to === 'wait') afterEnterWait(id);
}
function goBack(id) {
  const t = byId(id); const to = t && prevOf(t); if (!to) return;
  moveTask(id, to, firstIdOf(to)); commit();
  if (to === 'wait') afterEnterWait(id);
}
function feedbackCame(id) {
  const t = byId(id); if (!t) return;
  moveTask(id, 'doing', firstIdOf('doing')); commit();
  toast(`Feedback came in${t.person ? ' from ' + t.person : ''}: now in “Working on”`);
}
function addTask(title, secId, person) {
  const t = { id: uid(), title, note: '', due: '', section: secId, person: person || '', movedAt: new Date().toISOString(), feedbackIn: false, trail: [], createdAt: new Date().toISOString() };
  state.tasks.push(t); flashId = t.id;
  if (person) addPerson(person);
  commit();
  if (secId === 'wait' && !person) askWho(t.id);
}
function addPerson(name) {
  name = name.trim(); if (!name) return;
  if (!state.people.some(p => p.toLowerCase() === name.toLowerCase())) state.people.push(name);
}
function allPeople() {
  const set = [...state.people];
  state.tasks.forEach(t => { if (t.person && !set.some(p => p.toLowerCase() === t.person.toLowerCase())) set.push(t.person); });
  return set;
}

/* ---------- people ---------- */
function looksLikeName(s) { return s.length <= 24 && s.trim().split(/\s+/).length <= 3; }
function initials(name) {
  const w = name.split(/\s+/).filter(x => x && !/^(sir|mam|ma'am|madam|bhai)$/i.test(x));
  return ((w.slice(0, 2).map(x => x[0]).join('') || name[0] || '?')).toUpperCase();
}
function hueOf(name) { let h = 0; for (const c of name.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 8; }

/* ---------- rendering ---------- */
function rowHTML(t) {
  const sec = secById(t.section);
  const next = secById(nextOf(t));
  const k = daysSince(t.movedAt);
  const meta = [];
  if (t.private && isOwner()) meta.push('<span class="chip lock" title="Only you can see this task">Private</span>');
  const due = t.section !== 'done' && dueInfo(t.due);
  if (due) meta.push(`<span class="chip ${due.tone ? 'tone-' + due.tone : ''}">${esc(due.text)}</span>`);
  if (t.section === 'doing') {
    if (t.feedbackIn) meta.push('<span class="chip tone-blue">Implement feedback</span>');
    else if (k !== null) meta.push(`<span class="chip">${k === 0 ? 'Started today' : `Started ${k}d ago`}</span>`);
  }
  if (t.section === 'wait') meta.push('<button class="linkbtn" data-act="feedback">Feedback came in</button>');

  let person;
  if (t.person) {
    const av = looksLikeName(t.person)
      ? `<span class="av" style="--av:var(--av${hueOf(t.person)})">${esc(initials(t.person))}</span>`
      : `<span class="av plain">${I.chat}</span>`;
    const sub = t.section === 'wait' && k !== null ? `<div class="psub">waiting ${agoText(k)}</div>`
      : t.section === 'done' ? '<div class="psub ok">✓ feedback done</div>'
      : t.section === 'doing' && t.feedbackIn ? '<div class="psub blue">feedback is in</div>' : '';
    person = `<div class="pwrap"><button class="pbtn" data-act="who" title="${esc(t.person)}">${av}<span class="pname">${esc(t.person)}</span></button>${sub}</div>`;
  } else if (t.section === 'wait') {
    person = '<button class="pbtn add need" data-act="who">+ Who?</button>';
  } else {
    person = '<button class="pbtn add soft" data-act="who">+ person</button>';
  }

  const deg = META[t.section] ? META[t.section].deg : 0;
  return `
  <div class="row s-${esc(t.section)}${flashId === t.id ? ' flash' : ''}" role="row" draggable="${canEdit() ? 'true' : 'false'}" data-id="${esc(t.id)}" tabindex="0">
    <div class="cell task" role="cell">
      <button class="ring" data-act="advance" style="--deg:${deg}deg; --nacc:var(${accOf(next)})" title="${esc(ringTip(t))}" aria-label="${esc(ringTip(t) + ': ' + t.title)}">${I.go}${I.ok}${I.back}</button>
      <div class="tmain">
        <div class="ttitle">${esc(t.title)}</div>
        ${t.note ? `<div class="tnote" title="${esc(t.note)}">${esc(t.note)}</div>` : ''}
        ${meta.length ? `<div class="tmeta">${meta.join('')}</div>` : ''}
      </div>
    </div>
    <div class="cell person" role="cell">${person}</div>
    <button class="tool rowmenu" data-act="menu" title="Edit, move back or delete" aria-label="More actions for ${esc(t.title)}" aria-haspopup="menu" aria-expanded="false">${I.more}</button>
  </div>`;
}

/* ---- faded copies ("trail") ---- */
const shortDate = iso => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
function ghostsFor(secId) {
  if (!trailOn()) return [];
  const out = [];
  for (const t of state.tasks) {
    if (t.section === secId) continue;                                            // it is here for real
    if (t.section === 'done' && (daysSince(t.movedAt) || 0) > TRAIL_DAYS_DONE) continue;   // finished a while ago
    const e = [...(t.trail || [])].reverse().find(x => x.sec === secId && !x.hide && secById(x.to));  // the last time it left this section (unless you removed it)
    if (e) out.push({ t, e });
  }
  return out.sort((a, b) => b.e.at.localeCompare(a.e.at)).slice(0, 15);
}
function ghostHTML({ t, e }) {
  const to = titleOf(secById(e.to)), cur = titleOf(secById(t.section));
  const now = t.section !== e.to ? `<span class="chip">now in ${esc(cur)}</span>` : '';
  return `
  <div class="row ghost" role="row" data-ghost="${esc(t.id)}" tabindex="0" title="${esc(t.title)}: left here on ${shortDate(e.at)}, now in ${esc(cur)}. Click to find it.">
    <div class="cell task" role="cell"><span class="gring"></span>
      <div class="tmain"><div class="ttitle">${esc(t.title)}</div>${now ? `<div class="tmeta">${now}</div>` : ''}</div></div>
    <div class="cell person" role="cell"><div class="pwrap"><div class="gto">→ ${esc(to)}</div><div class="psub">${shortDate(e.at)}</div></div></div>
    <button class="tool ghostx" data-act="ghost-del" title="Remove this faded copy" aria-label="Remove the faded copy of ${esc(t.title)}">${I.del}</button>
  </div>`;
}
/* remove faded copies (the task itself is untouched; its History keeps the record) */
function dismissGhost(taskId, secId) {
  const t = byId(taskId); if (!t) return;
  const before = JSON.stringify(t.trail || []);
  (t.trail || []).forEach(e => { if (e.sec === secId) e.hide = true; });
  commit();
  toast(`Removed the faded copy of “${t.title}”`, 'Undo', () => { const x = byId(taskId); if (x) { x.trail = JSON.parse(before); commit(); } });
}
function clearGhosts(secId) {
  const saved = {};
  state.tasks.forEach(t => {
    if (t.section === secId) return;
    if ((t.trail || []).some(e => e.sec === secId && !e.hide)) { saved[t.id] = JSON.stringify(t.trail); t.trail.forEach(e => { if (e.sec === secId) e.hide = true; }); }
  });
  const n = Object.keys(saved).length; if (!n) return;
  commit();
  toast(`Cleared ${n} faded cop${n > 1 ? 'ies' : 'y'} from “${titleOf(secById(secId))}”`, 'Undo', () => {
    Object.entries(saved).forEach(([id, json]) => { const x = byId(id); if (x) x.trail = JSON.parse(json); });
    commit();
  });
}
function locate(id) {            // click a faded copy: jump to the task where it is now
  const t = byId(id); if (!t) return;
  const s = secById(t.section);
  flashId = id; locateId = id;
  if (s && isCollapsed(s)) setCollapsed(s, false); else render();
}

/* ---- day by day: each section lists its tasks under a line and a day heading, newest day first ---- */
// The day a task counts for: when it arrived in this section (moved or added), so "Done" reads like a daily log.
const dayStamp = t => { const k = startOfDay(t.movedAt || t.createdAt).getTime(); return Number.isFinite(k) ? k : 0; };
function dayHead(ms) {
  if (!ms) return '<div class="dayrow" role="presentation"><span class="dl">Earlier</span></div>';
  const d = new Date(ms), diff = Math.round((startOfDay(new Date()) - d) / DAY);
  const opts = { weekday: 'short', day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  const date = d.toLocaleDateString('en-IN', opts);
  return diff === 0 || diff === 1
    ? `<div class="dayrow" role="presentation"><span class="dl">${diff === 0 ? 'Today' : 'Yesterday'}</span><span class="dd">${esc(date)}</span></div>`
    : `<div class="dayrow" role="presentation"><span class="dl">${esc(date)}</span></div>`;
}
function rowsByDay(tasks) {
  const groups = new Map();                          // day -> its tasks, in the order you arranged them
  for (const t of tasks) { const k = dayStamp(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  return [...groups.keys()].sort((a, b) => b - a).map(k => dayHead(k) + groups.get(k).map(rowHTML).join('')).join('');
}

function laneHTML(sec) {
  const tasks = state.tasks.filter(t => t.section === sec.id);
  const ghosts = ghostsFor(sec.id);
  const folded = trailHidden.has(sec.id);
  const trailHTML = ghosts.length
    ? `<div class="trail"><div class="trail-bar"><button class="trail-head" data-act="trail-toggle" aria-expanded="${!folded}" title="Tasks that were here before and moved on">${folded ? I.right : I.down}<span>Earlier here · ${ghosts.length}</span></button><button class="trail-clear" data-act="trail-clear" title="Remove all faded copies from this section">Clear all</button></div>${folded ? '' : ghosts.map(ghostHTML).join('')}</div>`
    : '';
  const title = titleOf(sec), sub = subOf(sec);
  const style = `--acc:var(${accOf(sec)})`;
  const pop = popId === sec.id ? ' pop' : '';
  if (isCollapsed(sec)) {
    return `<section class="col collapsed${pop}" data-sec="${esc(sec.id)}" style="${style}" aria-label="${esc(title)}">
      <button class="strip" data-act="toggle" title="Expand “${esc(title)}”" aria-label="Expand ${esc(title)}, ${tasks.length} tasks">
        <span class="dot"></span><span class="count">${tasks.length}</span><span class="vtitle">${esc(title)}</span><span class="chev">${I.right}</span>
      </button></section>`;
  }
  const isWait = sec.id === 'wait';
  return `<section class="col${pop}" data-sec="${esc(sec.id)}" style="${style}" aria-label="${esc(title)}">
    <div class="col-head">
      <button class="chev" data-act="toggle" title="Collapse section" aria-label="Collapse ${esc(title)}">${I.down}</button>
      <span class="dot"></span>
      <div class="ht"><h2 title="${esc(title)}">${esc(title)}</h2>${sub ? `<small>${esc(sub)}</small>` : ''}</div>
      <span class="count">${tasks.length}</span>
      ${isBuiltin(sec.id) ? '' : `<button class="tool" data-act="edit-section" title="Rename, move or delete this section" aria-label="Section options for ${esc(title)}">${I.more}</button>`}
    </div>
    <div class="sheet" role="table" aria-label="${esc(title)}">
      <div class="thead" role="row"><div role="columnheader">Task</div><div role="columnheader">${isWait ? 'Waiting on' : 'Person'}</div></div>
      <div class="tbody"><div class="real">${tasks.length ? rowsByDay(tasks) : `<div class="empty-row">${ghosts.length ? 'Nothing active here right now.' : 'Nothing here yet. Add a task below or drag one in.'}</div>`}</div>${trailHTML}</div>
      ${sec.id === 'done' ? '' : `<form class="add" data-sec="${esc(sec.id)}">
        <input name="t" placeholder="+ Add a task" maxlength="200" autocomplete="off" aria-label="Add a task to ${esc(title)}">
        <input name="p" placeholder="Person" list="peopleList" maxlength="120" autocomplete="off" aria-label="Person for the new task">
        <button type="submit" class="vh" tabindex="-1" aria-hidden="true">Add</button>
      </form>`}
    </div>
  </section>`;
}

function render() {
  // keep what you are in the middle of: typed text, scroll positions
  closeMenu();
  const typed = {}, scroll = {}, boardLeft = board.scrollLeft;
  board.querySelectorAll('form.add').forEach(f => { typed[f.dataset.sec] = [f.t.value, f.p.value]; });
  board.querySelectorAll('.col').forEach(c => { const b = c.querySelector('.tbody'); if (b) scroll[c.dataset.sec] = b.scrollTop; });

  board.innerHTML = state.sections.map(laneHTML).join('') +
    `<button class="ghost-col" data-act="add-section" title="Add your own section" aria-label="Add a section"><span class="plus">+</span><span class="vtitle">Add section</span></button>`;

  board.querySelectorAll('form.add').forEach(f => { const v = typed[f.dataset.sec]; if (v) { f.t.value = v[0]; f.p.value = v[1]; } });
  board.querySelectorAll('.col').forEach(c => { const b = c.querySelector('.tbody'); if (b) b.scrollTop = scroll[c.dataset.sec] || 0; });
  board.scrollLeft = boardLeft;
  if (focusAdd !== null) { const i = board.querySelector(`form.add[data-sec="${focusAdd}"] input[name=t]`); if (i) i.focus(); focusAdd = null; }
  if (popId) { const el = board.querySelector(`.col[data-sec="${popId}"]`); if (el) el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); popId = null; }
  if (locateId) { const el = board.querySelector(`.row[data-id="${locateId}"]`); if (el) el.scrollIntoView({ inline: 'center', block: 'center', behavior: 'smooth' }); locateId = null; }
  flashId = null;
  renderHeader();
}

/* older files have no trail or settings: fill them in so the rest of the page can rely on them */
function normalize() {
  if (!state.settings || typeof state.settings !== 'object') state.settings = { trail: true };
  if (state.settings.trail === undefined) state.settings.trail = true;
  state.tasks.forEach(t => { if (!Array.isArray(t.trail)) t.trail = []; });
}
/* the server has a newer page than this window: reload to get it (unless something is still unsaved) */
function newerServer(j) {
  if (!j || !j.app || j.app <= APP) return false;   // only when the server is NEWER than this page
  if (dirty || saving) return true;                  // wait until what you just changed is saved
  // safety: never reload more than once every 30 seconds, so a mismatch can never loop
  const last = Number(sessionStorage.getItem('boardReloadedAt') || 0);
  if (Date.now() - last < 30000) return false;
  sessionStorage.setItem('boardReloadedAt', String(Date.now()));
  location.reload();
  return true;
}

function renderHeader() {
  const c = {}; state.tasks.forEach(t => { c[t.section] = (c[t.section] || 0) + 1; });
  const day = new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });
  const parts = [];
  if (c.doing) parts.push(`${c.doing} working on`);
  if (c.wait) parts.push(`${c.wait} waiting for feedback`);
  if (c.todo) parts.push(`${c.todo} to start`);
  $('#today').textContent = day + (parts.length ? '  ·  ' + parts.join('  ·  ') : '');

  $('#peopleList').innerHTML = allPeople().map(p => `<option value="${esc(p)}">`).join('');
  const tb = $('#trailBtn'), on = trailOn();
  tb.setAttribute('aria-pressed', String(on)); tb.textContent = 'Trail: ' + (on ? 'on' : 'off');
  lastDay = dayKey();
}

/* ---------- saving ---------- */
const call = (method, path, body, extra) => fetch(path, {
  method, cache: 'no-store', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Board': String(APP) }, body: body !== undefined ? JSON.stringify(body) : undefined, ...extra
});
const api = (method, body, extra) => call(method, '/api/state', body, extra);
// Anything that says "you are not allowed (any more)" sends the person back to the right screen.
function notAllowed(r) { if (r.status === 401 || r.status === 403) { boot(); return true; } return false; }
function setSave(kind, msg) {
  const el = $('#save');
  el.className = 'save' + (kind === 'ok' ? '' : ' ' + kind);
  el.lastElementChild.textContent = kind === 'ok' ? 'Saved' : kind === 'saving' ? 'Saving…' : (msg || 'Not saved: board server is not running');
}
function banner(text) { const b = $('#banner'); b.textContent = text || ''; b.style.display = text ? 'block' : 'none'; }
function commit() {
  dirty = true; render(); setSave('saving');
  clearTimeout(saveTimer); saveTimer = setTimeout(flush, 200);
}
async function flush() {
  if (saving) { saveTimer = setTimeout(flush, 200); return; }
  if (!dirty) return;
  saving = true; dirty = false;
  try {
    const r = await api('PUT', { state, baseVersion: version });
    if (r.status === 401 || r.status === 403) {
      saving = false; dirty = false; setSave('ok');
      toast(r.status === 403 && me && me.role === 'viewer' ? 'You can look at this board but not change it.' : 'Your access changed, so that change was not saved.');
      boot(); return;
    }
    if (r.status === 409) {
      const j = await r.json();
      if (newerServer(j)) { saving = false; return; }
      state = j.state; normalize(); version = j.version; dirty = false; render();
      toast('The board was changed somewhere else, so I loaded the latest version');
      setSave('ok');
    } else if (r.ok) {
      version = (await r.json()).version;
      setSave(dirty ? 'saving' : 'ok');
    } else throw new Error('save failed');
  } catch (e) {
    dirty = true; setSave('err'); clearTimeout(saveTimer); saveTimer = setTimeout(flush, 3000); saving = false; return;
  }
  saving = false;
  if (dirty) { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 100); }
}
function flushOnLeave() { if (dirty && canEdit()) { try { api('PUT', { state, baseVersion: version }, { keepalive: true }); } catch (_) {} } }
async function load(first) {
  let r;
  try { r = await api('GET'); } catch (e) { setSave('err'); return; }
  if (notAllowed(r)) return;
  if (!r.ok) {
    let d = ''; try { d = (await r.json()).detail || ''; } catch (_) {}
    banner('Can’t read tasks.json' + (d ? ' (' + d + ')' : '') + '. Changes won’t save until the file is fixed.');
    setSave('err', 'Can’t read tasks.json');
    return;
  }
  const j = await r.json();
  banner('');
  if (!first && (dirty || saving || dragId || document.querySelector('dialog[open]'))) return;   // never overwrite what you just changed
  if (newerServer(j)) return;
  if (first || j.version !== version) { state = j.state; normalize(); version = j.version; render(); }
  if (first || $('#save').classList.contains('err')) setSave('ok');
}
function sync() {
  if (!me) return;
  if (isOwner()) refreshBadge();
  if (dragId || dirty || saving || document.querySelector('dialog[open]')) return;
  if (dayKey() !== lastDay) render();
  load(false);
}
async function refreshBadge() {          // the number of people waiting for the owner's approval
  try {
    const r = await call('GET', '/api/me'); if (!r.ok) return;
    const j = await r.json(); if (newerServer(j)) return;
    if (j.status !== 'ok') return boot();
    setBadge(j.pending || 0);
  } catch (_) { /* offline: try again next time */ }
}
function setBadge(n) { const b = $('#accessBadge'); b.textContent = String(n); b.hidden = !n; }

/* ---------- toast ---------- */
function toast(msg, actionLabel, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>` + (actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : '');
  if (actionLabel) el.querySelector('button').onclick = () => { el.classList.remove('show'); action(); };
  el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), actionLabel ? 7000 : 4000);
}

/* ---------- person dialog ---------- */
const whoDlg = $('#whoDlg');
function askWho(id) {
  const t = byId(id); if (!t) return;
  whoId = id;
  $('#whoHead').textContent = t.section === 'wait' ? 'Whose feedback are you waiting for?' : 'Who are you talking to about this?';
  $('#whoTask').textContent = t.title;
  $('#whoChips').innerHTML = allPeople().map(p => `<button type="button" data-name="${esc(p)}" title="${esc(p)}" class="${p === t.person ? 'sel' : ''}">${esc(p)}</button>`).join('');
  $('#whoInput').value = '';
  $('#whoClear').hidden = !t.person;
  whoDlg.showModal();
  if (!allPeople().length) $('#whoInput').focus();
}
function setWho(name) {
  const t = byId(whoId); name = name.trim();
  if (!t || !name) return;
  t.person = name; addPerson(name); whoDlg.close(); commit();
}
$('#whoChips').addEventListener('click', e => { const b = e.target.closest('button[data-name]'); if (b) setWho(b.dataset.name); });
$('#whoForm').addEventListener('submit', e => { e.preventDefault(); setWho($('#whoInput').value); });
$('#whoSkip').addEventListener('click', () => whoDlg.close());
$('#whoClear').addEventListener('click', () => { const t = byId(whoId); if (t) { t.person = ''; whoDlg.close(); commit(); } });
whoDlg.addEventListener('close', () => { whoId = null; });

/* ---------- edit-task dialog ---------- */
const editDlg = $('#editDlg'), editForm = $('#editForm');
/**
 * Opens the edit dialog for a specific task, populates form fields, handles permissions,
 * renders task history, and displays the modal.
 * @param {string|number} id - The unique identifier of the task to edit.
 * @returns {void}
 */
function openEdit(id) {
  const task = byId(id);
  if (!task) return;
  editId = id;
  if (editForm && editForm.section) {
    editForm.section.innerHTML = state.sections.map(s => `<option value="${esc(s.id)}">${esc(titleOf(s))}</option>`).join('');
  }
  if (editForm && editForm.title) editForm.title.value = task.title || '';
  if (editForm && editForm.note) editForm.note.value = task.note || '';
  if (editForm && editForm.due) editForm.due.value = task.due || '';
  if (editForm && editForm.section) editForm.section.value = task.section || '';
  if (editForm && editForm.person) editForm.person.value = task.person || '';
  const isReadOnly = !canEdit();
  if (editForm) {
    editForm.querySelectorAll('input,textarea,select').forEach(el => { el.disabled = isReadOnly; });
  }
  const privRow = $('#privRow');
  if (privRow) privRow.hidden = !isOwner();
  if (editForm && editForm.private) editForm.private.checked = !!task.private;
  const editDel = $('#editDel');
  if (editDel) editDel.hidden = isReadOnly;
  if (editForm) {
    const primaryAction = editForm.querySelector('.dlg-actions .primary');
    if (primaryAction) primaryAction.hidden = isReadOnly;
    const editCancel = $('#editCancel');
    if (editCancel) editCancel.textContent = isReadOnly ? 'Close' : 'Cancel';
    const dlgTitle = editForm.querySelector('h2');
    if (dlgTitle) dlgTitle.textContent = isReadOnly ? 'Task' : 'Edit task';
  }
  const getSectionName = sectionId => {
    const section = secById(sectionId);
    return section ? titleOf(section) : 'a deleted section';
  };
  const historyLines = [...(task.trail || [])].reverse().map(e => `<div>${esc(shortDate(e.at))} · ${esc(getSectionName(e.sec))} → ${esc(getSectionName(e.to))}</div>`);
  historyLines.push(`<div>${esc(shortDate(task.createdAt))} · Added</div>`);
  const editHist = $('#editHist');
  if (editHist) editHist.innerHTML = historyLines.join('');
  if (typeof editDlg !== 'undefined' && editDlg && typeof editDlg.showModal === 'function') {
    editDlg.showModal();
  }
}
editForm.addEventListener('submit', e => {
  e.preventDefault();
  if (!canEdit()) return editDlg.close();
  const t = byId(editId); if (!t) return editDlg.close();
  const title = editForm.title.value.trim(); if (!title) return;
  t.title = title; t.note = editForm.note.value.trim(); t.due = editForm.due.value;
  t.person = editForm.person.value.trim(); if (t.person) addPerson(t.person);
  if (isOwner()) { if (editForm.private.checked) t.private = true; else delete t.private; }
  const to = editForm.section.value;
  if (to !== t.section) moveTask(t.id, to, null);
  editDlg.close(); commit();
});
$('#editCancel').addEventListener('click', () => editDlg.close());
$('#editDel').addEventListener('click', () => { const id = editId; editDlg.close(); removeTask(id); });
editDlg.addEventListener('close', () => { editId = null; });

function removeTask(id) {
  const i = state.tasks.findIndex(t => t.id === id); if (i < 0) return;
  deleted = { t: state.tasks[i], i };
  state.tasks.splice(i, 1); commit();
  toast(`Deleted “${deleted.t.title}”`, 'Undo', () => {
    if (!deleted) return;
    state.tasks.splice(Math.min(deleted.i, state.tasks.length), 0, deleted.t);
    flashId = deleted.t.id; deleted = null; commit();
  });
}

/* ---------- your own sections ---------- */
const secDlg = $('#secDlg'), secForm = $('#secForm');
const customs = () => state.sections.filter(s => !isBuiltin(s.id));
function nextColor() {
  const used = PALETTE.map((_, i) => customs().filter(s => s.color % PALETTE.length === i).length);
  return used.indexOf(Math.min(...used));            // least-used colour first, so sections stay varied
}
function refreshMoveButtons() {
  const list = customs(), i = list.findIndex(s => s.id === secEditId);
  $('#secLeft').disabled = i <= 0; $('#secRight').disabled = i < 0 || i >= list.length - 1;
}
function openSection(id) {
  if (!id && customs().length >= MAX_CUSTOM) return toast(`That is the limit: ${MAX_CUSTOM} sections of your own`);
  secEditId = id || null;
  const s = id ? secById(id) : null;
  $('#secTitle').textContent = s ? 'Edit section' : 'New section';
  $('#secHint').hidden = !!s;
  $('#secSubmit').textContent = s ? 'Save' : 'Create section';
  $('#secMove').hidden = !s; $('#secDel').hidden = !s;
  secForm.name.value = s ? s.name : '';
  $('#secErr').textContent = '';
  if (s) refreshMoveButtons();
  secDlg.showModal(); secForm.name.focus(); secForm.name.select();
}
secForm.addEventListener('submit', e => {
  e.preventDefault();
  const name = secForm.name.value.replace(/\s+/g, ' ').trim(); if (!name) return;
  if (state.sections.some(s => s.id !== secEditId && titleOf(s).toLowerCase() === name.toLowerCase())) {
    $('#secErr').textContent = 'You already have a section with that name.'; secForm.name.focus(); return;
  }
  if (secEditId) { secById(secEditId).name = name; popId = secEditId; }
  else { const s = { id: 'c-' + rand(8), name, color: nextColor(), collapsed: false }; state.sections.push(s); popId = s.id; }
  secDlg.close(); commit();
});
secForm.name.addEventListener('input', () => { $('#secErr').textContent = ''; });
$('#secCancel').addEventListener('click', () => secDlg.close());
function moveSection(dir) {
  const list = customs(), i = list.findIndex(s => s.id === secEditId), j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  const a = state.sections.indexOf(list[i]), b = state.sections.indexOf(list[j]);
  [state.sections[a], state.sections[b]] = [state.sections[b], state.sections[a]];
  popId = secEditId; commit(); refreshMoveButtons();
}
$('#secLeft').addEventListener('click', () => moveSection(-1));
$('#secRight').addEventListener('click', () => moveSection(1));
$('#secDel').addEventListener('click', () => { const id = secEditId; secDlg.close(); deleteSection(id); });
function deleteSection(id) {
  const s = secById(id); if (!s || isBuiltin(id)) return;
  const snap = JSON.stringify(state);
  const moved = state.tasks.filter(t => t.section === id);
  moved.forEach(t => { t.section = 'todo'; t.movedAt = new Date().toISOString(); });
  state.sections = state.sections.filter(x => x.id !== id);
  commit();
  toast(`Deleted section “${s.name}”` + (moved.length ? `: ${moved.length} task${moved.length > 1 ? 's' : ''} moved to To start` : ''), 'Undo', () => { state = JSON.parse(snap); commit(); });
}
$('#secBtn').addEventListener('click', () => { if (isOwner()) openSection(null); });
$('#trailBtn').addEventListener('click', () => {
  if (isOwner()) { state.settings.trail = !trailOn(); commit(); }
  else { prefs.trail = !trailOn(); savePrefs(); render(); }
});

/* ---------- clicks ---------- */
board.addEventListener('click', e => {
  const ghost = e.target.closest('.row.ghost');
  if (ghost && !e.target.closest('[data-act]')) return locate(ghost.dataset.ghost);   // a faded copy: go to the real task
  const btn = e.target.closest('[data-act]'); if (!btn) return;
  const act = btn.dataset.act;
  const col = btn.closest('.col');
  // The server refuses these for people who are not allowed anyway; this just keeps the screen honest.
  if (act === 'trail-toggle') { const id = col.dataset.sec; if (trailHidden.has(id)) trailHidden.delete(id); else trailHidden.add(id); return render(); }
  if (act === 'toggle') { const s = col && secById(col.dataset.sec); if (s) setCollapsed(s, !isCollapsed(s)); return; }
  if (act === 'add-section') return isOwner() && openSection(null);
  if (act === 'edit-section') return isOwner() && openSection(col.dataset.sec);
  if (!canEdit()) return;
  if (act === 'ghost-del') { const g = btn.closest('.row.ghost'); return g && dismissGhost(g.dataset.ghost, col.dataset.sec); }
  if (act === 'trail-clear') return clearGhosts(col.dataset.sec);
  const row = btn.closest('.row'); if (!row) return;
  const id = row.dataset.id;
  if (act === 'advance') advance(id);
  else if (act === 'menu') openMenu(btn, id);
  else if (act === 'feedback') feedbackCame(id);
  else if (act === 'who') askWho(id);
});

/* small menu on each row: Edit / Move back / Delete */
let menuEl = null;
function closeMenu() {
  if (!menuEl) return;
  menuEl.remove(); menuEl = null;
  document.querySelectorAll('.rowmenu[aria-expanded=true], #userBtn[aria-expanded=true]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}
function openMenu(btn, id) {
  const wasOpen = btn.getAttribute('aria-expanded') === 'true';
  closeMenu(); if (wasOpen) return;
  const t = byId(id); if (!t) return;
  btn.setAttribute('aria-expanded', 'true');
  menuEl = document.createElement('div');
  menuEl.className = 'menu'; menuEl.setAttribute('role', 'menu');
  menuEl.innerHTML = `<button role="menuitem" data-m="edit">${I.edit}Edit</button>` +
    (prevOf(t) ? `<button role="menuitem" data-m="back">${I.back}Move back to “${esc(titleOf(secById(prevOf(t))))}”</button>` : '') +
    `<button role="menuitem" class="danger" data-m="del">${I.del}Delete</button>`;
  document.body.appendChild(menuEl);
  const r = btn.getBoundingClientRect(), w = menuEl.offsetWidth, h = menuEl.offsetHeight;
  let y = r.bottom + 4; if (y + h > innerHeight - 8) y = r.top - h - 4;
  menuEl.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px';
  menuEl.style.top = Math.max(8, y) + 'px';
  menuEl.addEventListener('click', e => {
    const b = e.target.closest('[data-m]'); if (!b) return;
    const m = b.dataset.m; closeMenu();
    if (m === 'edit') openEdit(id); else if (m === 'back') goBack(id); else removeTask(id);
  });
  menuEl.querySelector('button').focus();
}
document.addEventListener('mousedown', e => { if (menuEl && !menuEl.contains(e.target) && !e.target.closest('[data-act="menu"], #userBtn')) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
board.addEventListener('scroll', closeMenu, true);
board.addEventListener('dblclick', e => {
  const row = e.target.closest('.row');
  if (row && !e.target.closest('button')) openEdit(row.dataset.id);
});
board.addEventListener('keydown', e => {
  const row = e.target.closest('.row');
  if (row && e.target === row && e.key === 'Enter') { if (row.classList.contains('ghost')) locate(row.dataset.ghost); else openEdit(row.dataset.id); }
});
board.addEventListener('submit', e => {
  const f = e.target.closest('form.add'); if (!f) return;
  e.preventDefault();
  if (!canEdit()) return;
  const title = f.t.value.trim();
  if (!title) { f.t.focus(); return; }
  const person = f.p.value.trim();
  f.t.value = ''; f.p.value = ''; focusAdd = f.dataset.sec;
  addTask(title, f.dataset.sec, person);
});
function focusNew() { const i = board.querySelector('form.add[data-sec="todo"] input[name=t]'); if (i) { i.focus(); i.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } }
$('#newBtn').addEventListener('click', () => { if (canEdit()) focusNew(); });
document.addEventListener('keydown', e => {
  if (e.key.toLowerCase() !== 'n' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!canEdit() || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || document.querySelector('dialog[open]')) return;
  e.preventDefault(); focusNew();
});

/* ---------- drag and drop ---------- */
function clearMarks() { board.querySelectorAll('.over,.drop-before,.drop-end').forEach(x => x.classList.remove('over', 'drop-before', 'drop-end')); }
function insertionPoint(col, y) {
  for (const r of [...col.querySelectorAll('.real .row')].filter(r => r.dataset.id !== dragId)) {
    const b = r.getBoundingClientRect(); if (y < b.top + b.height / 2) return r;
  }
  return null;
}
board.addEventListener('dragstart', e => {
  const r = e.target.closest && e.target.closest('.row'); if (!r) return;
  if (!canEdit() || r.classList.contains('ghost')) { e.preventDefault(); return; }
  dragId = r.dataset.id;
  e.dataTransfer.setData('text/plain', dragId); e.dataTransfer.effectAllowed = 'move';
  requestAnimationFrame(() => r.classList.add('dragging'));
});
board.addEventListener('dragover', e => {
  if (!dragId) return;
  const col = e.target.closest('.col'); if (!col) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  clearMarks(); col.classList.add('over');
  const before = insertionPoint(col, e.clientY), body = col.querySelector('.real');
  if (before) before.classList.add('drop-before'); else if (body) body.classList.add('drop-end');
});
board.addEventListener('dragleave', e => { if (!e.relatedTarget || !board.contains(e.relatedTarget)) clearMarks(); });
board.addEventListener('drop', e => {
  if (!dragId) return;
  e.preventDefault();
  const col = e.target.closest('.col'); const id = dragId;
  const before = col ? insertionPoint(col, e.clientY) : null;   // worked out while dragId is still set
  dragId = null; clearMarks();
  const t = byId(id);
  if (!col || !t) return render();
  const to = col.dataset.sec, from = t.section;
  moveTask(id, to, before ? before.dataset.id : null);
  commit();
  if (to === 'wait' && from !== 'wait') afterEnterWait(id);
});
board.addEventListener('dragend', () => { dragId = null; clearMarks(); render(); });

/* ---------- sign in, request access, waiting for approval, blocked ---------- */
const authEl = $('#auth');
const LOGO = '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="11" y="14" width="11" height="36" rx="3" fill="#fff" opacity=".6"/><rect x="26.5" y="14" width="11" height="26" rx="3" fill="#fff" opacity=".8"/><rect x="42" y="14" width="11" height="18" rx="3" fill="#fff"/></svg>';
async function post(path, body) {
  const r = await call('POST', path, body); let j = {}; try { j = await r.json(); } catch (_) { /* no body */ }
  return { ok: r.ok, j, status: r.status };
}
function authCard(inner) { authEl.hidden = false; authEl.innerHTML = `<div class="auth-card"><div class="auth-logo">${LOGO}</div>${inner}</div>`; }
function authForm({ title, sub, fields, submit, send, foot, after }) {
  authCard(`<h1>${esc(title)}</h1><p>${esc(sub)}</p>
    <form id="authForm" novalidate>${fields.map(f => `<label>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" autocomplete="${f.ac || 'off'}" maxlength="${f.max || 200}"${f.ph ? ` placeholder="${esc(f.ph)}"` : ''}></label>`).join('')}
    <div class="auth-err" id="authErr" role="alert"></div><button class="primary">${esc(submit)}</button></form>${foot || ''}`);
  const form = $('#authForm'); form.elements[0].focus();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = form.querySelector('button'), err = $('#authErr'); err.textContent = ''; btn.disabled = true;
    const v = Object.fromEntries(fields.map(f => [f.name, form.elements[f.name].value]));
    try { const msg = await send(v); if (msg) { err.textContent = msg; btn.disabled = false; } }
    catch (_) { err.textContent = 'Could not reach the board server.'; btn.disabled = false; }
  });
  if (after) after();
}
const checkPw = v => (v.password !== v.again ? 'The two passwords are not the same.' : '');
function formSetup(needsCode) {
  const fields = [{ name: 'name', label: 'Your name', ac: 'name', max: 60 }, { name: 'email', label: 'Email', type: 'email', ac: 'username', max: 254 },
    { name: 'password', label: 'Choose a password (at least 10 characters)', type: 'password', ac: 'new-password' }, { name: 'again', label: 'Type the password again', type: 'password', ac: 'new-password' }];
  if (needsCode) fields.push({ name: 'code', label: 'Setup code (from setup-code.txt next to the board files)', ac: 'off', max: 40 });
  authForm({ title: 'Set up your board', sub: 'Create the owner account. After this, nobody sees anything until you approve them.', fields, submit: 'Create my account',
    async send(v) { const bad = checkPw(v); if (bad) return bad; const r = await post('/api/setup', v); if (r.ok) boot(); else return r.j.error || 'Setup did not work.'; } });
}
function formLogin() {
  authForm({ title: 'Sign in', sub: 'Sign in to open the task board.', submit: 'Sign in',
    fields: [{ name: 'email', label: 'Email', type: 'email', ac: 'username', max: 254 }, { name: 'password', label: 'Password', type: 'password', ac: 'current-password' }],
    async send(v) { const r = await post('/api/login', v); if (r.ok) boot(); else return r.j.error || 'Could not sign in.'; },
    foot: `<div class="auth-switch">No access yet? <button type="button" id="toSignup">Request access</button></div>
      <div class="auth-or"><span>or</span></div>
      <button type="button" class="btn auth-visit" id="visit">Just visiting? Open the demo board</button>
      <div class="auth-hint">A sample board with made-up tasks. View only, and no account needed.</div>`,
    after() { $('#toSignup').onclick = formSignup; $('#visit').onclick = startVisit; } });
}
async function startVisit() {                 // "just visiting": a sample account, read-only, made-up demo tasks
  const btn = $('#visit'); if (btn) btn.disabled = true;
  const r = await post('/api/demo', {});
  if (r.ok) boot(); else { const e = $('#authErr'); if (e) e.textContent = r.j.error || 'Could not open the demo.'; if (btn) btn.disabled = false; }
}
function formSignup() {
  authForm({ title: 'Request access', sub: 'Ask for access to this board. The owner has to approve you before you can see anything.', submit: 'Send request',
    fields: [{ name: 'name', label: 'Your name', ac: 'name', max: 60 }, { name: 'email', label: 'Email', type: 'email', ac: 'username', max: 254 },
      { name: 'password', label: 'Choose a password (at least 10 characters)', type: 'password', ac: 'new-password' }, { name: 'again', label: 'Type the password again', type: 'password', ac: 'new-password' }],
    async send(v) { const bad = checkPw(v); if (bad) return bad; const r = await post('/api/signup', v); if (r.ok) boot(); else return r.j.error || 'Could not send the request.'; },
    foot: `<div class="auth-switch">Already approved? <button type="button" id="toLogin">Sign in</button></div>
      <div class="auth-or"><span>or</span></div>
      <button type="button" class="btn auth-visit" id="visit">Just visiting? Open the demo board</button>
      <div class="auth-hint">A sample board with made-up tasks. View only, and no account needed.</div>`,
    after() { $('#toLogin').onclick = formLogin; $('#visit').onclick = startVisit; } });
}
function screenPending(j) {
  authCard(`<h1>Waiting for approval</h1><p>Hi ${esc(j.name || '')}. Your request has been sent to ${esc(j.ownerName || 'the owner')}.</p>
    <div class="auth-wait"><b>Nothing is shown until you are approved.</b><span class="auth-dots"><i></i><i></i><i></i></span> This screen opens by itself as soon as ${esc(j.ownerName || 'the owner')} approves you.</div>
    <div class="auth-switch"><button type="button" id="outBtn">Sign out</button></div>`);
  $('#outBtn').onclick = signOut;
  pendingTimer = setInterval(async () => {          // checks quietly every few seconds
    try { const r = await call('GET', '/api/me'); const m = await r.json(); if (m.status !== 'pending') { clearInterval(pendingTimer); pendingTimer = null; boot(); } } catch (_) { /* try again */ }
  }, 6000);
}
function screenBlocked() {
  authCard('<h1>Access removed</h1><p>You no longer have access to this board. If you think this is a mistake, ask the owner.</p><div class="auth-switch"><button type="button" id="outBtn">Sign out</button></div>');
  $('#outBtn').onclick = signOut;
}
function authDown() {
  authCard('<h1>Can’t reach the board</h1><p>The board server is not running. It starts by itself when you open “Task Board” from your Desktop.</p><button class="primary" id="retry">Try again</button>');
  $('#retry').onclick = boot;
}
function leaveApp() {
  // forget everything on screen, so nothing is left behind for the next person on this computer
  me = null; ownerName = ''; state = { sections: [], tasks: [], people: [], settings: { trail: true } }; version = null;
  dirty = false; saving = false; clearTimeout(saveTimer);
  board.innerHTML = ''; banner(''); $('#roleNote').hidden = true;
  document.body.classList.remove('ro', 'nostruct'); document.body.classList.add('locked');
  closeMenu(); document.querySelectorAll('dialog[open]').forEach(d => d.close());
  // wipe the hidden forms and lists too (task text, names, the admin lists), so nothing is left in the page
  [editForm, $('#secForm'), $('#whoForm'), pwForm].forEach(f => f.reset());
  ['#editHist', '#whoChips', '#admPending', '#admPeople', '#admLog', '#peopleList', '#toast'].forEach(s => { $(s).innerHTML = ''; });
  ['#whoTask', '#admMsg', '#pwErr', '#secErr'].forEach(s => { $(s).textContent = ''; });
  editId = whoId = secEditId = null; deleted = null; trailHidden.clear();
  clearInterval(syncTimer); syncTimer = null; clearInterval(pendingTimer); pendingTimer = null; started = false;
}
async function boot() {
  let j;
  try { const r = await call('GET', '/api/me'); j = await r.json(); }
  catch (_) { leaveApp(); return authDown(); }
  if (newerServer(j)) return;
  if (j.status === 'ok') return enter(j);
  leaveApp();
  if (j.status === 'setup') formSetup(j.needsCode); else if (j.status === 'pending') screenPending(j);
  else if (j.status === 'blocked') screenBlocked(); else formLogin();
}
function enter(j) {
  me = j.user; ownerName = j.ownerName || '';
  loadPrefs();
  authEl.hidden = true; authEl.innerHTML = '';
  document.body.classList.remove('locked');
  document.body.classList.toggle('ro', me.role === 'viewer');
  document.body.classList.toggle('nostruct', me.role !== 'owner');
  $('#userAv').textContent = (me.name.trim().charAt(0) || '?').toUpperCase();
  $('#userAv').style.setProperty('--av', 'var(--av' + hueOf(me.name) + ')');
  $('#userName').textContent = me.name; $('#userRole').textContent = me.demo ? 'visitor' : me.role;
  $('#accessBtn').hidden = !isOwner(); setBadge(isOwner() ? (j.pending || 0) : 0);
  const note = $('#roleNote');
  if (me.demo) {
    note.hidden = false;
    note.innerHTML = 'You are looking at a <b>demo board</b> with made-up tasks. It is view-only. <button type="button" class="linkbtn" id="demoSignup">Request access to the real board</button> or <button type="button" class="linkbtn" id="demoLeave">leave the demo</button>.';
    $('#demoSignup').onclick = leaveToSignup; $('#demoLeave').onclick = signOut;
  } else if (me.role === 'viewer') { note.hidden = false; note.textContent = `You are viewing ${ownerName}’s board. It is read-only: you can look at everything but not change anything.`; }
  else if (me.role === 'editor') { note.hidden = false; note.textContent = `You can edit ${ownerName}’s tasks. Private tasks, sections and settings stay with ${ownerName}.`; }
  else note.hidden = true;
  setSave('saving'); load(true);
  if (!syncTimer) syncTimer = setInterval(sync, 15000);
  started = true;
}
async function signOut() {
  if (dirty) { try { await flush(); } catch (_) { /* leave anyway */ } }
  try { await call('POST', '/api/logout', {}); } catch (_) { /* server gone: nothing to end */ }
  boot();
}
async function leaveToSignup() {              // a visitor who wants the real board: end the demo, open the request form
  try { await call('POST', '/api/logout', {}); } catch (_) { /* nothing to end */ }
  leaveApp(); formSignup();
}

/* ---------- account menu and password ---------- */
function popMenu(btn, head, items) {
  const wasOpen = btn.getAttribute('aria-expanded') === 'true';
  closeMenu(); if (wasOpen) return;
  btn.setAttribute('aria-expanded', 'true');
  menuEl = document.createElement('div'); menuEl.className = 'menu'; menuEl.setAttribute('role', 'menu');
  menuEl.innerHTML = `<div class="menu-who">${head}</div>` + items.map((it, i) => `<button role="menuitem" data-i="${i}"${it.danger ? ' class="danger"' : ''}>${esc(it.label)}</button>`).join('');
  document.body.appendChild(menuEl);
  const r = btn.getBoundingClientRect(), w = menuEl.offsetWidth;
  menuEl.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px'; menuEl.style.top = (r.bottom + 6) + 'px';
  menuEl.addEventListener('click', e => { const b = e.target.closest('[data-i]'); if (!b) return; closeMenu(); items[+b.dataset.i].run(); });
  menuEl.querySelector('button').focus();
}
$('#userBtn').addEventListener('click', e => {
  if (!me) return;
  if (me.demo) return popMenu(e.currentTarget, `<b>${esc(me.name)}</b><small>${esc(me.email)} · demo visitor</small>`,
    [{ label: 'Request access to the real board', run: leaveToSignup }, { label: 'Leave the demo', run: signOut }]);
  popMenu(e.currentTarget, `<b>${esc(me.name)}</b><small>${esc(me.email)} · ${esc(me.role)}</small>`,
    [{ label: 'Change password', run: openPw }, { label: 'Sign out', run: signOut }]);
});
const pwDlg = $('#pwDlg'), pwForm = $('#pwForm');
function openPw() { pwForm.reset(); $('#pwErr').textContent = ''; pwDlg.showModal(); pwForm.current.focus(); }
pwForm.addEventListener('submit', async e => {
  e.preventDefault();
  const r = await post('/api/password', { current: pwForm.current.value, next: pwForm.next.value });
  if (r.status === 401) { pwDlg.close(); return boot(); }
  if (r.ok) { pwDlg.close(); toast('Password changed. Your other devices were signed out.'); } else $('#pwErr').textContent = r.j.error || 'Could not change the password.';
});
$('#pwCancel').addEventListener('click', () => pwDlg.close());

/* ---------- the owner's admin panel ---------- */
const adminDlg = $('#adminDlg');
const avatar = name => `<span class="av" style="--av:var(--av${hueOf(name)})">${esc(initials(name))}</span>`;
function ago(iso) {
  if (!iso) return 'never';
  const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
  if (m < 1) return 'just now'; if (m < 60) return m + ' min ago'; if (m < 1440) return Math.round(m / 60) + ' h ago';
  return Math.round(m / 1440) + ' days ago';
}
function describe(e) {
  const who = e.who || 'Someone';
  switch (e.action) {
    case 'login': return `${who} signed in`;
    case 'logout': return `${who} signed out`;
    case 'login_failed': return `A wrong password was tried for ${who}`;
    case 'edit': return `${who} changed the board: ${e.detail}`;
    case 'password_changed': return `${who} changed their password`;
    case 'password_change_failed': return `${who} typed a wrong current password`;
    case 'demo_visit': return 'A visitor opened the demo board';
    case 'password_reset': return 'The owner password was reset with the local tool';
    case 'setup': return 'The board was set up';
    case 'setup_denied': return 'A setup attempt with the wrong code was refused';
    default: return e.detail || e.action;
  }
}
async function openAdmin() { if (!isOwner()) return; $('#admMsg').textContent = ''; adminDlg.showModal(); await renderAdmin(); }
async function renderAdmin() {
  const [ru, ra] = await Promise.all([call('GET', '/api/admin/users'), call('GET', '/api/admin/audit')]);
  if (ru.status === 401 || ru.status === 403) { adminDlg.close(); return boot(); }
  const users = (await ru.json()).users || [], entries = (await ra.json()).entries || [];
  const pend = users.filter(u => u.status === 'pending'), rest = users.filter(u => u.status !== 'pending');
  setBadge(pend.length);
  $('#admPending').innerHTML = pend.length ? pend.map(u => `
    <div class="adm-item pending" data-id="${esc(u.id)}">${avatar(u.name)}
      <div class="adm-who"><b>${esc(u.name)}</b><small>${esc(u.email)} · asked ${esc(ago(u.createdAt))}</small></div>
      <button class="btn sm" data-adm="approve-viewer">Approve as viewer</button>
      <button class="btn sm" data-adm="approve-editor">Approve as editor</button>
      <button class="btn sm danger" data-adm="remove">Decline</button></div>`).join('') : '<div class="adm-empty">Nobody is waiting.</div>';
  $('#admPeople').innerHTML = rest.length ? rest.map(u => {
    const blocked = u.status === 'blocked';
    return `<div class="adm-item" data-id="${esc(u.id)}">${avatar(u.name)}
      <div class="adm-who"><b>${esc(u.name)} <span class="pill${blocked ? ' blocked' : ''}">${blocked ? 'blocked' : esc(u.role)}</span></b><small>${esc(u.email)} · last in ${esc(ago(u.lastLoginAt))}</small></div>
      ${blocked ? '<button class="btn sm" data-adm="unblock">Unblock</button>'
        : `<select data-adm="role" aria-label="Role for ${esc(u.name)}"><option value="viewer"${u.role === 'viewer' ? ' selected' : ''}>Viewer</option><option value="editor"${u.role === 'editor' ? ' selected' : ''}>Editor</option></select><button class="btn sm" data-adm="block">Block</button>`}
      <button class="btn sm danger" data-adm="remove">Remove</button></div>`;
  }).join('') : '<div class="adm-empty">Nobody has access yet besides you.</div>';
  $('#admLog').innerHTML = entries.length ? entries.map(e => `<div><b>${esc(new Date(e.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</b> · ${esc(describe(e))}</div>`).join('') : '<div>Nothing yet.</div>';
}
async function adminAct(id, action, role) {
  const r = await post(`/api/admin/users/${id}/${action}`, role ? { role } : {});
  $('#admMsg').textContent = r.ok ? '' : (r.j.error || 'That did not work.');
  await renderAdmin();
}
adminDlg.addEventListener('click', async e => {
  const b = e.target.closest('button[data-adm]'); if (!b) return;
  const item = b.closest('.adm-item'), id = item.dataset.id, name = item.querySelector('b').firstChild.textContent.trim(), a = b.dataset.adm;
  if (a === 'remove' && !confirm(`Remove ${name}? They lose access straight away and would have to ask again.`)) return;
  if (a === 'block' && !confirm(`Block ${name}? They are signed out straight away.`)) return;
  if (a === 'approve-viewer') return adminAct(id, 'approve', 'viewer');
  if (a === 'approve-editor') return adminAct(id, 'approve', 'editor');
  adminAct(id, a);
});
adminDlg.addEventListener('change', e => { const s = e.target.closest('select[data-adm=role]'); if (s) adminAct(s.closest('.adm-item').dataset.id, 'role', s.value); });
$('#accessBtn').addEventListener('click', openAdmin);
$('#adminClose').addEventListener('click', () => adminDlg.close());

/* ---------- start ---------- */
window.addEventListener('focus', () => { if (me && dayKey() !== lastDay) renderHeader(); sync(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) flushOnLeave(); else sync(); });
window.addEventListener('pagehide', flushOnLeave);
boot();
})();
