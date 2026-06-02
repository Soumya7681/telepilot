# Claude Pilot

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
- [Telegram commands](#telegram-commands)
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
  │   • Telegram bot (long-polling)            │   • instruction queue
  │   • HTTP bridge on 127.0.0.1:8787          │   • POST /session-start
  └──────────────────────────────────────────┘   • POST /turn-ended (long-poll)
          ▲                         ▲              • POST /tool
   hook POSTs (localhost)           │
          │                         │
  ┌──────────────────────────────────────────┐
  │  claude session + telegram-pilot plugin    │  the real CLI
  │   hooks: SessionStart, Stop, PostToolUse   │
  └──────────────────────────────────────────┘
```

Two processes, talking over localhost:

- **The daemon** (`daemon/index.js`) runs once and stays up. It owns the Telegram
  bot and a tiny HTTP server bound to `127.0.0.1`. The HTTP side is only ever
  called by the plugin's hooks on the same machine.
- **The piloted Claude session** is an ordinary `claude` process with the
  `telegram-pilot` plugin loaded. The plugin registers three lifecycle hooks
  that POST to the daemon at key moments.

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
claude-pilot/
├── daemon/
│   ├── index.js        Telegram bot + HTTP bridge + endpoint routing
│   ├── config.js       env loading and validation (.env via dotenv)
│   ├── pilot.js        instruction queue + long-poll state machine
│   └── transcript.js   pulls Claude's latest reply from the JSONL transcript
├── plugin/telegram-pilot/
│   ├── .claude-plugin/plugin.json   plugin manifest
│   ├── hooks/hooks.json             registers SessionStart, Stop, PostToolUse
│   └── scripts/
│       ├── lib.js              shared: post() to daemon, readStdin()
│       ├── session-start.js    SessionStart hook
│       ├── stop.js             Stop hook (the remote-control loop)
│       └── post-tool.js        PostToolUse hook (optional tool relay)
├── bin/start-session.sh        launches a piloted claude session
├── .claude-plugin/marketplace.json     marketplace entry for the plugin
├── settings.fallback.example.json      hooks for .claude/settings.json (no plugin dir)
├── .env.example
└── package.json
```

## Requirements

- **Node.js** (the daemon and hook scripts are plain Node; developed on Node 24,
  Node 18+ should be fine).
- **Claude Code** CLI installed and on your `PATH`, with hook support.
- A **Telegram bot token** and your numeric **Telegram user ID**.

## Setup

### 1. Install and configure the daemon
```bash
cd claude-pilot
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

### 3. Launch a piloted Claude session
From the project you want Claude to work on:
```bash
/path/to/claude-pilot/bin/start-session.sh
# or point it at a directory:
/path/to/claude-pilot/bin/start-session.sh /home/you/projects/my-app
```
The launcher `cd`s into the working dir and runs:
```bash
claude --plugin-dir <plugin> --dangerously-skip-permissions "<bootstrap prompt>"
```
`--plugin-dir` is the simplest way to load the local plugin for that session.
Your phone should get a "session is live" message within a second or two.

> **Prefer not to use `--plugin-dir`?** Copy the hooks from
> `settings.fallback.example.json` into the project's `.claude/settings.json`,
> replace `ABSOLUTE_PLUGIN_PATH` with the real absolute path to
> `claude-pilot/plugin/telegram-pilot`, then start `claude` normally.

## Telegram commands

From your private chat with the bot:

| You send   | Effect                                                                      |
|------------|-----------------------------------------------------------------------------|
| any text   | Becomes Claude's next instruction; the session continues with it.           |
| `/done`    | Let the session finish and stop at the next turn boundary.                  |
| `/status`  | Show whether a session is active, its `cwd`, and how many instructions are queued. |
| `/start`   | Show usage (alias of `/help`).                                              |
| `/help`    | Show usage.                                                                 |

Notes:
- If you send an instruction while Claude is mid-turn, it is **queued** and
  picked up at the next turn boundary (you get a "📨 Queued" acknowledgement).
- Claude's replies are pushed to you as `🤖 ...` messages after each turn.
  Messages longer than ~4000 characters are split into multiple Telegram messages.

## Configuration

Set in `.env` (loaded via `dotenv`):

| Variable             | Required | Default   | Description                                                      |
|----------------------|----------|-----------|------------------------------------------------------------------|
| `TELEGRAM_BOT_TOKEN` | yes      | -         | Bot token from @BotFather.                                       |
| `ALLOWED_USER_ID`    | yes      | -         | Numeric Telegram user ID allowed to use the bot. Must be an integer. |
| `PILOT_PORT`         | no       | `8787`    | Localhost bridge port. If you change it, also export `PILOT_PORT` in the shell that launches Claude so the hooks reach the right port (the launcher does this for you). |
| `PILOT_POLL_MS`      | no       | `570000`  | How long the daemon parks a turn waiting for you (ms). Must stay safely under the 600s Stop-hook timeout so the daemon always answers first. |
| `PILOT_RELAY_TOOLS`  | no       | `false`   | Relay the name of every tool Claude runs to Telegram (noisy). Set to `true` to enable. |

The daemon exits immediately if `TELEGRAM_BOT_TOKEN` is missing or
`ALLOWED_USER_ID` is not a valid integer.

## The HTTP bridge (internal API)

The daemon listens on `127.0.0.1:<PILOT_PORT>` and only the plugin hooks call it.
All endpoints are `POST` and accept/return JSON.

| Endpoint          | Called by            | Behavior                                                                                      |
|-------------------|----------------------|-----------------------------------------------------------------------------------------------|
| `/session-start`  | `session-start.js`   | Registers the active session (`session_id`, `cwd`) and sends the "session is live" Telegram message. Returns `{ ok: true }`. |
| `/tool`           | `post-tool.js`       | If `PILOT_RELAY_TOOLS=true`, relays `🔧 <tool_name>` to Telegram. Returns `{ ok: true }`.      |
| `/turn-ended`     | `stop.js`            | Relays Claude's newest reply, then long-polls for your next instruction. Returns one of: `{ action: "continue", instruction }`, `{ action: "stop" }`, or `{ action: "wait" }`. |

## The hooks

The plugin registers three hooks in `plugin/telegram-pilot/hooks/hooks.json`.
Each hook reads the event payload from stdin and POSTs to the daemon. All are
best-effort: if the daemon is unreachable they fail open so the session is never
trapped.

- **`SessionStart`** -> `session-start.js`: tells the daemon a piloted session is
  live. Never blocks the session.
- **`Stop`** -> `stop.js` (timeout 600s): the heart of the loop. Reports the
  finished turn, waits for your instruction, and decides whether Claude continues,
  idles, or stops.
- **`PostToolUse`** (matcher `.*`) -> `post-tool.js`: forwards each tool name to the
  daemon, which only relays it when `PILOT_RELAY_TOOLS=true`.

## How continuation actually works

The Stop hook controls whether the session keeps going by what it writes to
stdout, based on the daemon's `action`:

- **`continue`**: the hook prints `{"decision":"block","reason":"<your instruction>"}`.
  For the Stop event, `decision: "block"` tells Claude *not* to stop, and `reason`
  is fed back as its next task.
- **`wait`** (idle timeout): the hook prints the same `block` shape with a
  heartbeat instruction that tells Claude to reply exactly `(idle)` and take no
  action. The daemon suppresses that `(idle)` reply.
- **`stop`** (you sent `/done`) or daemon unreachable: the hook prints nothing
  meaningful and exits, so Claude stops normally.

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
- **Daemon timeout / "stopping" message.** The hook could not reach the daemon
  within its window. Check that the daemon is up and on the expected port.

## Caveats

- **Stop-injection field is version-dependent.** The hook relies on
  `{ decision: "block", reason }` to force continuation. If your Claude Code build
  does not honor that for the Stop event, the loop will not resume. Verify with
  one real session.
- **Idle cost.** While you are idle, the session emits one tiny heartbeat turn per
  `PILOT_POLL_MS` window (~9.5 min by default) to stay controllable. Send `/done`
  when you are finished to stop cleanly.
- **One session at a time.** The instruction queue and session state are not keyed
  by session id; run a single piloted session per daemon for now.
- **Claude only.** Hooks are a Claude Code feature; other agents would need their
  own equivalent.
- **Permissions.** The launcher uses `--dangerously-skip-permissions` so Claude
  runs unattended. Claude shows a one-time "Bypass Permissions" acceptance on the
  first launch in a directory; accept it once at the desk.
- **Transcript parsing is best-effort.** The transcript schema varies slightly by
  version, so `transcript.js` scans from the end for the last assistant message
  and handles both string and array `content`. If a future format changes, the
  relayed reply may be empty even though the loop still works.
- **No automated test suite yet.** There is no `npm test`; behavior has been
  exercised manually. Contributions adding tests for the queue/long-poll state
  machine (`pilot.js`) and transcript parsing (`transcript.js`) are welcome.

## Security

This gives a remote user an autonomous Claude Code agent on your machine with
tools auto-approved. The only access gate is your Telegram user ID, and the
bridge binds to `127.0.0.1` (local only). Keep your bot token secret, treat
`.env` as a credential (it is gitignored), and run the daemon only on a trusted
host.
