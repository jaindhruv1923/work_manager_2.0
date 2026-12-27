'use strict';
// Forgot the owner password? Run this on the PC where the board lives:
//     node reset_owner_password.js
// It asks for a new password and signs the owner out everywhere. Your tasks are not touched.
// It works because only someone who can already read this folder can run it.

const readline = require('readline');
const createAuth = require('./auth');

const dataDir = process.env.BOARD_DATA_DIR || __dirname;
const auth = createAuth(dataDir, () => {});
const tty = !!process.stdin.isTTY;

// One reader for the whole run, so it also works when the answers are piped in.
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
const queued = [], waiting = [];
let ended = false, muted = false;
rl.on('line', line => { const w = waiting.shift(); if (w) w(line); else queued.push(line); });
rl.on('close', () => { ended = true; waiting.splice(0).forEach(w => w(null)); });
if (tty) { const write = rl._writeToOutput.bind(rl); rl._writeToOutput = s => { if (!muted) write(s); }; }   // do not show the password while typing

/**
 * Prompts the user with a question and returns their input as a Promise.
 * Handles terminal output muting for secure password entry and supports piped input.
 * 
 * @param {string} question - The prompt string to display to the user.
 * @returns {Promise<string|null>} A promise resolving to the user input line, or null if the input stream ended.
 */
function ask(question) {
  return new Promise(resolve => {
    process.stdout.write(question);
    if (queued.length > 0) return resolve(queued.shift());
    if (ended) return resolve(null);
    muted = tty;
    waiting.push(line => { muted = false; if (tty) process.stdout.write('\n'); resolve(line); });
  });
}

(async () => {
  try {
    console.log('Reset the owner password for the board in: ' + dataDir);
    const a = await ask('New password (at least 10 characters): ');
    const b = a === null ? null : await ask('Type it again: ');
    rl.close();
    if (a === null || b === null) { console.error('\nNo password was entered. Nothing was changed.'); process.exit(1); }
    if (a !== b) { console.error('The two passwords are not the same. Nothing was changed.'); process.exit(1); }
    const r = await auth.resetOwnerPassword(a);
    if (!r || r.error) { console.error((r && r.error ? r.error : 'Failed to reset password.') + ' Nothing was changed.'); process.exit(1); }
    console.log(`Done. You can now sign in as ${r.email} with the new password.`);
    process.exit(0);
  } catch (err) {
    console.error((err && err.message ? err.message : String(err)) + ' Nothing was changed.');
    process.exit(1);
  }
})();
