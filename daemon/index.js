const http = require('http');
const fs = require('fs');
const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const Pilot = require('./pilot');
const { lastAssistantText, resolveTranscriptPath } = require('./transcript');

const bot = new TelegramBot(config.token, { polling: true });
const pilot = new Pilot();

// Mirror the daemon state to disk. Two files:
//  - stateFile: the light record the plugin hooks read every turn
//    ({ engaged, sessionId, armed }). `armed` lets an un-bound session contact
//    the daemon so it can be adopted (see the /turn-ended handler).
//  - sessionsFile: the full snapshot so a restart resumes instead of forgetting
//    every known session.
// Call after every state change so the hooks (separate processes) see it at once.
function syncState() {
  try {
    fs.writeFileSync(config.stateFile, JSON.stringify({
      engaged: pilot.engaged,
      sessionId: pilot.boundSessionId,
      armed: pilot.armNext,
      verbose: pilot.verbose
    }));
  } catch (e) {
    console.error('[pilot] could not write state file:', e.message);
  }
  try {
    fs.writeFileSync(config.sessionsFile, JSON.stringify(pilot.snapshot()));
  } catch (e) {
    console.error('[pilot] could not write sessions file:', e.message);
  }
}

// Initial live-feed default from the environment; a persisted /verbose choice
// (restored just below) takes precedence over it.
pilot.verbose = config.relayTools;

// Resume from the last snapshot so a restart keeps the sessions it had learned
// about (and any active binding) instead of starting blank.
try {
  pilot.restore(JSON.parse(fs.readFileSync(config.sessionsFile, 'utf8')));
  console.log(`[pilot] restored ${pilot.knownSessions.size} session(s); engaged=${pilot.engaged}`);
} catch (_) {
  // No snapshot yet (first run) or unreadable - start fresh.
}
// Mirror the (restored or fresh) state out so the hook state file is in sync.
syncState();

// In a private chat, chat.id equals the user's id. We default to that and
// refine it the first time you message the bot.
let chatId = config.allowedUserId;

// Liveness markers, surfaced by /ping and /status so you can tell whether the
// bridge is alive and how long since it last heard from the session. (When the
// daemon is down, /ping simply gets no reply - that silence is the signal.)
const startedAt = Date.now();
let lastTurnAt = null;

// Queued instructions you can promote to an interrupt by tapping a button.
// callback_data can't carry arbitrary text, so we key the text by a small id.
const promotions = new Map(); // id -> instruction text
let promoSeq = 0;

// Tool name behind each open permission prompt, so the "Allow all" button knows
// which tool to auto-approve from then on.
const permMeta = new Map(); // permission id -> tool name

const MAX_MSG = 4000;

// A turn reply is the one message we must not lose silently, so deliveries
// retry a couple of times before giving up rather than dropping on the first
// transient Telegram error.
function deliver(text, opts, attempt) {
  attempt = attempt || 0;
  return bot.sendMessage(chatId, text, opts || {}).catch((e) => {
    if (attempt < 2) {
      setTimeout(() => deliver(text, opts, attempt + 1), 500 * (attempt + 1));
    } else {
      console.error('[telegram] send failed after retries:', e.message);
    }
  });
}

function send(text) {
  for (let i = 0; i < text.length; i += MAX_MSG) deliver(text.slice(i, i + MAX_MSG));
}

