const http = require('http');
const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const Pilot = require('./pilot');
const { lastAssistantText } = require('./transcript');

const bot = new TelegramBot(config.token, { polling: true });
const pilot = new Pilot();

// In a private chat, chat.id equals the user's id. We default to that and
// refine it the first time you message the bot.
let chatId = config.allowedUserId;

const MAX_MSG = 4000;

function send(text) {
  for (let i = 0; i < text.length; i += MAX_MSG) {
    bot.sendMessage(chatId, text.slice(i, i + MAX_MSG)).catch((e) => {
      console.error('[telegram] send failed:', e.message);
    });
  }
}

// ---------- Telegram side ----------
bot.on('message', (msg) => {
  const userId = msg.from && msg.from.id;
  if (userId !== config.allowedUserId) {
    console.warn(`⚠️ Unauthorized access attempt from User ID: ${userId}`);
    bot.sendMessage(msg.chat.id, '⛔ Unauthorized access.');
    return;
  }
  chatId = msg.chat.id;

  const text = msg.text;
  if (typeof text !== 'string') return;
  const cmd = text.trim().toLowerCase();

  if (cmd === '/start' || cmd === '/help') {
    return void send(
      'Claude Pilot\n\n' +
      'Start a piloted Claude session at your desk (see README), then drive it from here.\n\n' +
      'Send any text to give Claude its next instruction.\n' +
      '/done  - let the session finish and stop\n' +
      '/status - show session + queue state'
    );
  }

  if (cmd === '/status') {
    const s = pilot.session;
    return void send(
      s
        ? `🟢 Session active\ncwd: ${s.cwd}\nqueued instructions: ${pilot.pendingCount()}`
        : '⚪ No active session. Launch one with the start-session script.'
    );
  }

  if (cmd === '/done') {
    pilot.requestStop();
    return void send('✅ The session will stop after the current turn.');
  }

  // Anything else is the next instruction for Claude.
  pilot.pushInstruction(text);
  send('📨 Queued. Claude will pick it up at its next turn.');
});

bot.on('polling_error', (err) => console.error('[polling_error]', err.message));

// ---------- HTTP side (the plugin hooks call these) ----------
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch (_) { resolve({}); }
    });
  });
}

function reply(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const body = await readBody(req);

  if (req.method === 'POST' && req.url === '/session-start') {
    pilot.setSession(body);
    console.log(`[pilot] session started: ${body.session_id} (${body.cwd})`);
    send(`🟢 Claude session is live (${body.cwd || 'unknown dir'}).\nSend an instruction to begin.`);
    return reply(res, { ok: true });
  }

  if (req.method === 'POST' && req.url === '/tool') {
    if (config.relayTools && body.tool_name) {
      send(`🔧 ${body.tool_name}`);
    }
    return reply(res, { ok: true });
  }

  if (req.method === 'POST' && req.url === '/turn-ended') {
    // 1. Relay what Claude just said (unless it was an idle heartbeat ack).
    if (pilot.session && body.transcript_path) {
      const { text, lineCount } = lastAssistantText(body.transcript_path, pilot.session.line);
      pilot.session.line = lineCount;
      if (text) {
        if (pilot.expectHeartbeatAck) {
          pilot.expectHeartbeatAck = false; // swallow the "(idle)" ack
        } else {
          send(`🤖 ${text}`);
        }
      }
    }

    // 2. Wait for your next instruction (long-poll).
    const result = await pilot.nextInstruction(config.pollMs);
    return reply(res, result);
  }

  res.writeHead(404);
  res.end('not found');
});

server.listen(config.port, '127.0.0.1', () => {
  console.log('🚀 Claude Pilot daemon running');
  console.log(`🔒 Restricted to User ID: ${config.allowedUserId}`);
  console.log(`🌉 Bridge listening on http://127.0.0.1:${config.port}`);
  console.log(`⏱️  Long-poll: ${Math.round(config.pollMs / 1000)}s  |  relay tools: ${config.relayTools}`);
});

function shutdown() {
  try { server.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
