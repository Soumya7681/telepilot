# Telepilot: Gemini CLI Support

**Date:** 2026-07-13
**Status:** Design approved, pending spec review

## Goal

Let the existing Telepilot daemon + Telegram bridge pilot a **Gemini CLI**
session in addition to the Claude Code session it drives today. Claude support
stays fully intact; Gemini runs alongside it as a second adapter on the same
daemon.

## Background

Telepilot has two halves:

1. **Daemon** (`daemon/`): a Node process holding a Telegram bot and a small
   HTTP server. It owns all control state (session binding, instruction queue,
   permission prompts, verbose feed, quick-replies) and is almost entirely
   CLI-agnostic. It exposes these HTTP endpoints to the hooks:
   `/session-start`, `/permission`, `/question`, `/tool`, `/turn-ended`,
   `/control`.
2. **Claude Code plugin** (`plugin/telepilot/`): four hook scripts that fire on
   Claude Code events, call the daemon endpoints, and translate the daemon's
   response back into Claude Code's hook output schema. This half is the only
   part coupled to a specific CLI.

The coupling lives entirely in the plugin hooks: they emit Claude Code's exact
hook JSON (`hookSpecificOutput`, `permissionDecision`, `decision: "block"`) and
parse Claude Code's transcript JSONL. Gemini CLI has its own hook system with
different event names and a different output schema, so porting means writing a
second adapter, not swapping config.

## Gemini CLI hook facts (verified from docs)

Gemini CLI supports hooks, and extensions can bundle a `hooks/hooks.json`
matching the `settings.json` hook config format. Relevant events and schemas:

- **SessionStart** — fires on startup / resume / after `/clear`. Input includes
  `session_id`, `transcript_path`, `cwd`.
