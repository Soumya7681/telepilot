const http = require('http');

const PORT = process.env.PILOT_PORT || 8787;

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

module.exports = { post, readStdin, PORT };
