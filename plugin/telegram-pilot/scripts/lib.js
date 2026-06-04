const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PILOT_PORT || 8787;

// Shared on/off state. The daemon writes this file when remote control is
// started or stopped; the hooks read it to decide whether to engage at all.
// Anchored in the home dir (not tmpdir, which differs between sandboxed
// processes) so the daemon and the hooks always agree. Override with
// PILOT_STATE_FILE if you run the daemon under a different user/home.
const STATE_FILE = process.env.PILOT_STATE_FILE ||
  path.join(os.homedir(), '.claude', 'telegram-pilot-state.json');

// Read the shared state file: { engaged, sessionId }. Returns {} when missing
// or unreadable, so the hooks stay dormant by default.
function pilotState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

// Is remote control on AND bound to *this* session? Control is scoped to a
// single session id, so only the activated session is piloted - every other
// Claude CLI on this machine (same plugin, same daemon) stays dormant and
// behaves normally. Defaults to false when the file is missing/unreadable or
// the session id does not match.
function isEngagedFor(sessionId) {
  const s = pilotState();
  return s.engaged === true && !!sessionId && s.sessionId === sessionId;
}

// Should this session contact the daemon at its turn boundary? True when it is
// the bound session (the normal control loop) OR when remote control is armed
// but not yet bound - so an already-running session can announce itself and be
// adopted (this is the path /start-remote relies on). When neither holds, the
// hook stays silent and the session behaves like an ordinary, un-piloted one.
function shouldContactDaemon(sessionId) {
  const s = pilotState();
  if (s.armed === true) return true;
  return s.engaged === true && !!sessionId && s.sessionId === sessionId;
}

// Is the live progress feed (/verbose) on for this bound session? Used by the
// PostToolUse hook to decide whether relaying each tool is worth a daemon call.
function isVerboseFor(sessionId) {
  const s = pilotState();
  return s.verbose === true && s.engaged === true && !!sessionId && s.sessionId === sessionId;
}

// POST JSON to the local pilot daemon. Resolves with the parsed JSON response,
// or rejects on network/timeout error. timeoutMs must exceed the daemon's
// long-poll window so the daemon answers before we give up.
function post(path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }
      },
      (res) => {
        let out = '';
        res.on('data', (c) => { out += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(out || '{}')); } catch (_) { resolve({}); }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs || 595000, () => req.destroy(new Error('pilot daemon timeout')));
    req.write(data);
    req.end();
  });
}

// Read the hook's stdin JSON payload.
function readStdin() {
  return new Promise((resolve) => {
    let input = '';
    process.stdin.on('data', (d) => { input += d; });
    process.stdin.on('end', () => {
      try { resolve(JSON.parse(input || '{}')); } catch (_) { resolve({}); }
    });
  });
}

module.exports = { post, readStdin, pilotState, isEngagedFor, shouldContactDaemon, isVerboseFor, PORT, STATE_FILE };
