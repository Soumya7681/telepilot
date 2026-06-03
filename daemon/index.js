const http = require('http');
const fs = require('fs');
const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const Pilot = require('./pilot');
const { lastAssistantText } = require('./transcript');

const bot = new TelegramBot(config.token, { polling: true });
const pilot = new Pilot();

// Mirror the engaged state to the shared file the plugin hooks read. Call this
// after every toggle so the hooks (separate processes) see the change at once.
function syncState() {
  try {
    fs.writeFileSync(config.stateFile, JSON.stringify({ engaged: pilot.engaged }));
  } catch (e) {
    console.error('[pilot] could not write state file:', e.message);
  }
}
// Start from a clean, known-off state so a stale file never leaves hooks armed.
syncState();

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
      'Remote control is OFF until you start it - ordinary sessions are never ' +
      'piloted automatically.\n\n' +
      '/begin  - start remote control (takes effect at Claude\'s next turn; on an\n' +
      '          idle session, run /start-remote at the desk to kick it off)\n' +
      '/stop   - stop remote control (questions/permissions go back to the desk,\n' +
      '          and the session stops at the next turn)\n' +
      '/done   - let the session finish and stop\n' +
      '/status - show control + session state\n\n' +
      'While control is on: send any text as Claude\'s next instruction, and when ' +
      'Claude asks a question, tap an option or type your own answer.'
    );
  }

  if (cmd === '/status') {
    const s = pilot.session;
    const head = pilot.engaged ? '🟢 Remote control ON' : '🟡 Remote control OFF';
    return void send(
      s
        ? `${head}\ncwd: ${s.cwd}\nqueued instructions: ${pilot.pendingCount()}` +
          (pilot.pendingQuestion ? '\n❓ A question is awaiting your reply.' : '')
        : `${head}\n⚪ No active session yet. Launch one at the desk.`
    );
  }

  if (cmd === '/begin' || cmd === '/resume') {
    pilot.engage();
    syncState();
    return void send(
      pilot.session
        ? '🟢 Remote control started. It engages at Claude\'s next turn. If the ' +
          'session is idle at the desk, run /start-remote there to kick it off.'
        : '🟢 Remote control armed. Launch or continue a session at the desk and it ' +
          'will be piloted from here.'
    );
  }

  if (cmd === '/stop') {
    pilot.disengage();
    syncState();
    return void send(
      '🟡 Remote control stopped. Questions and permissions now show at the desk, ' +
      'and the session will stop after the current turn. Send /begin to start again.'
    );
  }

  if (cmd === '/done') {
    pilot.requestStop();
    return void send('✅ The session will stop after the current turn.');
  }

  // A pending AskUserQuestion takes priority: a typed reply is its answer (the
  // free-text / "Other" path), not a new instruction.
  if (pilot.pendingQuestion) {
    const r = pilot.answerPendingQuestionText(text);
    if (r && !r.finished) sendQuestionPrompt(r.state);
    return void send(r ? '📝 Answer recorded.' : '⚠️ That question already closed.');
  }

  // Anything else is the next instruction for Claude.
  pilot.pushInstruction(text);
  send('📨 Queued. Claude will pick it up at its next turn.');
});

// ---------- Permission prompts (PreToolUse hook) ----------
function summarizeInput(tool, input) {
  try {
    if (tool === 'Bash' && input && typeof input.command === 'string') return input.command;
    if (input && typeof input.file_path === 'string') {
      return input.file_path + (input.command ? `\n${input.command}` : '');
    }
    const s = JSON.stringify(input);
    if (!s || s === '{}') return '(no input)';
    return s.length > 600 ? s.slice(0, 600) + ' ...(truncated)' : s;
  } catch (_) {
    return '(uninspectable input)';
  }
}

function sendPermissionPrompt(id, body) {
  const tool = body.tool_name || 'unknown';
  const text =
    `🔐 Permission request\nTool: ${tool}\n\n${summarizeInput(tool, body.tool_input)}\n\nAllow this?`;
  bot.sendMessage(chatId, text, {
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: `perm:allow:${id}` },
        { text: '❌ Deny', callback_data: `perm:deny:${id}` }
      ]]
    }
  }).catch((e) => console.error('[telegram] perm prompt failed:', e.message));
}

