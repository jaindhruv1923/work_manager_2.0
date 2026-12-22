# Task board

A personal board that opens by itself when you sign in to Windows, and that you can share with people you approve.
Runs only on this PC (127.0.0.1:4173). No internet, nothing to install beyond Node.

## Quick start
1. Install [Node.js](https://nodejs.org) (version 18 or newer). There are no packages to install.
2. In this folder run `node server.js`, then open <http://127.0.0.1:4173>.
3. The first screen asks you to create the **owner account**. A new board starts with a few sample tasks. Your own data is saved next to the program in `tasks.json` and `auth.json`, which are created for you and are never part of this repository.
4. Optional, Windows only: `start_board.vbs` starts the server hidden and opens the board in its own window. Put a shortcut to it in `shell:startup` to open the board at sign-in.
5. `node tests/security.test.js` runs the security checks against a throwaway copy.

## Sections (the columns)
Four permanent sections, always first, in this order:
1. **To start**
2. **Working on**
3. **Done from my side** (waiting for feedback)
4. **Done** (feedback implemented)

Then any sections **you** create: **+ Section** (top right) or the dashed **Add section** strip. Click the **⋯** in its header to rename, move or delete it.
The chevron in any header folds that section to a slim strip; you can still drop tasks onto it.

## Inside every section: a two-column table
| Task | Person |
|---|---|
| what we are doing (due date and notes appear under the name) | who you are talking to about it |

Add a task from the bottom row of any section: type the task, `Tab`, type the person, `Enter`.

## Using it
- **Round button on the left of a task**: click = move on (hover shows where). In your own sections it means "mark done".
- **Drag and drop** a row to any section, or up/down to reorder.
- Moving a task into *Done from my side* asks whose feedback (skipped if it already has a person; a notice offers "Change").
- **Feedback came in** (on waiting tasks) sends it back to *Working on* with an "Implement feedback" tag; the round button then goes straight to *Done*.
- Click a person's name to change it. The **⋯** on a row: Edit, Move back, Delete (with Undo). Double-click a row also edits.
- **Day by day:** inside every section, tasks sit under a line and a day heading (**Today**, **Yesterday**, then the date), newest day first. A task counts for the day it arrived in that section (added or moved there), so *Done* reads like a daily log. You can still arrange tasks within a day.
- `N` jumps to the add box.

## Trail (faded copies)
When a task moves on, a **faded copy stays behind** in every section it passed through, under **Earlier here**. It shows where the task went next, the date, and a `now in …` tag.
Click a faded copy to jump to the real task. **×** removes one, **Clear all** removes the section's list (both have Undo; the task and its History are untouched).
Copies of finished tasks disappear after 7 days. **Trail: on/off** hides them all. Double-click a task: **History** lists every move.

## Signing in and sharing
The first time you open the board it asks you to **create the owner account** (your name, email, a password of at least 10 characters). After that nobody sees anything until you approve them.
Your sign-in is remembered on this PC for 30 days, so the board opens straight to your tasks at Windows sign-in.

**How someone gets in**
1. They open the board and choose **Request access** (name, email, password).
2. They see only a **"Waiting for approval"** card. No task data is sent to them at all, not even hidden on the page.
3. You see a number on your **Access** button. Open it, check the name and email, and choose **Approve as viewer** or **Approve as editor** (or Decline).
4. Their waiting screen opens by itself within a few seconds.

**Roles**
- **Viewer**: can look at everything except your private tasks. Cannot change anything.
- **Editor**: can add, move, edit and delete the tasks they can see. Cannot see or touch private tasks, make a task private, or change sections and settings.
- **You (owner)**: everything, including the Access panel.

**Just visiting (demo)**: the sign-in screen has a second option, **"Just visiting? Open the demo board"**. It needs no account: the visitor gets a sample name and email (`Sample Visitor`, `visitor@sample.example`) and a **view-only board of made-up tasks**.
It never shows your real tasks (the server does not even read your data for a visitor), a visitor cannot change anything, and visitors never appear in your people list. Your Recent activity notes that someone opened the demo.
From the demo, a visitor can choose **Request access to the real board**. Anyone you want to see the real board has to be approved by you as a viewer or editor.

**Private tasks**: in a task's edit window, tick **Private**. Only you can see it. The server never sends it to anyone else, and names that only appear on private tasks are hidden too.

**In the Access panel you can** change someone between Viewer and Editor, **Block** (signs them out straight away and they get an "Access removed" screen), Unblock, or Remove. **Recent activity** lists sign-ins, requests, approvals and every change an editor made.
Names and emails are typed by whoever asks and are **not verified**, so only approve people you recognise.
Everyone can change their own password (account menu, top right). Folding sections and the Trail switch are a personal setting for viewers and editors, so they never change what you see.

**Forgot your password?** Open a terminal in this folder and run:
```powershell
node reset_owner_password.js
```
It asks for a new password (twice) and signs you out everywhere. Your tasks are not touched. It only works from this PC.

## How it is protected
- Passwords are never stored, only a salted scrypt hash. Sign-in cookies are HttpOnly + SameSite=Strict, and only their hashes are stored.
- Every request is checked on the **server**: signed in, approved, and allowed for the role. Hiding things on the screen is never the protection.
- Wrong guesses lock an email on that device for 15 minutes. Sign-up spam is limited. Cross-site requests and wrong addresses are refused. The page has a strict Content-Security-Policy.
- If `auth.json` is ever damaged, the server refuses to start instead of letting anyone claim the board.
- `node tests/security.test.js` runs 100+ attack checks against a throwaway copy (never your real data).

## Files
| File | What |
|---|---|
| `tasks.json` | **Your tasks.** Saved after every change. An open board notices outside edits within ~15 seconds. |
| `auth.json` | Accounts and sign-ins (password hashes only). Keep it private; it is not downloadable through the web server. |
| `audit.jsonl` | The activity list shown in the Access panel. |
| `backups/` | One copy of `tasks.json` per day, plus a copy from before each big upgrade (`code-before-auth/` holds the previous version of the program). |
| `index.html`, `app.js` | The board page. |
| `server.js`, `store.js`, `auth.js` | The local server: routes, task data and permissions, accounts. |
| `reset_owner_password.js` | Forgot-password tool (see above). |
| `tests/security.test.js` | The security checks. |
| `start_board.vbs` | Starts the server if needed, then opens the board in its own window. |
| `board.log` | Start-up and error log. |

In `tasks.json` each task has a `section` (`todo`, `doing`, `wait`, `done`, or the id of one of your sections), a `person`, a `trail`, and optionally `private: true`.

## Auto-start
A shortcut called **Task Board** sits in your Windows Startup folder (press `Win+R`, type `shell:startup`).
Delete that shortcut to stop it opening at sign-in. A second **Task Board** shortcut on the Desktop opens it by hand.

## Stop the server
```powershell
Get-NetTCPConnection -LocalPort 4173 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess }
```

## Putting it online later (not yet)
Managers can only reach the board if it runs on a server they can reach. **Do not do this until your employer agrees** that task names may live on an outside server.
When that day comes, the checklist is:
1. Create the owner account **on this PC first**, so a stranger can never claim an empty board.
2. Put the server behind your own **HTTPS** reverse proxy (HTTP alone would expose passwords).
3. Start it with `BOARD_BIND` set to the address the proxy uses, `BOARD_HOSTS=board.yourdomain.com`, and `BOARD_TRUST_PROXY=1` (this also makes the sign-in cookie `Secure`).
4. Keep `tasks.json`, `auth.json` and `backups/` on a disk that is backed up, and keep the machine updated.
5. Run `node tests/security.test.js` again, and try the whole sign-in flow with a test account.
Until then the server listens on 127.0.0.1 only, which nobody else on the network can reach.
