const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

/**
 * Creates a mock DOM element for testing browser APIs.
 * @returns {Object} A mock element object with standard DOM methods and properties.
 */
function createMockElement() {
  return {
    setAttribute: () => {},
    getAttribute: () => null,
    removeAttribute: () => {},
    classList: {
      add: () => {},
      remove: () => {},
      contains: () => false,
      toggle: () => {}
    },
    style: { setProperty: () => {} },
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    querySelector: () => createMockElement(),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
    select: () => {},
    close: () => {},
    showModal: () => {},
    scrollIntoView: () => {},
    closest: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    lastElementChild: { textContent: '' }
  };
}

/**
 * Creates a mock Web Storage object for testing storage persistence.
 * @returns {Object} A mock storage instance implementing key-value methods.
 */
function createMockStorage() {
  const store = new Map();
  return {
    getItem: (key) => (key != null && store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, value) => {
      if (key != null) store.set(String(key), String(value));
    },
    removeItem: (key) => {
      if (key != null) store.delete(String(key));
    },
    clear: () => { store.clear(); }
  };
}

/**
 * Loads and evaluates the application source code in a sandboxed virtual machine context.
 * @returns {Object} The exported application functions and state object from app.js.
 */
function loadApp() {
  const codePath = path.resolve(__dirname, '../app.js');
  const code = fs.readFileSync(codePath, 'utf8');

  const unwrapped = code
    .replace(/^\s*\(\(\)\s*=>\s*\{/, '')
    .replace(/\}\)\(\);\s*$/, '');

  const mockElement = createMockElement();

  const sandbox = {
    console,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Set,
    Map,
    JSON,
    Error,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (callback) => {
      if (typeof callback === 'function') callback();
    },
    document: {
      querySelector: () => mockElement,
      querySelectorAll: () => [],
      createElement: () => mockElement,
      addEventListener: () => {},
      body: mockElement,
      activeElement: { tagName: 'BODY' }
    },
    window: {
      addEventListener: () => {},
      innerWidth: 1024,
      innerHeight: 768
    },
    location: { reload: () => {} },
    localStorage: createMockStorage(),
    sessionStorage: createMockStorage(),
    crypto: { randomUUID: () => 'test-uuid-1234' },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', user: { id: 'u1', name: 'Owner', role: 'owner' } })
    })
  };

  const exportCode = `
  ${unwrapped}
  return {
    META, ORDER, PALETTE, state,
    esc, rand, uid, byId, secById, isBuiltin, accOf, titleOf, subOf,
    daysSince, dueInfo, agoText, initials, hueOf, looksLikeName,
    nextOf, prevOf, ringTip, firstIdOf, moveTask, addTask, addPerson, allPeople,
    isCollapsed, trailOn, setCollapsed, ghostsFor, dayHead,
    normalize, setMe: (user) => { me = user; }, getMe: () => me
  };
  `;

  const script = new vm.Script(exportCode);
  const context = vm.createContext(sandbox);
  return script.runInContext(context);
}

describe('app.js unit tests', () => {
  let app;

  beforeEach(() => {
    app = loadApp();
    app.state.sections = [
      { id: 'todo', name: 'To start', color: 0 },
      { id: 'doing', name: 'Working on', color: 1 },
      { id: 'wait', name: 'Done from my side', color: 2 },
      { id: 'done', name: 'Done', color: 3 }
    ];
    app.state.tasks = [];
    app.state.people = [];
    app.state.settings = { trail: true };
  });

  test('esc escapes special HTML characters properly', () => {
    assert.equal(app.esc('<b>"Me & You"</b>'), '&lt;b&gt;&quot;Me &amp; You&quot;&lt;/b&gt;');
    assert.equal(app.esc("It's fine"), 'It&#39;s fine');
    assert.equal(app.esc(null), '');
    assert.equal(app.esc(123), '123');
  });

  test('initials extracts uppercase initials ignoring prefixes', () => {
    assert.equal(app.initials('John Doe'), 'JD');
    assert.equal(app.initials('Sir Alice Smith'), 'AS');
    assert.equal(app.initials('single'), 'S');
  });

  test('hueOf generates deterministic numeric hue in range 0-7', () => {
    const h1 = app.hueOf('Alice');
    const h2 = app.hueOf('Alice');
    assert.equal(h1, h2);
    assert.ok(h1 >= 0 && h1 < 8);
  });

  test('looksLikeName validates name structure', () => {
    assert.ok(app.looksLikeName('Alice Smith'));
    assert.ok(!app.looksLikeName('This is a very long text exceeding three words count'));
  });

  test('dueInfo returns accurate status object', () => {
    assert.equal(app.dueInfo(''), null);
    const todayISO = new Date().toISOString().slice(0, 10);
    const result = app.dueInfo(todayISO);
    assert.equal(result.text, 'Due today');
    assert.equal(result.tone, 'warn');
  });

  test('nextOf and prevOf evaluate section transitions correctly', () => {
    const task = { id: 't1', section: 'todo', feedbackIn: false };
    assert.equal(app.nextOf(task), 'doing');
    assert.equal(app.prevOf(task), null);

    task.section = 'doing';
    assert.equal(app.nextOf(task), 'wait');
    assert.equal(app.prevOf(task), 'todo');

    task.feedbackIn = true;
    assert.equal(app.nextOf(task), 'done');
    assert.equal(app.prevOf(task), 'wait');

    task.section = 'done';
    assert.equal(app.nextOf(task), 'doing');
  });

  test('addTask inserts a new task with unique ID', () => {
    app.addTask('New Task', 'todo', 'Bob');
    assert.equal(app.state.tasks.length, 1);
    const task = app.state.tasks[0];
    assert.equal(task.title, 'New Task');
    assert.equal(task.section, 'todo');
    assert.equal(task.person, 'Bob');
    assert.ok(app.state.people.includes('Bob'));
  });

  test('moveTask moves task and updates section and trail', () => {
    app.addTask('Task 1', 'todo', '');
    const task = app.state.tasks[0];
    const oldSec = app.moveTask(task.id, 'doing', null);

    assert.equal(oldSec, 'todo');
    assert.equal(task.section, 'doing');
    assert.equal(task.trail.length, 1);
    assert.equal(task.trail[0].sec, 'todo');
    assert.equal(task.trail[0].to, 'doing');
  });

  test('addPerson avoids duplicate entries ignoring case', () => {
    app.addPerson('Alice');
    app.addPerson('alice');
    assert.equal(app.state.people.length, 1);
    assert.equal(app.state.people[0], 'Alice');
  });

  test('normalize sets missing settings and trail arrays', () => {
    app.state.settings = undefined;
    app.state.tasks = [{ id: 't1', title: 'Task' }];
    app.normalize();
    assert.equal(app.state.settings.trail, true);
    assert.deepEqual(app.state.tasks[0].trail, []);
  });
});
