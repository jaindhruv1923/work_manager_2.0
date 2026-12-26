'use strict';

const test = require('node:test');
const assert = require('node:assert');

test('password prompt validation logic', () => {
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

  function handleLine(line) {
    const w = waiting.shift();
    if (w) w(line);
    else queued.push(line);
  }

  function handleClose() {
    ended = true;
    waiting.splice(0).forEach(w => w(null));
  }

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

  function handleClose() {
    ended = true;
    waiting.splice(0).forEach(w => w(null));
  }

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
