'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const createStore = require('../store');

const noop = () => {};

/**
 * Creates a temporary directory for isolated test execution.
 * @returns {string} Absolute path to the created temporary directory.
 */
function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
}

/**
 * Cleans up and deletes a temporary directory recursively.
 * @param {string} dir - The absolute path of the directory to remove.
 */
function cleanupTempDir(dir) {
  if (!dir || typeof dir !== 'string') return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

test('createStore initialization and file existence', () => {
  const tmpDir = createTempDir();
  const store = createStore(tmpDir, noop);

  assert.equal(store.exists(), false);
  assert.equal(store.FILE, path.join(tmpDir, 'tasks.json'));

  cleanupTempDir(tmpDir);
});

test('clean validates input and throws on bad state', () => {
  const store = createStore('/tmp', noop);
  assert.throws(() => store.clean(null), /bad state/);
  assert.throws(() => store.clean({}), /bad state/);
  assert.throws(() => store.clean({ tasks: 'invalid' }), /bad state/);
});

test('clean sanitizes sections, tasks, people, and trail', () => {
  const store = createStore('/tmp', noop);
  const rawInput = {
    sections: [
      { id: 'todo', name: 'To start', collapsed: true },
      { id: 'c-custom1', name: 'Custom Section', color: 5 },
      { id: 'invalid-id', name: 'Ignored Section' }
    ],
    people: ['Alice', 'alice', '  Bob  ', ''],
    tasks: [
      {
        id: 't-1',
        title: ' Task 1 ',
        note: 'Some note',
        due: '2025-12-31',
        section: 'c-custom1',
        waitingOn: 'Alice',
        private: true,
        trail: [
          { sec: 'todo', to: 'c-custom1', at: '2025-01-01T00:00:00.000Z' },
          { sec: 'invalid', to: 'c-custom1', at: 'invalid-date' }
        ]
      },
      {
        id: 't-2',
        title: 'Task 2 Fallback Stage',
        stage: 1,
        due: 'invalid-due-date',
        section: 'unknown-section'
      }
    ]
  };

  const cleaned = store.clean(rawInput);
  assert.equal(cleaned.version, 2);
  assert.equal(cleaned.sections.length, 5);
  assert.deepEqual(cleaned.people, ['Alice', 'Bob']);

  assert.equal(cleaned.tasks.length, 2);
  assert.equal(cleaned.tasks[0].id, 't-1');
  assert.equal(cleaned.tasks[0].title, 'Task 1');
  assert.equal(cleaned.tasks[0].person, 'Alice');
  assert.equal(cleaned.tasks[0].private, true);
  assert.equal(cleaned.tasks[0].trail.length, 1);

  assert.equal(cleaned.tasks[1].section, 'doing');
  assert.equal(cleaned.tasks[1].due, '');
});

test('viewFor filters tasks and people by role', () => {
  const store = createStore('/tmp', noop);
  const state = store.clean({
    tasks: [
      { id: 't-1', title: 'Public task', section: 'todo', person: 'Alice' },
      { id: 't-2', title: 'Private task', section: 'todo', person: 'Bob', private: true }
    ],
    people: ['Alice', 'Bob', 'Charlie']
  });

  const ownerView = store.viewFor(state, 'owner');
  assert.equal(ownerView.tasks.length, 2);
  assert.deepEqual(ownerView.people, ['Alice', 'Bob', 'Charlie']);

  const memberView = store.viewFor(state, 'editor');
  assert.equal(memberView.tasks.length, 1);
  assert.equal(memberView.tasks[0].id, 't-1');
  assert.deepEqual(memberView.people, ['Alice']);
});

test('mergeEditor preserves private tasks and stored system settings', () => {
  const store = createStore('/tmp', noop);
  const stored = store.clean({
    sections: [{ id: 'todo', name: 'To start' }],
    people: ['Alice'],
    tasks: [
      { id: 't-priv', title: 'Private original', section: 'todo', private: true },
      { id: 't-pub', title: 'Public original', section: 'todo' }
    ]
  });

  const incomingRaw = {
    sections: [{ id: 'c-hacked', name: 'Hacked Section' }],
    people: ['Bob'],
    tasks: [
      { id: 't-pub', title: 'Public updated', section: 'todo' },
      { id: 't-new', title: 'New task', section: 'doing' },
      { id: 't-priv', title: 'Attempt overwrite private', section: 'doing' }
    ]
  };

  const merged = store.mergeEditor(stored, incomingRaw);
  assert.deepEqual(merged.sections, stored.sections);
  assert.deepEqual(merged.people, ['Alice', 'Bob']);

  const privateTask = merged.tasks.find(t => t.id === 't-priv');
  assert.equal(privateTask.title, 'Private original');
  assert.equal(privateTask.private, true);

  const updatedTask = merged.tasks.find(t => t.id === 't-pub');
  assert.equal(updatedTask.title, 'Public updated');
});

test('diffSummary generates human readable task change summary', () => {
  const store = createStore('/tmp', noop);
  const before = store.clean({
    tasks: [
      { id: '1', title: 'Task 1', section: 'todo' },
      { id: '2', title: 'Task 2', section: 'todo' }
    ]
  });

  const after = store.clean({
    tasks: [
      { id: '1', title: 'Task 1 modified', section: 'doing' },
      { id: '3', title: 'Task 3 added', section: 'todo' }
    ]
  });

  const summary = store.diffSummary(before, after);
  assert.ok(summary.includes('added “Task 3 added”'));
  assert.ok(summary.includes('changed “Task 1 modified”'));
  assert.ok(summary.includes('removed “Task 2”'));
});

test('demoState produces initial valid demonstration state', () => {
  const store = createStore('/tmp', noop);
  const demo = store.demoState();
  assert.equal(demo.version, 2);
  assert.ok(demo.tasks.length > 0);
  assert.ok(demo.people.length > 0);
  assert.ok(demo.sections.some(s => s.id === 'c-demo01'));
});

test('readState creates seed file and writeAtomic creates backups', () => {
  const tmpDir = createTempDir();
  const store = createStore(tmpDir, noop);

  const initialState = store.readState();
  assert.equal(store.exists(), true);
  assert.equal(initialState.tasks.length, 3);

  const updatedState = { ...initialState, tasks: [...initialState.tasks, { id: 'test-write', title: 'New Task', section: 'todo' }] };
  store.writeAtomic(store.clean(updatedState));

  const reloaded = store.readState();
  assert.equal(reloaded.tasks.length, 4);
  assert.ok(fs.existsSync(path.join(tmpDir, 'backups')));

  const storeVersion = store.versionOf();
  assert.ok(typeof storeVersion === 'string' && storeVersion.length > 0);

  cleanupTempDir(tmpDir);
});
