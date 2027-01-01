'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const createAuth = require('../auth.js');

describe('Auth Module', () => {
  let tempDir;
  let auth;
  let logs;

  const getSetupCode = () => {
    if (!tempDir) return '';
    const setupPath = path.join(tempDir, 'setup-code.txt');
    return fs.existsSync(setupPath) ? fs.readFileSync(setupPath, 'utf8').trim() : '';
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
    logs = [];
    auth = createAuth(tempDir, (msg) => logs.push(msg));
  });

  afterEach(() => {
    try {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {}
  });

  it('should report no owner initially and allow setup', async () => {
    assert.strictEqual(auth.hasOwner(), false);
    assert.strictEqual(auth.pendingCount(), 0);

    const code = getSetupCode();

    const result = await auth.setupOwner(
      { name: 'Test Owner', email: 'owner@example.com', password: 'securepassword123', code },
      { local: false, ip: '127.0.0.1' }
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(auth.hasOwner(), true);
    assert.strictEqual(auth.ownerName(), 'Test Owner');
  });

  it('should fail setup with incorrect setup code', async () => {
    const result = await auth.setupOwner(
      { name: 'Test Owner', email: 'owner@example.com', password: 'securepassword123', code: 'wrongcode' },
      { local: false, ip: '127.0.0.1' }
    );

    assert.strictEqual(result.error, 'That setup code is not right.');
    assert.strictEqual(result.code, 403);
  });

  it('should allow signup after setup', async () => {
    const code = getSetupCode();
    await auth.setupOwner(
      { name: 'Test Owner', email: 'owner@example.com', password: 'securepassword123', code },
      { local: true, ip: '127.0.0.1' }
    );

    const signupResult = await auth.signup(
      { name: 'Test Viewer', email: 'viewer@example.com', password: 'anothersecurepassword123' },
      { ip: '127.0.0.2' }
    );

    assert.strictEqual(signupResult.ok, true);
    assert.strictEqual(auth.pendingCount(), 1);
  });

  it('should reject signup with invalid email format', async () => {
    const code = getSetupCode();
    await auth.setupOwner(
      { name: 'Test Owner', email: 'owner@example.com', password: 'securepassword123', code },
      { local: true, ip: '127.0.0.1' }
    );

    const signupResult = await auth.signup(
      { name: 'Test Viewer', email: 'not-an-email', password: 'anothersecurepassword123' },
      { ip: '127.0.0.2' }
    );

    assert.strictEqual(signupResult.ok, undefined);
    assert.strictEqual(signupResult.code, 400);
    assert.strictEqual(signupResult.error, 'Please enter a valid email address.');
  });

  it('should fail login with wrong password', async () => {
    const code = getSetupCode();
    await auth.setupOwner(
      { name: 'Test Owner', email: 'owner@example.com', password: 'securepassword123', code },
      { local: true, ip: '127.0.0.1' }
    );

    const loginResult = await auth.login(
      { email: 'owner@example.com', password: 'wrongpassword' },
      { ip: '127.0.0.1' }
    );

    assert.strictEqual(loginResult.ok, undefined);
    assert.strictEqual(loginResult.code, 401);
    assert.strictEqual(loginResult.error, 'Wrong email or password.');
  });
});
