# Telepilot

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Drive a **live Claude Code session** from Telegram using Claude Code's own
lifecycle **hooks** - no PTY, no tmux, no screen-scraping. You start a normal
`claude` session at your desk; its hooks phone home to a small local daemon, and
your phone becomes the source of its next instructions.

This is the "hook-based plugin" design: the real CLI keeps running, and at the
end of every turn a `Stop` hook parks the session and asks you (via Telegram)
what to do next. When you reply, the hook feeds your message back as Claude's
next task, so the *same* session keeps going under your remote control.

---

## Table of contents
- [How it works](#how-it-works)
- [The control loop](#the-control-loop)
- [Repository layout](#repository-layout)
- [Requirements](#requirements)
- [Setup](#setup)
- [Starting and stopping remote control](#starting-and-stopping-remote-control)
- [Telegram commands](#telegram-commands)
- [Desk co-pilot (`bin/pilot`)](#desk-co-pilot-binpilot)
- [Configuration](#configuration)
- [The HTTP bridge](#the-http-bridge-internal-api)
- [The hooks](#the-hooks)
- [How continuation actually works](#how-continuation-actually-works)
- [Troubleshooting](#troubleshooting)
- [Caveats](#caveats)
- [Security](#security)

---

## How it works

```
   Your phone (Telegram)
          │  instructions ↓        ↑ Claude's replies
          ▼                        │
  ┌──────────────────────────────────────────┐
  │  Pilot daemon (daemon/index.js)            │  one process, started once
  │   • Telegram bot (long-polling)            │   • instruction queue + state
  │   • HTTP bridge on 127.0.0.1:8787          │   • /session-start /turn-ended
  └──────────────────────────────────────────┘   • /permission /question /tool
          ▲                         ▲              • /control (desk co-pilot)
   hook POSTs (localhost)           │
          │                         │
  ┌──────────────────────────────────────────┐
  │  claude session + telepilot plugin         │  the real CLI
  │   hooks: SessionStart PreToolUse Stop      │
  │          PostToolUse                       │
  └──────────────────────────────────────────┘
```

Two processes, talking over localhost:

- **The daemon** (`daemon/index.js`) runs once and stays up. It owns the Telegram
  bot and a tiny HTTP server bound to `127.0.0.1`. The HTTP side is only ever
  called by the plugin's hooks on the same machine.
- **The piloted Claude session** is an ordinary `claude` process with the
  `telepilot` plugin loaded. The plugin registers four lifecycle hooks
  (`SessionStart`, `PreToolUse`, `Stop`, `PostToolUse`) that POST to the daemon
  at key moments.

There is no shared memory and no terminal scraping. The only coupling is the
localhost HTTP bridge plus the JSONL transcript file that Claude Code already
writes, which the daemon reads to recover Claude's latest reply.

## The control loop

1. You start the daemon once. It runs the Telegram bot and the localhost HTTP bridge.
2. You launch a piloted `claude` session. The launcher passes a bootstrap prompt
   so the first turn runs immediately and the loop engages without you typing anything.
3. **`SessionStart`** hook fires -> `POST /session-start` -> daemon messages you on
   Telegram: "Claude session is live."
4. Claude finishes a turn -> **`Stop`** hook fires -> `POST /turn-ended`:
   - The daemon reads the transcript, extracts Claude's newest assistant message,
     and relays it to your phone as a `🤖 ...` message.
   - The daemon then **long-polls** (holds the request open) waiting for your
     next instruction.
5. You send an instruction from Telegram. The daemon resolves the parked request
   with your text, and the Stop hook emits a `decision: "block"` continuation so
   Claude **does not stop** and instead runs your instruction as its next task.
6. Repeat. This is the loop that gives you continuous remote control of one live
   session.
7. Send `/done` to let the session stop normally at the next turn boundary.

When you are idle past the long-poll window, the daemon returns a `wait` action
and the hook emits a cheap **heartbeat** instruction (Claude just replies
`(idle)`). This keeps the session alive and controllable without spamming your
chat - the daemon suppresses the `(idle)` reply so it never reaches Telegram.

## Repository layout

```
telepilot/
├── daemon/
│   ├── index.js        Telegram bot + HTTP bridge + endpoint routing
│   ├── config.js       env loading and validation (.env via dotenv)
│   ├── pilot.js        instruction queue + long-poll state machine
│   └── transcript.js   pulls Claude's latest reply from the JSONL transcript
├── plugin/telepilot/
│   ├── .claude-plugin/plugin.json   plugin manifest
│   ├── hooks/hooks.json             registers SessionStart, PreToolUse, Stop, PostToolUse
│   ├── commands/start-remote.md     /start-remote command (force a turn to engage)
│   └── scripts/
│       ├── lib.js              shared: post() to daemon, readStdin(), state checks
│       ├── session-start.js    SessionStart hook
│       ├── pre-tool.js         PreToolUse hook (permission + question gate)
│       ├── stop.js             Stop hook (the remote-control loop)
│       └── post-tool.js        PostToolUse hook (live tool feed, /verbose)
├── bin/start-session.sh        launches a piloted claude session
├── bin/pilot                   desk co-pilot CLI (drive the session from the terminal)
├── .claude-plugin/marketplace.json     marketplace entry for the plugin
├── settings.fallback.example.json      hooks for .claude/settings.json (no plugin dir)
├── Dockerfile                          containerized daemon image
├── docker-compose.yml                  runs the daemon (cross-platform)
├── .dockerignore
├── .env.example
└── package.json
```

## Requirements

- **Node.js** (the daemon and hook scripts are plain Node; developed on Node 24,
  Node 18+ should be fine). The hook scripts always run on the host under Node;
  the daemon can run either under Node or in Docker (see [Setup](#setup)).
- **Claude Code** CLI installed and on your `PATH`, with hook support.
- A **Telegram bot token** and your numeric **Telegram user ID**.

## Setup

### 1. Install and configure the daemon
```bash
cd telepilot
npm install
cp .env.example .env      # then fill in TELEGRAM_BOT_TOKEN and ALLOWED_USER_ID
```
Get a token from [@BotFather](https://t.me/BotFather) and your numeric user ID
from [@userinfobot](https://t.me/userinfobot). `ALLOWED_USER_ID` locks the bot to
exactly one Telegram account; messages from anyone else are rejected.

### 2. Start the daemon
```bash
npm start
```
Leave it running. On startup it prints the restricted user ID, the bridge
address (default `127.0.0.1:8787`), the long-poll window, and whether tool
relaying is on.

#### Or run the daemon in Docker (any OS)

A `Dockerfile` and `docker-compose.yml` are included so you can run the daemon
without a local Node install. This works the same on Linux, macOS, and Windows
(Docker Desktop):
```bash
cp .env.example .env      # fill in TELEGRAM_BOT_TOKEN and ALLOWED_USER_ID first
docker compose up -d --build
docker compose logs -f    # should show "Bridge listening on http://0.0.0.0:8787"
```
How it stays both portable and local-only:
- Inside the container the daemon binds `0.0.0.0` (via `PILOT_BIND`), but the
  port is published **only to the host's loopback** (`127.0.0.1:8787:8787`), so
  the bridge is never exposed to your network.
- The host's `~/.claude` is mounted into the container, so the daemon and the
  host-side plugin hooks share the same `telepilot-state.json` on/off file,
  the `telepilot-sessions.json` restart snapshot, and the session transcript
  files. The hooks send host-absolute transcript paths; when the daemon runs in
  Docker it remaps them onto its own home (`/root/.claude`) so the mounted files
  resolve. This is what lets turn replies relay correctly from inside a container.

The daemon and your piloted `claude` session must run on the **same machine**:
the hooks POST to `127.0.0.1:8787` and read that shared state file. Manage the
container with `docker compose down`, `docker compose restart`, and rebuild after
code changes with `docker compose up -d --build`.

### 3. Install the telepilot plugin
The piloted session needs the `telepilot` plugin loaded so its lifecycle
hooks fire. Install it once at user scope from this repo's marketplace. In any
`claude` session, run:
```
/plugin marketplace add /path/to/telepilot
/plugin install telepilot@telepilot
```
`/plugin marketplace add` points Claude Code at this repo's
`.claude-plugin/marketplace.json`; `/plugin install` then loads the plugin for
all your sessions (it stays dormant until you start remote control, so ordinary
sessions are unaffected). You can confirm it's loaded with `/plugin`.

> **Prefer not to install the plugin?** Skip this step and use the fallback
> hooks instead: copy the hooks from `settings.fallback.example.json` into the
> project's `.claude/settings.json`, replace `ABSOLUTE_PLUGIN_PATH` with the
> real absolute path to `telepilot/plugin/telepilot`, then start
> `claude` normally.

### 4. Launch a piloted Claude session
From the project you want Claude to work on:
```bash
/path/to/telepilot/bin/start-session.sh
# or point it at a directory:
/path/to/telepilot/bin/start-session.sh /home/you/projects/my-app
```
The launcher sets `PILOT_AUTOSTART=1` (so this session begins under remote
control), `cd`s into the working dir, and runs `claude` with a bootstrap prompt
that forces the first turn:
```bash
PILOT_AUTOSTART=1 claude "<bootstrap prompt>"
```
It does **not** pass `--dangerously-skip-permissions`: the `PreToolUse` hook
routes every permission request to Telegram for approval instead. Because the
`telepilot` plugin was installed at user scope in step 3, no `--plugin-dir`
is needed. Your phone should get a "session is live" message within a second or
two.

## Gemini CLI Support

Telepilot also supports driving the **Gemini CLI** alongside Claude Code! The single daemon and Telegram commands drive both CLIs seamlessly.

To use Telepilot with the Gemini CLI:
1. Ensure the daemon is running (`npm start` or Docker).
2. Install the `geminipilot` extension for the Gemini CLI by pointing it to the extension directory:
   ```bash
   # Install the extension into your Gemini CLI (adjust absolute path as needed)
   gemini extension install /path/to/telepilot/plugin/geminipilot
   ```
3. Start a Gemini CLI session normally. When you send `/begin` from Telegram, tap **🔵 Gemini CLI** in the picker and Telepilot adopts the next Gemini turn - drive it exactly like Claude Code!

Because a single daemon can see both a Claude Code and a Gemini CLI session at once, `/begin` always asks **which CLI to control** (🟣 Claude Code / 🔵 Gemini CLI). Adoption is scoped to the type you pick, so a Claude turn never grabs an arm meant for Gemini (or vice versa). `/status` shows the bound session's CLI.

*(Note: `AskUserQuestion` relay is currently a Claude-only feature and is out of scope for Gemini).*

## Starting and stopping remote control

**Just want to get going?** The happy path is:

1. Start the daemon at your desk: `npm start`.
2. Launch a piloted session from your project: `/path/to/telepilot/bin/start-session.sh`.
3. Watch for the "session is live" message on Telegram, then send an instruction.
4. Send `/done` when you're finished to let the session stop cleanly.

That's it - the rest of this section covers adopting a session you *didn't*
launch piloted (for example one already open at the desk), which is only needed
in that case.

**Remote control is off by default and never engages on its own.** Ordinary
`claude` sessions run exactly as normal - the plugin hooks stay dormant (they
make no daemon calls and show no prompts) until you explicitly start control.

There are two ways to start it:

- **Launch a piloted session:** run `./bin/start-session.sh` from the project you
  want Claude to work on. The launcher sets `PILOT_AUTOSTART=1`, so that session
  begins under remote control.
- **Start an already-running session from your phone:** send `/begin` on Telegram,
  then run `/start-remote` in the session you want at the desk (or just give Claude
  one more turn). `/begin` *arms* remote control, so the next session to take a turn
  is adopted - even one the daemon never saw at launch (for example a session you
  started before the daemon, or one still running after a daemon restart).
  `/start-remote` simply forces that turn so the adoption happens immediately, and
  it binds whichever session you run it in (handy when several are open).

To stop control at any time, send `/stop` on Telegram. Questions and permissions
go back to the desk and the session stops at the next turn. Send `/begin` to start
again.

## Telegram commands

From your private chat with the bot:

| You send   | Effect                                                                      |
|------------|-----------------------------------------------------------------------------|
| any text   | Becomes Claude's next instruction; the session continues with it. While a question is awaiting your reply, the text is that question's answer instead. |
| `/begin`   | Start remote control (alias: `/resume`). Arms control and binds the most recent session; the next session to take a turn is adopted. Run `/start-remote` at the desk to engage an already-running session now. |
| `/stop`    | Stop remote control: questions and permissions go back to the desk, and the session stops at the next turn. |
| `/done`    | Let the session finish and stop at the next turn boundary.                  |
| `/now <instruction>` | Interrupt the running turn and redirect Claude to this now, instead of queueing it. Takes effect at Claude's next tool call (the `PreToolUse` checkpoint), or at the turn boundary if the turn runs no more tools. A queued instruction can also be promoted to an interrupt with its "⏸ Run now" button. |
| `/clear`   | Drop all queued-but-not-yet-run instructions (alias: `/clearqueue`). The current turn and any pending question/permission are untouched. |
| `/status`  | Show whether control is on, the `cwd`, queued instructions, how long since the last turn, and whether a question is pending. |
| `/ping`    | Check the daemon is alive (reports uptime, control state, last turn). No reply means the bridge is down. |
| `/verbose` | Toggle a live feed of each tool Claude runs during a turn (off by default). |
| `/manual`  | Stop auto-approving: undo any "Allow all &lt;Tool&gt;" choices so permissions are asked again. |
| `/start`   | Show usage (alias of `/help`).                                              |
| `/help`    | Show usage.                                                                 |

Notes:
- **Every question Claude raises is routed to Telegram.** Tool permissions arrive
  as **Approve / Deny** buttons, plus an **✅ Allow all &lt;Tool&gt;** button that
  approves this call and auto-approves every later call of that tool for the
  session - the equivalent of the desk's "Yes, allow all edits during this
  session", so you aren't asked for each edit. Send **`/manual`** to undo it.
  Multiple-choice `AskUserQuestion` prompts arrive
  with **one button per option** (multi-question prompts are asked one at a time);
  you can tap an option or **type your own answer** as the free-text / "Other"
  choice. Your answer is fed straight back to Claude, so nothing ever waits at the
  desk.
- **Quick-reply shortcuts.** Every turn reply carries tappable buttons -
  **▶️ Continue**, **🧪 Run tests**, **📝 Show diff**, **💾 Commit**, **✅ Done** -
  so you can drive the session from your phone without typing. Tapping one sends
  that instruction (or, for Done, stops at the next turn); the buttons are then
  cleared so a shortcut can't fire twice.
- **Live progress, not a silent wait.** When Claude picks up your instruction you
  get a **▶️ Working on it…** message (with a short preview of the instruction)
  and a Telegram **typing…** cue that stays on until the turn finishes - so you
  can tell Claude is actually running rather than parked. An instruction sent
  while Claude is mid-turn is **queued** instead (you get a "📨 Queued (#N)"
  acknowledgement) and picked up at the next turn boundary.
- Claude's replies are pushed to you as `🤖 ...` messages after each turn.
  Messages longer than ~4000 characters are split into multiple Telegram messages
  (the quick-reply buttons ride on the final chunk).

## Desk co-pilot (`bin/pilot`)

You can drive the same live session from the terminal while a phone is also
connected - control from both sides. The `bin/pilot` CLI talks to the daemon over
the local bridge and mirrors the Telegram commands; every action it sends is
echoed to Telegram (as `🖥 Desk …`) so the two views stay in sync.

```bash
./bin/pilot "refactor the auth module"   # send an instruction
./bin/pilot now "stop and run the tests" # interrupt the running turn
./bin/pilot done                         # stop after the current turn
./bin/pilot stop | begin | clear         # release / start / clear the queue
./bin/pilot status | ping                # inspect state / liveness
```

It reads `PILOT_PORT` (default 8787) to find the daemon.

> Note: while remote control is engaged, tool permissions and `AskUserQuestion`
> prompts are still routed to **Telegram** (they are not simultaneously answerable
> at the desk - a single `PreToolUse` decision can't both open the local picker and
> wait on Telegram). The co-pilot CLI covers sending instructions and interrupts
> and steering the loop from the keyboard.

## Configuration

Set in `.env` (loaded via `dotenv`):

| Variable             | Required | Default   | Description                                                      |
|----------------------|----------|-----------|------------------------------------------------------------------|
| `TELEGRAM_BOT_TOKEN` | yes      | -         | Bot token from @BotFather.                                       |
| `ALLOWED_USER_ID`    | yes      | -         | Numeric Telegram user ID allowed to use the bot. Must be an integer. |
| `PILOT_PORT`         | no       | `8787`    | Localhost bridge port. If you change it, also export `PILOT_PORT` in the shell that launches Claude so the hooks reach the right port (the launcher does this for you). |
| `PILOT_BIND`         | no       | `127.0.0.1` | Address the bridge binds to. Leave as loopback for native runs. Docker sets this to `0.0.0.0` so the published (loopback-only) port can reach it. |
| `PILOT_POLL_MS`      | no       | `570000`  | How long the daemon parks a turn waiting for you (ms). Must stay safely under the 600s Stop-hook timeout so the daemon always answers first. |
| `PILOT_PERM_POLL_MS` | no       | `595000`  | How long a permission / question prompt waits for your tap before timing out (ms). Stays under the 600s `PreToolUse` hook timeout; on timeout a permission is denied. |
| `PILOT_RELAY_TOOLS`  | no       | `false`   | Initial state of the live progress feed (each tool relayed to Telegram, noisy). Toggle at runtime with `/verbose`; that choice is remembered. |
| `PILOT_STATE_FILE`   | no       | `~/.claude/telepilot-state.json` | Path to the shared on/off state file the hooks read. Must match what the hooks compute, so override only if the daemon runs under a different home. |
| `PILOT_SESSIONS_FILE`| no       | `~/.claude/telepilot-sessions.json` | Path to the daemon's restart snapshot (known sessions + engagement). Daemon-only. |

The daemon exits immediately if `TELEGRAM_BOT_TOKEN` is missing or
`ALLOWED_USER_ID` is not a valid integer.

## The HTTP bridge (internal API)

The daemon listens on `127.0.0.1:<PILOT_PORT>` and only the plugin hooks call it.
All endpoints are `POST` and accept/return JSON.

| Endpoint          | Called by            | Behavior                                                                                      |
|-------------------|----------------------|-----------------------------------------------------------------------------------------------|
| `/session-start`  | `session-start.js`   | Registers the active session (`session_id`, `cwd`), adopts it if armed, and sends the "session is live" Telegram message when it becomes the piloted one. Returns `{ ok: true }`. |
| `/permission`     | `pre-tool.js`        | Sends an Approve / Deny / Allow-all prompt for a tool and waits for your tap. Auto-approves if the tool is on allow-all; denies-and-redirects if `/now` was sent. Returns `{ decision, reason }`. |
| `/question`       | `pre-tool.js`        | Presents an `AskUserQuestion` (one button per option, or typed answer) and returns your answer, fed back to Claude. Returns `{ answer }` or `{ disengaged }`. |
| `/tool`           | `post-tool.js`       | When the live feed (`/verbose`) is on, relays a one-line summary of the tool (e.g. `💻 npm test`, `📝 Edit src/app.js`) to Telegram. Returns `{ ok: true }`. |
| `/turn-ended`     | `stop.js`            | Relays Claude's newest reply, then long-polls for your next instruction. Returns one of: `{ action: "continue", instruction }`, `{ action: "stop" }`, or `{ action: "wait" }`. |
| `/control`        | `bin/pilot` (desk)   | Applies a desk command (`instruct`, `now`, `begin`, `stop`, `done`, `clear`, `status`, `ping`) and echoes it to Telegram. Returns `{ ok, message }`. |

## The hooks

The plugin registers four hooks in `plugin/telepilot/hooks/hooks.json`.
Each hook reads the event payload from stdin and POSTs to the daemon. All are
best-effort: if the daemon is unreachable they fail open so the session is never
trapped.

**Off by default, and scoped to one session.** Every hook first reads the shared
state file (`~/.claude/telepilot-state.json`), which records whether control
is `engaged`, the `sessionId` it is **bound** to, and whether it is `armed`. The
`Stop` hook contacts the daemon when its session is the bound one *or* when control
is `armed` (so an un-bound session can announce itself and be adopted); other hooks
engage only for the bound session. So even with the plugin installed user-wide,
only the activated session is piloted - every other Claude CLI on the machine exits
the hooks immediately and behaves completely normally. The daemon writes this file
whenever you start (`/begin`) or stop (`/stop`) control, or launch a piloted session.

A session becomes the bound one when it is launched piloted (`PILOT_AUTOSTART=1`),
or when you send `/begin`. `/begin` arms control and binds the most recently seen
session if one is known; while armed, the next session to take a turn is adopted,
which is how an already-running session (or one running after a daemon restart) is
picked up. The daemon also persists what it knows to
`~/.claude/telepilot-sessions.json` and reloads it on startup, so a restart
resumes instead of forgetting every session.

- **`PreToolUse`** (matcher `.*`) -> `pre-tool.js` (timeout 600s): the question
  gate. While control is on, it routes `AskUserQuestion` to Telegram as option
  buttons (or a typed answer) and every other tool to an Approve / Deny prompt.
  While off, it does nothing and Claude's normal local prompts apply.
- **`SessionStart`** -> `session-start.js`: tells the daemon a session started and
  whether it was launched piloted (`PILOT_AUTOSTART=1`). Never blocks the session.
- **`Stop`** -> `stop.js` (timeout 600s): the heart of the loop. While control is
  on, it reports the finished turn, waits for your instruction, and decides whether
  Claude continues, idles, or stops. While off, Claude just stops normally.
- **`PostToolUse`** (matcher `.*`) -> `post-tool.js`: when the live feed is on
  (`/verbose`, or `PILOT_RELAY_TOOLS=true` initially), forwards each tool and its
  input to the daemon, which relays a one-line summary to Telegram. Otherwise it
  does nothing.

## How continuation actually works

The Stop hook controls whether the session keeps going by what it writes to
stdout, based on the daemon's `action`:

- **`continue`**: the hook prints `{"decision":"block","reason":"<your instruction>"}`.
  For the Stop event, `decision: "block"` tells Claude *not* to stop, and `reason`
  is fed back as its next task.
- **`wait`** (idle timeout): the hook prints the same `block` shape with a
  heartbeat instruction that tells Claude to reply exactly `(idle)` and take no
  action. The daemon suppresses that `(idle)` reply.
- **`stop`** (you sent `/done` or `/stop`), remote control off, or daemon
  unreachable: the hook prints nothing and exits, so Claude stops normally. When
  control is off, the hook short-circuits on the shared state file and never even
  contacts the daemon.

> **Important - schema note.** The Stop event's only valid continuation shape is
> `{ decision: "block", reason }`. Do **not** add a `hookSpecificOutput` block to
> the Stop hook output: the Stop event has no `hookSpecificOutput` variant and
> including one fails hook schema validation. This is called out directly in
> `stop.js`.

## Troubleshooting

- **No "session is live" message.** The daemon was not running when you launched
  Claude, or `PILOT_PORT` differs between the two. Start `npm start` first, and
  make sure the launching shell uses the same `PILOT_PORT`.
- **"⛔ Unauthorized access."** The Telegram account messaging the bot does not
  match `ALLOWED_USER_ID`. Re-check your numeric ID from @userinfobot.
- **The loop will not resume after you reply.** Confirm your Claude Code build
  honors `{ decision: "block", reason }` for the Stop event. Verify with one real
  session.
- **The session keeps idling / heartbeating.** That is expected while you are away.
  Send `/done` to stop cleanly.
- **Daemon timeout.** The hook could not reach the daemon within its window.
  Check that the daemon is up and on the expected port.
- **Repeated "daemon unreachable" permission prompts.** Remote control is on (the
  state file says engaged) but the daemon is down, so the gate falls back to a
  safe local `ask`. Either start the daemon (`npm start`) or send `/stop` (or
  delete `~/.claude/telepilot-state.json`) to turn control off. With control
  off, the hooks are silent and never prompt.

## Caveats

- **Stop-injection field is version-dependent.** The hook relies on
  `{ decision: "block", reason }` to force continuation. If your Claude Code build
  does not honor that for the Stop event, the loop will not resume. Verify with
  one real session.
- **Idle cost.** While you are idle, the session emits one tiny heartbeat turn per
  `PILOT_POLL_MS` window (~9.5 min by default) to stay controllable. Send `/done`
  when you are finished to stop cleanly.
- **One piloted session at a time.** Remote control is bound to a single
  `sessionId`, so only that session is piloted and other CLI sessions are left
  alone. The instruction queue and turn state, however, are not multiplexed
  across sessions, so the daemon drives one bound session at a time; `/begin` or
  a new piloted launch re-binds to a different session rather than running two at
  once.
- **Claude only.** Hooks are a Claude Code feature; other agents would need their
  own equivalent.
- **Permissions go to Telegram, not skipped.** The launcher does *not* pass
  `--dangerously-skip-permissions`; while control is on, every tool permission is
  routed to your phone as Approve / Deny (with an optional "Allow all &lt;Tool&gt;"
  to stop being asked per call). Tapping Allow-all does run that tool unattended
  from then on for the session, until `/manual` or `/stop`.
- **Transcript parsing is best-effort.** The schema varies slightly by version,
  so `transcript.js` scans from the end for the last assistant message and handles
  both string and array `content`. If a turn ends with no assistant text, nothing
  is relayed for it. When the daemon runs in Docker it remaps the host transcript
  path onto its own home so the mounted file resolves.
- **Test coverage is partial.** `npm test` (Node's built-in runner) covers the
  queue/long-poll state machine (`pilot.js`) and transcript parsing
  (`transcript.js`). The Telegram bot and HTTP bridge in `index.js` are still
  exercised manually; contributions extending coverage there are welcome.

## Security

This gives a remote user an autonomous Claude Code agent on your machine. While
control is on, tool permissions are routed to Telegram for Approve / Deny (you
can opt into "Allow all &lt;Tool&gt;" per session, which then runs that tool
unattended until `/manual` or `/stop`). The only access gate is your Telegram
user ID, and the bridge is local only - it binds to `127.0.0.1` natively, and
under Docker it
binds `0.0.0.0` inside the container but publishes the port only to the host's
loopback, so it is never exposed to the network either way. Keep your bot token
secret, treat `.env` as a credential (it is gitignored), and run the daemon only
on a trusted host.

For the full threat model and how to report a vulnerability, see
[SECURITY.md](SECURITY.md). **Please report security issues privately, not as
public GitHub issues.**

## Contributing

Contributions are welcome - bug reports, docs, tests, and features. See
[CONTRIBUTING.md](CONTRIBUTING.md) for local setup, how to run the tests
(`npm test`), and the pull-request checklist. By participating you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## License

Released under the [MIT License](LICENSE).