// ---------- AskUserQuestion prompts (PreToolUse hook on AskUserQuestion) ----------
// Present the current question with one inline button per option. The user can
// tap an option or type a free-text reply (handled in the message listener).
function sendQuestionPrompt(state) {
  const q = state.list[state.current];
  if (!q) return;
  const opts = Array.isArray(q.options) ? q.options : [];
  const header = q.header ? `[${q.header}] ` : '';
  const progress = state.list.length > 1 ? ` (${state.current + 1}/${state.list.length})` : '';
  const optLines = opts
    .map((o, i) => `${i + 1}. ${o.label}${o.description ? `: ${o.description}` : ''}`)
    .join('\n');
  const text =
    `❓ Claude is asking${progress}:\n${header}${q.question || ''}\n\n` +
    `${optLines}\n\nTap an option above, or type your own answer.`;
  const buttons = opts.map((o, i) => [{
    text: `${i + 1}. ${o.label}`.slice(0, 60),
    callback_data: `q:${state.id}:${i}`
  }]);
  bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } })
    .catch((e) => console.error('[telegram] question prompt failed:', e.message));
}

bot.on('callback_query', (q) => {
  const userId = q.from && q.from.id;
  if (userId !== config.allowedUserId) {
    return void bot.answerCallbackQuery(q.id, { text: '⛔ Unauthorized' }).catch(() => {});
  }

  // Permission decision (Approve / Deny).
  const pm = /^perm:(allow|deny):(\d+)$/.exec(q.data || '');
  if (pm) {
    const decision = pm[1];
    const id = Number(pm[2]);
    const resolved = pilot.resolvePermission(id, decision);
    const label = decision === 'allow' ? '✅ Approved' : '❌ Denied';
    bot.answerCallbackQuery(q.id, { text: resolved ? label : '⚠️ Request expired' }).catch(() => {});
    if (q.message) {
      bot.editMessageText(`${q.message.text}\n\n${resolved ? label : '⚠️ Expired (no longer waiting)'}`, {
        chat_id: q.message.chat.id,
        message_id: q.message.message_id
      }).catch(() => {});
    }
    return;
  }

  // AskUserQuestion option tap: q:<questionId>:<optionIndex>.
  const qm = /^q:(\d+):(\d+)$/.exec(q.data || '');
  if (qm) {
    const id = Number(qm[1]);
    const optIndex = Number(qm[2]);
    const state = pilot.pendingQuestion && pilot.pendingQuestion.id === id ? pilot.pendingQuestion : null;
    const curQ = state && state.list[state.current];
    const chosen = curQ && Array.isArray(curQ.options) && curQ.options[optIndex];
    if (!chosen) {
      return void bot.answerCallbackQuery(q.id, { text: '⚠️ Question expired' }).catch(() => {});
    }
    const r = pilot.answerQuestion(id, chosen.label);
    bot.answerCallbackQuery(q.id, { text: `✅ ${chosen.label}`.slice(0, 60) }).catch(() => {});
    if (q.message) {
      bot.editMessageText(`${q.message.text}\n\n✅ You chose: ${chosen.label}`, {
        chat_id: q.message.chat.id,
        message_id: q.message.message_id
      }).catch(() => {});
    }
    if (r && !r.finished) sendQuestionPrompt(r.state);
    return;
  }

  bot.answerCallbackQuery(q.id).catch(() => {});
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
    pilot.setSession(body); // engaged only if launched with autostart
    syncState();
    console.log(`[pilot] session started: ${body.session_id} (${body.cwd}) engaged=${pilot.engaged}`);
    // Only ping Telegram when this session is actually piloted, so ordinary
    // local sessions don't spam you.
    if (pilot.engaged) {
      send(`🟢 Piloted Claude session is live (${body.cwd || 'unknown dir'}).\nSend an instruction to begin.`);
    }
    return reply(res, { ok: true });
  }

  if (req.method === 'POST' && req.url === '/permission') {
    // Off: let the desk handle it (the hook will emit 'ask').
    if (!pilot.engaged) {
      return reply(res, { decision: 'ask', reason: 'Remote control is off.' });
    }
    const { id, promise } = pilot.createPermission(config.permPollMs);
    sendPermissionPrompt(id, body);
    const decision = await promise; // { decision: 'allow'|'deny'|'ask', reason }
    return reply(res, decision);
  }

  if (req.method === 'POST' && req.url === '/question') {
    // body.questions is AskUserQuestion's tool_input.questions array.
    if (!pilot.engaged) {
      return reply(res, { disengaged: true, reason: 'Remote control is off.' });
    }
    const { promise, state } = pilot.createQuestion(body.questions, config.permPollMs);
    sendQuestionPrompt(state);
    const result = await promise; // { answer } | { disengaged, reason }
    return reply(res, result);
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

server.listen(config.port, config.bindHost, () => {
  console.log('🚀 Claude Pilot daemon running');
  console.log(`🔒 Restricted to User ID: ${config.allowedUserId}`);
  console.log(`🌉 Bridge listening on http://${config.bindHost}:${config.port}`);
  console.log(`⏱️  Long-poll: ${Math.round(config.pollMs / 1000)}s  |  relay tools: ${config.relayTools}`);
});

function shutdown() {
  try { server.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