// ---------- Markdown -> Telegram HTML ----------
// Claude replies in GitHub-flavored markdown, which Telegram shows raw (literal
// #, **, `, | tables). Telegram has no headers or tables, so we approximate:
// headers and **bold** become <b>, *italic* becomes <i>, `code`/fenced blocks
// and tables become <code>/<pre> monospace. Only &,<,> are escaped, and known
// tags are injected, so output is valid Telegram HTML. deliverRich falls back to
// plain text if Telegram ever rejects it, so formatting can never drop a message.
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function mdToTelegramHtml(md) {
  const ph = [];
  const stash = (html) => { ph.push(html); return '\uE000' + (ph.length - 1) + '\uE001'; };
  let s = String(md);

  // Fenced code blocks -> <pre>.
  s = s.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (m, code) =>
    stash('<pre>' + escapeHtml(code.replace(/\n+$/, '')) + '</pre>'));

  // Markdown tables (2+ consecutive pipe lines) -> aligned monospace <pre>,
  // dropping the |---|---| separator row.
  s = s.replace(/(?:^[^\n]*\|[^\n]*\n?){2,}/gm, (block) => {
    const rows = block.replace(/\n$/, '').split('\n')
      .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line));
    if (rows.length < 2) return block;
    const text = rows
      .map((r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim()).join('  |  '))
      .join('\n');
    return stash('<pre>' + escapeHtml(text) + '</pre>') + '\n';
  });

  // Inline code -> <code>.
  s = s.replace(/`([^`\n]+)`/g, (m, code) => stash('<code>' + escapeHtml(code) + '</code>'));

  // Escape the remaining plain text.
  s = escapeHtml(s);

  // Headers and bold/italic -> tags.
  s = s.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*$/gm, '<b>$1</b>');
  s = s.replace(/\*\*([^\n*]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[\s(>])\*([^\n*]+)\*(?=[\s).,!?:;]|$)/g, '$1<i>$2</i>');

  // Restore the stashed code/table HTML.
  return s.replace(/\uE000(\d+)\uE001/g, (m, i) => ph[Number(i)]);
}

// Send a reply formatted as HTML; on a Telegram parse error fall back to plain
// text so the message still arrives. Retries transient failures a couple times.
function deliverRich(html, plain, opts, attempt) {
  attempt = attempt || 0;
  return bot.sendMessage(chatId, html, Object.assign({ parse_mode: 'HTML' }, opts || {}))
    .catch(() => bot.sendMessage(chatId, plain, opts || {}).catch((e) => {
      if (attempt < 2) setTimeout(() => deliverRich(html, plain, opts, attempt + 1), 500 * (attempt + 1));
      else console.error('[telegram] reply send failed:', e.message);
    }));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The Stop hook can fire before Claude's final message is flushed to the
// transcript, so reading immediately risks the previous turn's text (one behind)
// or, if the flush is slow, nothing at all. Wait until the file stops growing
// (stable for ~400ms) up to a generous deadline, then read the newest reply.
async function readStableTranscript(transcriptPath, sinceLine) {
  const resolved = resolveTranscriptPath(transcriptPath);
  let lastSize = -1;
  let stableSince = Date.now();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    let size = -1;
    try { size = fs.statSync(resolved).size; } catch (_) {}
    if (size !== lastSize) { lastSize = size; stableSince = Date.now(); }
    else if (Date.now() - stableSince >= 400) break;
    await sleep(120);
  }
  return lastAssistantText(transcriptPath, sinceLine);
}

// Human-readable "2m 5s" style duration from a millisecond span.
function humanDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// Plain-text state summary, shared by the `pilot status` desk command.
function controlStatusText() {
  const head = pilot.engaged ? 'ON' : (pilot.armNext ? 'ARMED' : 'OFF');
  const sess = pilot.engaged && pilot.session
    ? `${String(pilot.session.id).slice(0, 8)}… (${pilot.session.cwd || 'unknown dir'})`
    : 'none';
  const last = lastTurnAt ? `${humanDuration(Date.now() - lastTurnAt)} ago` : 'none';
  return `control: ${head}\nbound: ${sess}\nqueued: ${pilot.pendingCount()}\n` +
    `last turn: ${last}\nverbose: ${pilot.verbose ? 'on' : 'off'}`;
}

// Nice label for a CLI type, used in the picker acks and status lines.
function cliLabel(cli) {
  return cli === 'gemini' ? 'Gemini CLI' : 'Claude Code';
}

// Start remote control scoped to one CLI type (from the /begin picker buttons).
// Arms adoption for that CLI and binds the most-recent matching session if one
// is already known; returns a human message describing what happened.
function beginCli(cliType) {
  const { armed, already, cli } = pilot.engage(cliType);
  syncState();
  const label = cliLabel(cliType);
  if (already) {
    return `🟢 Remote control is already on for this session${pilot.session && pilot.session.cwd ? ` (${pilot.session.cwd})` : ''}.`;
  }
  if (armed) {
    return `🟢 Armed for ${label}. The next ${label} session to take a turn will be piloted. ` +
      'For a session already running at the desk, run /start-remote there to hand it over now.';
  }
  return `🟢 Remote control started for a ${cliLabel(cli)} session${pilot.session && pilot.session.cwd ? ` (${pilot.session.cwd})` : ''}. ` +
    'It engages at its next turn. If that picked the wrong one, run /start-remote ' +
    'in the session you want and it will be adopted instead.';
}

// ---------- Quick-reply shortcuts ----------
// Tappable common instructions attached to every turn reply, so you can drive
// the session from your phone without typing. `stop` maps to /done; the rest
// are pushed as ordinary instructions.
const QUICK_REPLIES = [
  { label: '▶️ Continue', text: 'Continue.' },
  { label: '🧪 Run tests', text: 'Run the tests and report the results.' },
  { label: '📝 Show diff', text: 'Show me the current git diff.' },
  { label: '💾 Commit', text: 'Commit the changes with a simple message.' },
  { label: '✅ Done', stop: true }
];

function quickReplyKeyboard() {
  const rows = [];
  // Two shortcuts per row, with the trailing "Done" on its own row.
  for (let i = 0; i < QUICK_REPLIES.length - 1; i += 2) {
    rows.push(
      QUICK_REPLIES.slice(i, i + 2).map((qr, j) => ({
        text: qr.label,
        callback_data: `qr:${i + j}`
      }))
    );
  }
  rows.push([{ text: QUICK_REPLIES[QUICK_REPLIES.length - 1].label, callback_data: `qr:${QUICK_REPLIES.length - 1}` }]);
  return { inline_keyboard: rows };
}

// Relay a turn reply as Telegram HTML (with a plain-text fallback) and attach
// the quick-reply buttons to the final chunk. Chunk on the raw text below the
// 4096 limit, leaving headroom for tag/escape expansion.
const REPLY_CHUNK = 3500;
function sendReply(text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += REPLY_CHUNK) chunks.push(text.slice(i, i + REPLY_CHUNK));
  if (!chunks.length) chunks.push('');
  chunks.forEach((chunk, idx) => {
    const opts = idx === chunks.length - 1 ? { reply_markup: quickReplyKeyboard() } : {};
    deliverRich(mdToTelegramHtml(chunk), chunk, opts);
  });
}

// ---------- "Working" indicator ----------
// Telegram's typing action lasts only a few seconds, so we refresh it on an
// interval while Claude works a turn, giving a live "Claude is typing…" cue.
let workingTimer = null;
function startWorking() {
  stopWorking();
  bot.sendChatAction(chatId, 'typing').catch(() => {});
  workingTimer = setInterval(() => bot.sendChatAction(chatId, 'typing').catch(() => {}), 4000);
}
function stopWorking() {
  if (workingTimer) { clearInterval(workingTimer); workingTimer = null; }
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
      'Telepilot\n\n' +
      'Remote control is OFF until you start it - ordinary sessions are never ' +
      'piloted automatically.\n\n' +
      '/begin  - start remote control; pick Claude Code or Gemini CLI, then it\n' +
      '          takes effect at that session\'s next turn (on an idle session,\n' +
      '          run /start-remote at the desk to kick it off)\n' +
      '/stop   - stop remote control (questions/permissions go back to the desk,\n' +
      '          and the session stops at the next turn)\n' +
      '/done   - let the session finish and stop\n' +
      '/now <instruction> - interrupt the running turn and switch to it now\n' +
      '/clear  - drop all queued instructions (the current turn still finishes)\n' +
      '/status - show control + session state\n' +
      '/ping   - check the daemon is alive (no reply = bridge is down)\n' +
      '/verbose- toggle a live feed of each tool Claude runs during a turn\n' +
      '/manual - stop auto-approving (undo any "Allow all" choices)\n\n' +
      'On a permission prompt, "✅ Allow all <Tool>" approves this and every later ' +
      'call of that tool this session, so you aren\'t asked for each one.\n\n' +
      'While control is on: send any text as Claude\'s next instruction, or tap a ' +
      'quick-reply button under each reply. You\'ll see “▶️ Working on it…” and a ' +
      'typing cue while Claude runs, then its reply. When Claude asks a question, ' +
      'tap an option or type your own answer.'
    );
  }

  if (cmd === '/ping') {
    const last = lastTurnAt ? `${humanDuration(Date.now() - lastTurnAt)} ago` : 'no turns yet';
    return void send(
      `🏓 pong - daemon up ${humanDuration(Date.now() - startedAt)}.\n` +
      `control: ${pilot.engaged ? 'ON' : (pilot.armNext ? 'ARMED' : 'OFF')}\n` +
      `last turn: ${last}`
    );
  }

  if (cmd === '/verbose') {
    pilot.verbose = !pilot.verbose;
    syncState();
    return void send(
      pilot.verbose
        ? '🔊 Live progress ON. You\'ll see each tool Claude runs during a turn.'
        : '🔇 Live progress OFF. Only turn replies and prompts will show.'
    );
  }

  if (cmd === '/manual') {
    const n = pilot.clearAutoApprove();
    return void send(
      n > 0
        ? `🔐 Cleared "allow all" for ${n} tool${n === 1 ? '' : 's'}. I'll ask before each call again.`
        : '🔐 No "allow all" rules were set.'
    );
  }

  if (cmd === '/status') {
    const s = pilot.session;
    const head = pilot.engaged
      ? '🟢 Remote control ON'
      : (pilot.armNext ? '🟠 Remote control ARMED (waiting for a session)' : '🟡 Remote control OFF');
    const known = pilot.knownSessions.size;
    const lastLine = `\nlast turn: ${lastTurnAt ? `${humanDuration(Date.now() - lastTurnAt)} ago` : 'none yet'}`;
    const autoLine = pilot.autoApproveTools.size
      ? `\nallow-all: ${Array.from(pilot.autoApproveTools).join(', ')}`
      : '';
    return void send(
      pilot.engaged && s
        ? `${head} (${cliLabel(s.cli)})\nbound session: ${String(s.id).slice(0, 8)}…\ncwd: ${s.cwd}\n` +
          `known sessions: ${known}\nqueued instructions: ${pilot.pendingCount()}` + lastLine + autoLine +
          (pilot.pendingQuestion ? '\n❓ A question is awaiting your reply.' : '')
        : `${head}\nknown sessions: ${known}` + lastLine +
          (known ? '' : '\n⚪ No session has registered yet. Launch one at the desk.')
    );
  }

  if (cmd === '/begin' || cmd === '/resume') {
    if (pilot.engaged && pilot.boundSessionId) {
      return void send(
        `🟢 Remote control is already on for this session${pilot.session && pilot.session.cwd ? ` (${pilot.session.cwd})` : ''}.`
      );
    }
    // A single daemon may see both a Claude Code and a Gemini CLI session, so
    // ask which CLI to drive rather than grabbing whichever takes the next turn
    // at random. The tap resolves to beginCli() via a begin:<type> callback.
    return void deliver('🎛 Which CLI do you want to control?', {
      reply_markup: {
        inline_keyboard: [[
          { text: '🟣 Claude Code', callback_data: 'begin:claude' },
          { text: '🔵 Gemini CLI', callback_data: 'begin:gemini' }
        ]]
      }
    });
  }

  if (cmd === '/stop') {
    pilot.disengage();
    stopWorking();
    syncState();
    return void send(
      '🟡 Remote control stopped. Questions and permissions now show at the desk, ' +
      'and the session will stop after the current turn. Send /begin to start again.'
    );
  }

  if (cmd === '/clear' || cmd === '/clearqueue') {
    const n = pilot.clearQueue();
    return void send(
      n > 0
        ? `🧹 Cleared ${n} queued instruction${n === 1 ? '' : 's'}. The current turn (if any) still finishes.`
        : '🧹 Queue is already empty.'
    );
  }

  if (cmd === '/done') {
    pilot.requestStop();
    stopWorking();
    return void send('✅ The session will stop after the current turn.');
  }

  // /now <instruction> - interrupt the running turn and redirect Claude now,
  // rather than queueing the instruction behind the current task.
  if (cmd === '/now' || cmd.startsWith('/now ') || cmd.startsWith('/now\n')) {
    const instruction = text.trim().slice(4).trim(); // strip the "/now" prefix
    if (!instruction) {
      return void send('Usage: /now <instruction> - interrupts the current task and redirects Claude.');
    }
    if (!pilot.engaged) {
      return void send('Remote control is OFF - send /begin first.');
    }
    const { dispatched } = pilot.requestInterrupt(instruction);
    return void send(
      dispatched
        ? '▶️ Nothing was running - starting on it now.'
        : '⏸ Interrupt set - Claude switches at its next step (or when the turn ends).'
    );
  }

  // A pending AskUserQuestion takes priority: a typed reply is its answer (the
  // free-text / "Other" path), not a new instruction.
  if (pilot.pendingQuestion) {
    const r = pilot.answerPendingQuestionText(text);
    if (r && !r.finished) sendQuestionPrompt(r.state);
    return void send(r ? '📝 Answer recorded.' : '⚠️ That question already closed.');
  }

  // Anything else is the next instruction for Claude.
  const { dispatched, position } = pilot.pushInstruction(text);
  // If Claude was parked, /turn-ended immediately follows with "▶️ Working on
  // it…", so we stay quiet here to avoid a redundant ack.
  if (dispatched) return;
  if (!pilot.engaged) {
    return void send(`📨 Saved (#${position}). Remote control is OFF - send /begin to run it.`);
  }
  // Offer a one-tap promotion to an interrupt so you don't have to resend it
  // with /now if you decide it shouldn't wait for the current turn.
  const promoId = ++promoSeq;
  promotions.set(promoId, text);
  deliver(`📨 Queued (#${position}). Claude will run it after the current turn.`, {
    reply_markup: { inline_keyboard: [[{ text: '⏸ Run now (interrupt)', callback_data: `now:${promoId}` }]] }
  });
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

