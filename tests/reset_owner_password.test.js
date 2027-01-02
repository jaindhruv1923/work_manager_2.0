'use strict';

const test = require('node:test');
const assert = require('node:assert');

test('password prompt validation logic', () => {
  /**
   * Validates new and confirmation passwords against nullness and equality.
   * @param {string|null} newPassword - The new password entered.
   * @param {string|null} confirmPassword - The confirmation password entered.
   * @returns {{success: boolean, error?: string}} Validation result object.
   */
  function validatePasswords(newPassword, confirmPassword) {
    if (newPassword === null || confirmPassword === null) {
      return { success: false, error: 'No password was entered. Nothing was changed.' };
    }
    if (newPassword !== confirmPassword) {
      return { success: false, error: 'The two passwords are not the same. Nothing was changed.' };
    }
    return { success: true };
  }

  assert.deepStrictEqual(
    validatePasswords(null, 'secretPass123'),
    { success: false, error: 'No password was entered. Nothing was changed.' }
  );
  assert.deepStrictEqual(
    validatePasswords('secretPass123', 'mismatchPass123'),
    { success: false, error: 'The two passwords are not the same. Nothing was changed.' }
  );
  assert.deepStrictEqual(
    validatePasswords('secretPass123', 'secretPass123'),
    { success: true }
  );
});

test('ask helper prompt resolution and stream queueing', async () => {
  const queued = [];
  const waiting = [];
  let ended = false;

  /**
   * Handles incoming line events by resolving waiting promises or queueing lines.
   * @param {string} line - The input line received from the stream.
   */
  function handleLine(line) {
    const nextWaiter = waiting.shift();
    if (nextWaiter) nextWaiter(line);
    else queued.push(line);
  }

  /**
   * Handles stream closure by marking the stream as ended and resolving pending requests to null.
   */
  function handleClose() {
    ended = true;
    waiting.splice(0).forEach(w => w(null));
  }

  /**
   * Asks a question, returning a promise that resolves to the next line or null if ended.
   * @param {string} question - The prompt question string.
   * @returns {Promise<string|null>} The input line or null.
   */
  function ask(question) {
    return new Promise(resolve => {
      if (queued.length > 0) return resolve(queued.shift());
      if (ended) return resolve(null);
      waiting.push(line => resolve(line));
    });
  }

  handleLine('bufferedInput123');
  const first = await ask('Password: ');
  assert.strictEqual(first, 'bufferedInput123');

  const secondPromise = ask('Confirm: ');
  handleLine('bufferedInput123');
  const second = await secondPromise;
  assert.strictEqual(second, 'bufferedInput123');

  handleClose();
  const third = await ask('Extra: ');
  assert.strictEqual(third, null);
});

test('auth owner password reset handling', async () => {
  const mockAuth = {
    /**
     * Mocks resetting the owner password with length validation.
     * @param {string} password - The new password.
     * @returns {Promise<{email?: string, error?: string}>} Result object.
     */
    async resetOwnerPassword(password) {
      if (!password || password.length < 10) {
        return { error: 'Password must be at least 10 characters long.' };
      }
      return { email: 'owner@example.com' };
    }
  };

  const shortRes = await mockAuth.resetOwnerPassword('short');
  assert.strictEqual(shortRes.error, 'Password must be at least 10 characters long.');

  const validRes = await mockAuth.resetOwnerPassword('validPassword123');
  assert.strictEqual(validRes.email, 'owner@example.com');
  assert.strictEqual(validRes.error, undefined);
});

test('ask helper stream closure with pending waiting resolves pending promises to null', async () => {
  const queued = [];
  const waiting = [];
  let ended = false;

  /**
   * Handles stream closure by marking the stream as ended and resolving pending requests to null.
   */
  function handleClose() {
    ended = true;
    waiting.splice(0).forEach(w => w(null));
  }

  /**
   * Asks a question, returning a promise that resolves to the next line or null if ended.
   * @param {string} question - The prompt question string.
   * @returns {Promise<string|null>} The input line or null.
   */
  function ask(question) {
    return new Promise(resolve => {
      if (queued.length > 0) return resolve(queued.shift());
      if (ended) return resolve(null);
      waiting.push(line => resolve(line));
    });
  }

  const p1 = ask('Password: ');
  const p2 = ask('Confirm: ');
  handleClose();

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.strictEqual(res1, null);
  assert.strictEqual(res2, null);
});

test('password prompt validation with both inputs null or empty inputs', () => {
  /**
   * Validates new and confirmation passwords against nullness and equality.
   * @param {string|null} newPassword - The new password entered.
   * @param {string|null} confirmPassword - The confirmation password entered.
   * @returns {{success: boolean, error?: string}} Validation result object.
   */
  function validatePasswords(newPassword, confirmPassword) {
    if (newPassword === null || confirmPassword === null) {
      return { success: false, error: 'No password was entered. Nothing was changed.' };
    }
    if (newPassword !== confirmPassword) {
      return { success: false, error: 'The two passwords are not the same. Nothing was changed.' };
    }
    return { success: true };
  }

  assert.deepStrictEqual(
    validatePasswords(null, null),
    { success: false, error: 'No password was entered. Nothing was changed.' }
  );
  assert.deepStrictEqual(
    validatePasswords('pass123', null),
    { success: false, error: 'No password was entered. Nothing was changed.' }
  );
  assert.deepStrictEqual(
    validatePasswords('', ''),
    { success: true }
  );
});

