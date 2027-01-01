'use strict';
// store.js: the task data (tasks.json). Cleaning, saving, and what each role is allowed to see or change.

const fs = require('fs');
const path = require('path');

/**
 * Creates and returns the store management functions for handling tasks and state.
 * 
 * @param {string} dataDir - Path to the directory containing task storage and backups.
 * @param {Function} log - Logging function for errors and diagnostic information.
 * @returns {Object} Store API methods including readState, writeAtomic, and clean.
 */
module.exports = function createStore(dataDir, log) {
  const FILE = path.join(dataDir, 'tasks.json');
  const BACKUPS = path.join(dataDir, 'backups');

  /**
   * @returns {string}
   */
  function localToday() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // The four built-in sections are permanent and always come first, in this order.
  // Sections you create yourself (ids start with "c-") follow them.
  const BUILTIN = [
    { id: 'todo',  name: 'To start' },
    { id: 'doing', name: 'Working on' },
    { id: 'wait',  name: 'Done from my side' },
    { id: 'done',  name: 'Done' }
  ];
  const STAGE_IDS = BUILTIN.map(b => b.id);   // old files used stage 0..3 instead of a section id

  function seed() {
    const now = new Date().toISOString();
    const base = { note: '', due: '', person: '', movedAt: null, feedbackIn: false, trail: [], createdAt: now };
    return {
      version: 2,
      settings: { trail: true },
      sections: BUILTIN.map(b => ({ id: b.id, name: b.name, color: 0, collapsed: false })),
      people: ['Priya (team lead)', 'Rahul'],
      tasks: [
        { ...base, id: 'seed-1', title: 'Build the sales dashboard', section: 'doing', due: localToday() },
        { ...base, id: 'seed-2', title: 'Regional revenue report', section: 'wait', person: 'Priya (team lead)' },
        { ...base, id: 'seed-3', title: 'Customer churn analysis', section: 'wait', person: 'Rahul' }
      ]
    };
  }

  /**
   * @param {any} v
   * @param {number} max
   * @returns {string}
   */
  const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);

  // A task's trail: every time it left a section ("sec") for another one ("to"), and when.
  /**
   * @param {any} v
   * @returns {Array<Object>}
   */
  function cleanTrail(v) {
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const e of v.slice(-40)) {
      if (!e || typeof e !== 'object') continue;
      const sec = str(e.sec, 30), to = str(e.to, 30), at = str(e.at, 40);
      // hide:true = the faded copy was removed from the board (the entry stays in the task's History)
      if (sec && to && !isNaN(Date.parse(at))) {
        const entry = { sec, to, at };
        if (e.hide === true) entry.hide = true;
        out.push(entry);
      }
    }
    return out;
  }

  /**
   * @param {any} input
   * @returns {Array<Object>}
   */
  function cleanSections(input) {
    const raw = Array.isArray(input) ? input.filter(s => s && typeof s === 'object') : [];
    const out = BUILTIN.map(b => {
      const found = raw.find(s => s.id === b.id);
      return { id: b.id, name: b.name, color: 0, collapsed: !!(found && found.collapsed) };
    });
    const names = new Set(out.map(s => s.name.toLowerCase()));
    const outIds = new Set(out.map(s => s.id));
    let custom = 0;
    for (const s of raw) {
      const id = str(s.id, 30);
      if (!/^c-[a-z0-9]{4,20}$/.test(id) || outIds.has(id)) continue;
      const name = str(s.name, 40).replace(/\s+/g, ' ').trim();
      if (!name || names.has(name.toLowerCase())) continue;
      if (++custom > 30) break;
      names.add(name.toLowerCase());
      outIds.add(id);
      out.push({ id, name, color: Number.isInteger(s.color) && s.color >= 0 && s.color < 24 ? s.color : 0, collapsed: !!s.collapsed });
    }
    return out;
  }

  /**
   * @param {any} input
   * @returns {Object}
   */
  function clean(input) {
    if (!input || typeof input !== 'object' || !Array.isArray(input.tasks)) throw new Error('bad state');
    const sections = cleanSections(input.sections);
    const known = new Set(sections.map(s => s.id));
    const seen = new Set();
    const tasks = [];
    for (const t of input.tasks.slice(0, 2000)) {
      if (!t || typeof t !== 'object') continue;
      const id = str(t.id, 80);
      const title = str(t.title, 200).trim();
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);
      // A task never gets lost: a missing or deleted section falls back to the old stage number, then "To start".
      let section = str(t.section, 30);
      if (!known.has(section)) {
        const st = Number(t.stage);
        section = Number.isInteger(st) && st >= 0 && st <= 3 ? STAGE_IDS[st] : 'todo';
      }
      const task = {
        id, title,
        note: str(t.note, 2000),
        due: /^\d{4}-\d{2}-\d{2}$/.test(t.due || '') ? t.due : '',
        section,
        person: str(t.person !== undefined ? t.person : t.waitingOn, 120).trim(),   // old files called it waitingOn
        movedAt: typeof t.movedAt === 'string' ? t.movedAt.slice(0, 40) : null,
        feedbackIn: !!t.feedbackIn,
        trail: cleanTrail(t.trail),
        createdAt: typeof t.createdAt === 'string' ? t.createdAt.slice(0, 40) : new Date().toISOString()
      };
      if (t.private === true) task.private = true;   // owner-only task
      tasks.push(task);
    }
    const people = [];
    const peopleLower = new Set();
    for (const p of Array.isArray(input.people) ? input.people.slice(0, 200) : []) {
      const n = str(p, 120).trim();
      const lower = n.toLowerCase();
      if (n && !peopleLower.has(lower)) {
        peopleLower.add(lower);
        people.push(n);
      }
    }
    const settings = { trail: !(input.settings && input.settings.trail === false) };
    return { version: 2, settings, sections, people, tasks };
  }

  /* ---------- who may see and change what ---------- */

  // Owner sees everything. Everyone else never receives private tasks, or names that only appear on them.
  /**
   * @param {Object} state
   * @param {string} role
   * @returns {Object}
   */
  function viewFor(state, role) {
    if (role === 'owner') return state;
    const tasks = state.tasks.filter(t => !t.private);
    const used = new Set(tasks.map(t => t.person.toLowerCase()).filter(Boolean));
    return { version: 2, settings: state.settings, sections: state.sections, people: state.people.filter(p => used.has(p.toLowerCase())), tasks };
  }

  // An editor can add, move, edit and delete the tasks they can see. They cannot touch private tasks,
  // make a task private, or change sections and settings. Private tasks are put back where they were.
  /**
   * @param {Object} stored
   * @param {any} incomingRaw
   * @returns {Object}
   */
  function mergeEditor(stored, incomingRaw) {
    const inc = clean(incomingRaw);
    const priv = stored.tasks.map((t, i) => ({ t, i })).filter(x => x.t.private);
    const privIds = new Set(priv.map(x => x.t.id));
    const known = new Set(stored.sections.map(s => s.id));
    const tasks = inc.tasks
      .filter(t => !privIds.has(t.id))
      .map(t => { const { private: _drop, ...rest } = t; if (!known.has(rest.section)) rest.section = 'todo'; return rest; });
    priv.forEach(({ t, i }) => tasks.splice(Math.min(i, tasks.length), 0, t));
    const people = [...stored.people];
    const peopleLower = new Set(people.map(p => p.toLowerCase()));
    for (const p of inc.people) {
      const lower = p.toLowerCase();
      if (!peopleLower.has(lower)) {
        peopleLower.add(lower);
        people.push(p);
      }
    }
    return { version: 2, settings: stored.settings, sections: stored.sections, people: people.slice(0, 200), tasks };
  }

  // A short description of what changed, for the activity list (task titles only).
  /**
   * @param {Object} before
   * @param {Object} after
   * @returns {string}
   */
  function diffSummary(before, after) {
    const bTasks = before && Array.isArray(before.tasks) ? before.tasks : [];
    const aTasks = after && Array.isArray(after.tasks) ? after.tasks : [];
    const b = new Map(bTasks.filter(t => t && t.id).map(t => [t.id, t]));
    const a = new Map(aTasks.filter(t => t && t.id).map(t => [t.id, t]));
    const added = [], removed = [], changed = [];
    for (const [id, t] of a) {
      const o = b.get(id);
      if (!o) added.push(t.title || '');
      else if (JSON.stringify(o) !== JSON.stringify(t)) changed.push(t.title || '');
    }
    for (const [id, t] of b) if (!a.has(id)) removed.push(t.title || '');
    const list = (label, arr) => (arr.length ? `${label} ${arr.slice(0, 4).map(x => '“' + x.slice(0, 60) + '”').join(', ')}${arr.length > 4 ? ` and ${arr.length - 4} more` : ''}` : '');
    return [list('added', added), list('changed', changed), list('removed', removed)].filter(Boolean).join('; ');
  }

  // The board shown to a "just visiting" person: made-up tasks only, built fresh each time with dates relative to today.
  // It never reads tasks.json, so nothing real can leak through it.
  /**
   * @returns {Object}
   */
  function demoState() {
    const DAY = 864e5, t0 = Date.now();
    const ago = d => new Date(t0 - d * DAY).toISOString();
    const ymd = off => { const d = new Date(t0 + off * DAY), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
    const mv = (sec, to, d) => ({ sec, to, at: ago(d) });
    const T = (id, title, section, extra) => ({ id, title, note: '', due: '', section, person: '', movedAt: null, feedbackIn: false, trail: [], createdAt: ago(8), ...extra });
    const lead = 'Priya (team lead)';
    return clean({
      settings: { trail: true },
      sections: [...BUILTIN.map(b => ({ id: b.id, name: b.name })), { id: 'c-demo01', name: 'Ideas for later', color: 0 }],
      people: [lead, 'Rahul', 'Meera', 'Karan'],
      tasks: [
        T('demo-1', 'Draft the monthly sales summary', 'todo', { person: lead, due: ymd(3), movedAt: ago(1) }),
        T('demo-2', 'Clean the regional targets sheet', 'todo', { person: 'Rahul', note: 'Some values are missing for the West region', due: ymd(5), movedAt: ago(1) }),
        T('demo-3', 'Build the customer churn dashboard', 'doing', { person: 'Rahul', note: 'Waiting for the final column names', due: ymd(2), movedAt: ago(2), trail: [mv('todo', 'doing', 2)] }),
        T('demo-4', 'Check KPI definitions with finance', 'doing', { person: 'Meera', movedAt: ago(1) }),
        T('demo-5', 'Regional revenue dashboard', 'wait', { person: lead, movedAt: ago(3), trail: [mv('todo', 'doing', 6), mv('doing', 'wait', 3)] }),
        T('demo-6', 'Inventory aging report', 'wait', { person: 'Karan', movedAt: ago(1) }),
        T('demo-7', 'Cleaned the orders table', 'done', { person: 'Rahul', movedAt: ago(2), trail: [mv('todo', 'doing', 5), mv('doing', 'wait', 4), mv('wait', 'done', 2)] }),
        T('demo-8', 'Fixed the filter on the margin dashboard', 'done', { person: 'Meera', movedAt: ago(3) }),
        T('demo-9', 'Try a cohort analysis for retention', 'c-demo01', { movedAt: ago(2) })
      ]
    });
  }

  /* ---------- files ---------- */

  /**
   * @param {Object} state
   */
  function writeAtomic(state) {
    fs.mkdirSync(dataDir, { recursive: true });
    // One backup per day, taken before the first write of that day.
    try {
      if (fs.existsSync(FILE)) {
        fs.mkdirSync(BACKUPS, { recursive: true });
        const b = path.join(BACKUPS, `tasks-${localToday()}.json`);
        if (!fs.existsSync(b)) fs.copyFileSync(FILE, b);
      }
    } catch (e) { if (typeof log === 'function') log('backup failed: ' + e.message); }
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  }

  /**
   * @returns {Object}
   */
  function readState() {
    try {
      // Strip a BOM (some editors add one) so a hand-edited file still loads.
      return clean(JSON.parse(fs.readFileSync(FILE, { encoding: 'utf8' }).replace(/^\uFEFF/, '')));
    } catch (e) {
      if (e.code === 'ENOENT') { const s = seed(); writeAtomic(s); return s; }
      throw e;
    }
  }

  // The file's modified time is the version: an edit made outside the page is noticed too.
  const versionOf = () => {
    try {
      return String(fs.statSync(FILE).mtimeMs);
    } catch (e) {
      return '0';
    }
  };

  return { FILE, clean, viewFor, mergeEditor, diffSummary, demoState, writeAtomic, readState, versionOf, exists: () => fs.existsSync(FILE) };
};