// Compact one-line summary of a tool call for the live progress feed: an icon
// plus the most useful detail (command, file, or pattern), truncated.
function toolSummary(tool, input) {
  const clip = (s, n) => {
    const flat = String(s).replace(/\s+/g, ' ').trim();
    return flat.length > n ? flat.slice(0, n) + '…' : flat;
  };
  try {
    input = input || {};
    if (tool === 'Bash' && typeof input.command === 'string') return `💻 ${clip(input.command, 120)}`;
    if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') return `📝 ${tool} ${clip(input.file_path || '', 100)}`;
    if (tool === 'Read') return `📖 ${clip(input.file_path || '', 100)}`;
    if (tool === 'Grep') return `🔍 ${clip(input.pattern || '', 100)}`;
    if (tool === 'Glob') return `🔍 ${clip(input.pattern || '', 100)}`;
    if (tool === 'WebFetch' || tool === 'WebSearch') return `🌐 ${clip(input.url || input.query || '', 100)}`;
    if (tool === 'Task') return `🤖 ${clip(input.description || 'subagent', 100)}`;
    return `🔧 ${tool}`;
  } catch (_) {
    return `🔧 ${tool}`;
  }
}

// The deny reason fed to Claude when an interrupt fires: stop the old task and
// pick up the new instruction. Worded firmly so Claude abandons the in-flight
// plan rather than retrying the denied tool.
function interruptReason(text) {
  return '[telepilot] The user interrupted from Telegram. Stop the current ' +
    'task now: do NOT run this tool or continue the previous work. New instruction:\n' +
    text + '\n\nBriefly acknowledge, then work on this instead.';
}

