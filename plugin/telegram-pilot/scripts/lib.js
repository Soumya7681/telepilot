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

// Is remote control currently on? Defaults to false (off) when the state file
// is missing or unreadable, so the hooks stay dormant until you start control.
function isEngaged() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).engaged === true;
  } catch (_) {
    return false;
  }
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

module.exports = { post, readStdin, isEngaged, PORT, STATE_FILE };