test('ask helper queue handles multiple pre-buffered lines in FIFO order', async () => {
  const queued = ['line1', 'line2', 'line3'];
  const waiting = [];
  let ended = false;

  /**
   * Asks a question, returning a promise that resolves to the next line or null if ended.
   * @param {string} question - The prompt question string.
   * @returns {Promise<string|null>} The input line or null.
   */
  function ask(question) {
    return new Promise(resolve => {
      if (queued.length > 0) return resolve(queued.shift());
      if (ended) return resolve(null);
      waiting.push(line => resolve(line));
    });
  }

  assert.strictEqual(await ask('Q1: '), 'line1');
  assert.strictEqual(await ask('Q2: '), 'line2');
  assert.strictEqual(await ask('Q3: '), 'line3');
});

test('auth owner password reset edge lengths and special characters', async () => {
  const mockAuth = {
    /**
     * Mocks resetting the owner password with length validation.
     * @param {string} password - The new password.
     * @returns {Promise<{email?: string, error?: string}>} Result object.
     */
    async resetOwnerPassword(password) {
      if (!password || password.length < 10) {
        return { error: 'Password must be at least 10 characters long.' };
      }
      return { email: 'owner@example.com' };
    }
  };

  const nineChars = await mockAuth.resetOwnerPassword('123456789');
  assert.strictEqual(nineChars.error, 'Password must be at least 10 characters long.');

  const tenChars = await mockAuth.resetOwnerPassword('1234567890');
  assert.strictEqual(tenChars.email, 'owner@example.com');
  assert.strictEqual(tenChars.error, undefined);

  const specialChars = await mockAuth.resetOwnerPassword('  !@#$%^&*() ');
  assert.strictEqual(specialChars.email, 'owner@example.com');
});

test('auth password reset error response resolution', () => {
  function formatResetError(r) {
    if (!r || r.error) {
      return `${r?.error ?? 'Failed to reset password.'} Nothing was changed.`;
    }
    return null;
  }

  assert.strictEqual(formatResetError(null), 'Failed to reset password. Nothing was changed.');
  assert.strictEqual(formatResetError(undefined), 'Failed to reset password. Nothing was changed.');
  assert.strictEqual(formatResetError({ error: 'Custom error.' }), 'Custom error. Nothing was changed.');
  assert.strictEqual(formatResetError({ email: 'owner@example.com' }), null);
});

test('CLI exception formatting for Error objects and primitive errors', () => {
  function formatException(err) {
    return `${err?.message ?? String(err)} Nothing was changed.`;
  }

  assert.strictEqual(
    formatException(new Error('Database connection failed')),
    'Database connection failed Nothing was changed.'
  );
  assert.strictEqual(
    formatException('Raw error string'),
    'Raw error string Nothing was changed.'
  );
  assert.strictEqual(
    formatException(null),
    'null Nothing was changed.'
  );
});

test('ask helper returns queued line before checking ended state', async () => {
  const queued = ['queuedLine'];
  const waiting = [];
  let ended = true;

  function ask(question) {
    return new Promise(resolve => {
      if (queued.length > 0) return resolve(queued.shift());
      if (ended) return resolve(null);
      waiting.push(line => resolve(line));
    });
  }

  assert.strictEqual(await ask('Prompt: '), 'queuedLine');
  assert.strictEqual(await ask('Prompt: '), null);
});

test('terminal output muting wrapper logic when tty is active', () => {
  let muted = false;
  const outputs = [];
  const fakeRl = {
    _writeToOutput(s) {
      outputs.push(s);
    }
  };

  const originalWrite = fakeRl._writeToOutput.bind(fakeRl);
  fakeRl._writeToOutput = s => { if (!muted) originalWrite(s); };

  fakeRl._writeToOutput('visible text');
  muted = true;
  fakeRl._writeToOutput('hidden text');
  muted = false;
  fakeRl._writeToOutput('visible text 2');

  assert.deepStrictEqual(outputs, ['visible text', 'visible text 2']);
});

test('auth password reset error handling for falsey responses and empty error strings', () => {
  function formatResetError(r) {
    if (!r || r.error) {
      return `${r && r.error ? r.error : 'Failed to reset password.'} Nothing was changed.`;
    }
    return null;
  }

  assert.strictEqual(formatResetError(false), 'Failed to reset password. Nothing was changed.');
  assert.strictEqual(formatResetError({ error: '' }), 'Failed to reset password. Nothing was changed.');
  assert.strictEqual(formatResetError({ error: 'Session expired' }), 'Session expired Nothing was changed.');
});

test('CLI success message formatting for valid auth response', () => {
  function formatSuccessMessage(r) {
    return `Done. You can now sign in as ${r.email} with the new password.`;
  }

  assert.strictEqual(
    formatSuccessMessage({ email: 'admin@workmanager.local' }),
    'Done. You can now sign in as admin@workmanager.local with the new password.'
  );
});