function sendPermissionPrompt(id, body) {
  const tool = body.tool_name || 'unknown';
  permMeta.set(id, tool);
  const text =
    `🔐 Permission request\nTool: ${tool}\n\n${summarizeInput(tool, body.tool_input)}\n\nAllow this?`;
  bot.sendMessage(chatId, text, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Approve', callback_data: `perm:allow:${id}` },
          { text: '❌ Deny', callback_data: `perm:deny:${id}` }
        ],
        // Like the desk's "allow all … this session": approve this and every
        // later call of the same tool, so you stop being asked for each one.
        [{ text: `✅ Allow all ${tool}`.slice(0, 60), callback_data: `perm:allowall:${id}` }]
      ]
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

  // CLI picker from /begin: begin:<claude|gemini>.
  const bm = /^begin:(claude|gemini)$/.exec(q.data || '');
  if (bm) {
    const message = beginCli(bm[1]);
    bot.answerCallbackQuery(q.id, { text: `Picked ${cliLabel(bm[1])}` }).catch(() => {});
    if (q.message) {
      bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id: q.message.chat.id,
        message_id: q.message.message_id
      }).catch(() => {});
    }
    send(message);
    return;
  }

  // Promote a queued instruction to an interrupt: now:<id>.
  const nowm = /^now:(\d+)$/.exec(q.data || '');
  if (nowm) {
    const instruction = promotions.get(Number(nowm[1]));
    promotions.delete(Number(nowm[1]));
    // Only interrupt if it's still queued; if it already ran, do nothing so it
    // can't run a second time.
    const stillQueued = instruction && pilot.removeQueued(instruction);
    if (!stillQueued) {
      bot.answerCallbackQuery(q.id, { text: '⚠️ Already ran or cleared' }).catch(() => {});
    } else {
      pilot.requestInterrupt(instruction);
      bot.answerCallbackQuery(q.id, { text: '⏸ Interrupting…' }).catch(() => {});
    }
    if (q.message) {
      bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id: q.message.chat.id,
        message_id: q.message.message_id
      }).catch(() => {});
    }
    return;
  }

  // Quick-reply shortcut tap: qr:<index>.
  const qrm = /^qr:(\d+)$/.exec(q.data || '');
  if (qrm) {
    const item = QUICK_REPLIES[Number(qrm[1])];
    if (!item) return void bot.answerCallbackQuery(q.id).catch(() => {});
    // A typed answer to a pending question would be ambiguous with a shortcut.
    if (pilot.pendingQuestion) {
      return void bot.answerCallbackQuery(q.id, { text: '❓ Answer the pending question first.' }).catch(() => {});
    }
    if (!pilot.engaged) {
      return void bot.answerCallbackQuery(q.id, { text: 'Remote control is OFF - send /begin.' }).catch(() => {});
    }
    if (item.stop) {
      pilot.requestStop();
      bot.answerCallbackQuery(q.id, { text: '✅ Stopping after this turn' }).catch(() => {});
    } else {
      pilot.pushInstruction(item.text);
      bot.answerCallbackQuery(q.id, { text: `Sent: ${item.label}` }).catch(() => {});
    }
    // Drop the buttons from the reply so the same shortcut can't fire twice.
    if (q.message) {
      bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id: q.message.chat.id,
        message_id: q.message.message_id
      }).catch(() => {});
    }
    return;
  }

  // Permission decision (Approve / Deny / Allow all <tool>).
  const pm = /^perm:(allow|deny|allowall):(\d+)$/.exec(q.data || '');
  if (pm) {
    const choice = pm[1];
    const id = Number(pm[2]);
    const tool = permMeta.get(id);
    permMeta.delete(id);
    // "Allow all" approves this one and auto-approves the tool from now on.
    if (choice === 'allowall' && tool) pilot.allowAllTool(tool);
    const decision = choice === 'deny' ? 'deny' : 'allow';
    const resolved = pilot.resolvePermission(id, decision);
    const label = choice === 'deny' ? '❌ Denied'
      : choice === 'allowall' ? `✅ Allowing all ${tool || 'calls'} this session`
      : '✅ Approved';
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
    // Record the session; bind only if it autostarted or you pre-armed /begin.
    // Ordinary sessions are remembered but left dormant, never disturbing a
    // session that is already bound.
    const { bound } = pilot.registerSession(body);
    syncState();
    console.log(`[pilot] session registered: ${body.session_id} (${body.cwd}) bound=${bound}`);
    // Only ping Telegram when this session actually became the piloted one.
    if (bound) {
      send(`🟢 Piloted ${cliLabel(body.cli)} session is live (${body.cwd || 'unknown dir'}).\nSend an instruction to begin.`);
    }
    return reply(res, { ok: true });
  }

  if (req.method === 'POST' && req.url === '/permission') {
    // Only the bound session is piloted; any other session handles it locally.
    if (!pilot.isBound(body.session_id)) {
      return reply(res, { decision: 'ask', reason: 'Remote control is off for this session.' });
    }
    // Interrupt checkpoint: if you sent /now while this turn was running, deny
    // the in-flight tool and hand Claude the new instruction so it switches
    // immediately instead of finishing the old task.
    const interrupt = pilot.takeInterrupt();
    if (interrupt) {
      send(`⏸ Interrupting now → “${interrupt.replace(/\s+/g, ' ').trim().slice(0, 80)}”`);
      return reply(res, { decision: 'deny', reason: interruptReason(interrupt) });
    }
    // "Allow all" was chosen earlier for this tool: approve without prompting.
    if (pilot.isAutoApproved(body.tool_name)) {
      return reply(res, { decision: 'allow', reason: `Auto-approved (${body.tool_name}, allow-all).` });
    }
    const { id, promise } = pilot.createPermission(config.permPollMs);
    sendPermissionPrompt(id, body);
    const decision = await promise; // { decision: 'allow'|'deny'|'ask', reason }
    return reply(res, decision);
  }

  if (req.method === 'POST' && req.url === '/question') {
    // body.questions is AskUserQuestion's tool_input.questions array.
    if (!pilot.isBound(body.session_id)) {
      return reply(res, { disengaged: true, reason: 'Remote control is off for this session.' });
    }
    const { promise, state } = pilot.createQuestion(body.questions, config.permPollMs);
    sendQuestionPrompt(state);
    const result = await promise; // { answer } | { disengaged, reason }
    return reply(res, result);
  }

  if (req.method === 'POST' && req.url === '/tool') {
    if (pilot.verbose && body.tool_name && pilot.isBound(body.session_id)) {
      send(toolSummary(body.tool_name, body.tool_input));
    }
    return reply(res, { ok: true });
  }

  // Desk co-pilot: the `bin/pilot` CLI drives the same session as Telegram, so
  // you can control from the keyboard while a phone is also connected. Every
  // action is echoed to Telegram so both sides stay in sync.
  if (req.method === 'POST' && req.url === '/control') {
    const action = String(body.action || '').toLowerCase();
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const preview = (t) => t.replace(/\s+/g, ' ').trim().slice(0, 80);

    if (action === 'status') return reply(res, { ok: true, message: controlStatusText() });
    if (action === 'ping') {
      return reply(res, { ok: true, message: `daemon up ${humanDuration(Date.now() - startedAt)}, control ${pilot.engaged ? 'ON' : (pilot.armNext ? 'ARMED' : 'OFF')}` });
    }
    if (action === 'begin') {
      const { armed, already } = pilot.engage();
      syncState();
      send('🖥 Desk started remote control.');
      return reply(res, { ok: true, message: already ? 'already engaged' : (armed ? 'armed - next session to take a turn is adopted' : 'engaged') });
    }
    if (action === 'stop') {
      pilot.disengage();
      stopWorking();
      syncState();
      send('🖥 Desk stopped remote control.');
      return reply(res, { ok: true, message: 'remote control stopped' });
    }
    if (action === 'done') {
      pilot.requestStop();
      stopWorking();
      send('🖥 Desk: session will stop after the current turn.');
      return reply(res, { ok: true, message: 'will stop after current turn' });
    }
    if (action === 'clear') {
      const n = pilot.clearQueue();
      return reply(res, { ok: true, message: `cleared ${n} queued instruction(s)` });
    }
    if (action === 'instruct' || action === 'now') {
      if (!text) return reply(res, { ok: false, message: 'no instruction text given' });
      if (!pilot.engaged) {
        return reply(res, { ok: false, message: pilot.armNext
          ? 'armed but no session bound yet - run /start-remote in the session you want'
          : 'remote control is OFF (run: pilot begin)' });
      }
      if (action === 'now') {
        const { dispatched } = pilot.requestInterrupt(text);
        send(`🖥 Desk interrupt → “${preview(text)}”`);
        return reply(res, { ok: true, message: dispatched ? 'starting now' : 'will interrupt at next step' });
      }
      const { dispatched, position } = pilot.pushInstruction(text);
      // When dispatched, the parked /turn-ended sends "Working on it…" itself.
      send(`🖥 Desk instruction → “${preview(text)}”`);
      return reply(res, { ok: true, message: dispatched ? 'dispatched' : `queued (#${position})` });
    }
    return reply(res, { ok: false, message: `unknown action: ${action || '(none)'}` });
  }

  if (req.method === 'POST' && req.url === '/turn-ended') {
    lastTurnAt = Date.now();
    // Always remember the session that just produced a turn - this keeps the
    // known-session map current and is what makes a daemon restart recoverable.
    pilot.touchSession(body.session_id, body.cwd, body.cli);

    // Adopt an already-running session: if remote control is armed and not yet
    // bound to this one, bind it now. This is the path /start-remote relies on -
    // a session the daemon never saw at SessionStart (e.g. started before the
    // daemon, or after a restart) gets picked up at its next turn boundary.
    // Adoption is scoped to the CLI type you picked at /begin, so a Claude turn
    // never grabs an arm meant for Gemini (or vice versa).
    if (pilot.armNext && pilot.boundSessionId !== body.session_id && pilot.cliMatches(body.cli)) {
      pilot.bind(body.session_id, body.cwd);
      pilot.armCliType = null;
      send(`🟢 Adopted this ${cliLabel(body.cli)} session (${body.cwd || 'unknown dir'}). Remote control is on.`);
    }

    // Only the bound session drives the loop; any other session stops normally.
    if (!pilot.isBound(body.session_id)) {
      syncState();
      return reply(res, { action: 'stop' });
    }

    // A session is now driving, so stop trying to adopt others.
    if (pilot.armNext) { pilot.armNext = false; syncState(); }

    // A turn just finished, so stop the "working/typing" cue from the last one.
    stopWorking();

    // 1. Relay what Claude/Gemini just said (unless it was an idle heartbeat ack).
    //    If reply_text is provided (Gemini), use it directly. Otherwise (Claude),
    //    wait for the transcript to settle and take the newest reply. A dedup
    //    guard (lastRelayed) means we never re-send the same text or silently
    //    drop one even when the cursor is uncertain.
    if (pilot.session) {
      let replyText = null;
      if (typeof body.reply_text === 'string' && body.reply_text.trim() !== '') {
        replyText = body.reply_text;
      } else if (body.transcript_path) {
        const r = await readStableTranscript(body.transcript_path, pilot.session.line);
        pilot.session.line = r.lineCount;
        replyText = r.text;
      }

      if (replyText && replyText !== pilot.lastRelayed) {
        pilot.lastRelayed = replyText;
        if (pilot.expectHeartbeatAck) {
          pilot.expectHeartbeatAck = false; // swallow the "(idle)" ack
        } else {
          sendReply(`🤖 ${replyText}`);
        }
      }
    }

    // 2. Wait for your next instruction (long-poll).
    const result = await pilot.nextInstruction(config.pollMs);

    // 3. When an instruction is picked up, confirm Claude is starting on it and
    //    show a live typing cue until the next turn ends - so you never sit on a
    //    silent "Queued" wondering whether anything is happening.
    if (result.action === 'continue') {
      const preview = (result.instruction || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      send(`▶️ Working on it…${preview ? `\n“${preview}”` : ''}`);
      startWorking();
    }
    return reply(res, result);
  }

  res.writeHead(404);
  res.end('not found');
});

server.listen(config.port, config.bindHost, () => {
  console.log('🚀 Telepilot daemon running');
  console.log(`🔒 Restricted to User ID: ${config.allowedUserId}`);
  console.log(`🌉 Bridge listening on http://${config.bindHost}:${config.port}`);
  console.log(`⏱️  Long-poll: ${Math.round(config.pollMs / 1000)}s  |  relay tools: ${config.relayTools}`);
  // Tell Telegram the bridge is up - so after a crash or restart you get a clear
  // "online" signal instead of wondering whether messages will get through.
  const where = pilot.engaged && pilot.session
    ? ` Still bound to ${String(pilot.boundSessionId).slice(0, 8)}… (${pilot.session.cwd || 'unknown dir'}).`
    : (pilot.armNext ? ' Armed - the next session to take a turn will be piloted.' : '');
  send(`🟢 Telepilot daemon online.${where}`);
});

function shutdown() {
  stopWorking();
  try { server.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