- **BeforeTool** — fires before a tool runs. Input: `session_id`,
  `transcript_path`, `cwd`, `tool_name`, `tool_input`, etc. Output:
  `{ decision: "allow"|"deny"|"block", reason, continue, systemMessage, ... }`.
  `reason` on a deny is sent back to the model as a tool error. There is **no
  `ask` decision** (Claude's local-prompt fallback has no direct equivalent).
- **AfterTool** — fires after a tool runs. Suitable for the verbose feed.
- **AfterAgent** — fires after the model produces its final response. Input
  includes `prompt`, `prompt_response` (the model's final reply text), and
  `stop_hook_active`. Output `{ decision: "allow"|"deny", reason, continue }`.
  A `deny` with a `reason` re-prompts the agent using `reason` as the new
  prompt. **This is the loop-continue mechanism** — the direct analog of
  Claude's Stop hook `{ decision: "block", reason }`.

Key consequence: `AfterAgent` hands us `prompt_response` directly, so the Gemini
adapter does **not** need to parse a transcript to relay the reply.

## Design

### Shape

Add a second adapter as a Gemini CLI **extension** that talks to the **same**
daemon. The Claude plugin is not touched. The daemon gets a small,
backward-compatible change so it can relay a reply passed in the request body
(Gemini path) instead of always parsing a transcript (Claude path).

```
plugin/
  telepilot/        # existing Claude Code plugin (unchanged)
  geminipilot/      # NEW Gemini CLI extension
    hooks/hooks.json
    scripts/
      lib.js           # daemon HTTP client + shared state read (adapted)
      session-start.js
      stop.js          # AfterAgent handler: the loop heart
      pre-tool.js      # BeforeTool handler: permission gate
      post-tool.js     # AfterTool handler: verbose feed
```

### Event mapping

| Gemini event | script | daemon endpoint | translation |
|---|---|---|---|
| `SessionStart` | `session-start.js` | `/session-start` | forward `session_id`, `cwd`; same as Claude |
| `AfterAgent` | `stop.js` | `/turn-ended` | send `reply_text` = `prompt_response`. Map daemon result: `continue` → `{decision:"deny", reason:<instruction>}`; `wait` → `{decision:"deny", reason:<HEARTBEAT>}`; `stop` → emit nothing |
| `BeforeTool` | `pre-tool.js` | `/permission` | daemon `allow` → `{decision:"allow"}`; daemon `deny` → `{decision:"deny", reason}`; daemon `ask` (released mid-flight) → emit nothing (defer to Gemini's own approval) |
| `AfterTool` | `post-tool.js` | `/tool` | forward `tool_name`, `tool_input` when verbose |

`AskUserQuestion` relay is **out of scope for Gemini v1**: it is a Claude-only
tool with no Gemini equivalent to intercept. The daemon's `/question` endpoint
stays for Claude; the Gemini adapter simply never calls it. Permissions, the
instruction loop, the verbose feed, and quick-replies all still work.

### Daemon changes (backward-compatible)

In `daemon/index.js`, the `/turn-ended` handler currently always resolves the
reply by reading the transcript at `body.transcript_path` with the Claude JSONL
parser. Change it to:

1. If `body.reply_text` is a non-empty string (Gemini path): use it directly as
   the turn reply, applying the same dedup guard (`pilot.lastRelayed`) and
   heartbeat-ack suppression that the transcript path uses. Skip transcript
   reading.
2. Otherwise (Claude path): unchanged — read and parse the transcript.

No other daemon change is required. Session binding, the instruction queue,
permission prompts, `/verbose`, `/manual`, quick-replies, `/control`, the state
file, and the sessions snapshot are all CLI-agnostic and already work for any
adapter that calls the endpoints.

### Loop details (Gemini)

- `stop.js` posts to `/turn-ended` with `{ session_id, cwd, reply_text }` and a
  long timeout matching the daemon long-poll window.
- On `action: "continue"`, emit `{ decision: "deny", reason: instruction }` so
  Gemini re-prompts with the instruction as the new task.
- On `action: "wait"` (idle timeout), emit `{ decision: "deny", reason:
  HEARTBEAT }` with the same heartbeat text pattern the Claude adapter uses; the
  daemon suppresses the resulting idle ack.
- On `action: "stop"` (or daemon unreachable), emit nothing so Gemini stops
  normally. Never trap the session.
- Respect `stop_hook_active` in the `AfterAgent` input to avoid infinite
  re-prompt loops if Gemini flags one.

### State sharing

`lib.js` for the Gemini adapter reads the same shared state file
(`~/.claude/telepilot-state.json` by default, `PILOT_STATE_FILE` override) and
uses the same `shouldContactDaemon` / `isEngagedFor` / `isVerboseFor` gating as
the Claude adapter, so `/begin`, `/stop`, binding, and arming behave identically
across both CLIs. A single daemon binds one session at a time regardless of
which CLI it is; that existing single-binding model is unchanged.

### Environment variable for the extension root

The `hooks/hooks.json` command strings need Gemini CLI's extension-root variable
(the analog of Claude's `${CLAUDE_PLUGIN_ROOT}`). The exact variable name is to
be confirmed against the Gemini CLI extensions reference during implementation;
it does not affect the design.

## Error handling

- **Daemon unreachable** in any Gemini hook → emit nothing / exit 0, so the
  session behaves like an ordinary un-piloted Gemini session (never hangs).
- **Remote control off / not bound to this session** → hooks stay dormant
  (same gating as Claude), no daemon calls.
- **Permission released mid-flight** (daemon returns `ask`) → emit nothing, let
  Gemini's own approval flow handle it.

## Testing

- Unit test the daemon `/turn-ended` `reply_text` branch: given a body with
  `reply_text`, it relays that text (with dedup and heartbeat suppression) and
  does not read a transcript; given no `reply_text`, it falls back to transcript
  parsing (existing behavior). Extend `test/pilot.test.js` style coverage.
- Unit test the Gemini `stop.js` result mapping: `continue`/`wait`/`stop` →
  correct Gemini output JSON (deny+reason / deny+heartbeat / empty).
- Unit test `pre-tool.js` mapping: daemon allow/deny/ask → correct Gemini
  BeforeTool output.
- Manual end-to-end: run the daemon, launch a Gemini CLI session, `/begin` from
  Telegram, send an instruction, confirm the loop continues, a permission prompt
  round-trips, the verbose feed shows tools, and `/done` stops the session.

## Out of scope (v1)

- AskUserQuestion relay for Gemini (no equivalent tool).
- Any change to the Claude plugin behavior.
- Auto-detecting which CLI is running; the single daemon serves whichever
  adapter calls it.

## Documentation

- README gets a short "Gemini CLI" section covering install of the extension and
  the fact that the same daemon and Telegram commands drive it.
