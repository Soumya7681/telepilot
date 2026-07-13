/**
 * Pilot state machine - the bridge between Telegram and the Claude session.
 *
 * The plugin's Stop hook calls /turn-ended at the end of every assistant turn.
 * That handler asks this object for the next instruction; if none is queued it
 * parks the request (long-poll) until you send one from Telegram or until the
 * poll times out. Resolving the wait is how we "drive" the live session.
 */
// Normalize a session's CLI tag to a known type. Untagged sessions (older
// telepilot installs that don't send a `cli` field) default to 'claude' for
// back-compat.
function normCli(cli) {
  return cli === 'gemini' ? 'gemini' : 'claude';
}

class Pilot {
  constructor() {
    this.queue = [];            // instructions you've sent, not yet consumed
    this.waiters = [];          // pending long-poll resolvers
    this.stopRequested = false; // /done was sent
    this.session = null;        // { id, cwd, line } for the active session
    this.expectHeartbeatAck = false; // skip relaying the next (idle) ack
    this.lastRelayed = null;    // text of the last reply relayed, to dedup sends
    this.permWaiters = new Map(); // permission id -> resolver
    this.permSeq = 0;           // monotonic permission request id
    // Tools you chose to "allow all" for from a Telegram permission prompt:
    // future requests for these are auto-approved without pestering you again.
    // Session-scoped - cleared when control is released or rebinds.
    this.autoApproveTools = new Set();
    // Remote control is OFF until you start it. It never auto-engages: a session
    // only becomes piloted when launched with autostart, or when you send /begin
    // from Telegram. /stop turns it off again mid-session.
    this.engaged = false;
    // Control is bound to exactly one session id. Only that session is piloted;
    // every other Claude CLI (same plugin, same daemon) stays dormant.
    this.boundSessionId = null;
    this.armNext = false;       // /begin sent with no session yet: bind the next
    // Which CLI the arm/bind targets: 'claude' | 'gemini' | null (any). A single
    // daemon can see both a Claude Code and a Gemini CLI session at once, so we
    // scope adoption to one CLI type - otherwise whichever happened to take the
    // next turn would be grabbed at random. null keeps the old "any" behavior
    // (used by the desk `bin/pilot begin`, which doesn't pick a type).
    this.armCliType = null;
    // Live progress feed: when on, each tool the bound session runs is relayed
    // to Telegram as a one-line summary. Toggled with /verbose, persisted.
    this.verbose = false;
    this.knownSessions = new Map(); // sessionId -> { id, cwd }, recency-ordered
    this.questionWaiters = new Map(); // question id -> { resolve, state }
    this.questionSeq = 0;       // monotonic question request id
    this.pendingQuestion = null;// the AskUserQuestion currently awaiting your reply
    // A redirect to apply mid-turn: consumed at the next PreToolUse checkpoint
    // (deny the tool, hand Claude this instruction) or at the turn boundary,
    // whichever comes first. This is how /now interrupts a running task.
    this.interrupt = null;
  }

  // A session announced itself (SessionStart). Record it, and bind remote control
  // to it if it launched piloted (autostart) or you pre-armed with /begin. An
  // ordinary session is just remembered (so /begin can target it) and never
  // changes engagement or disturbs an already-bound session. Returns { bound }.
  registerSession(info) {
    const id = info && info.session_id;
    if (!id) return { bound: false };
    const cli = normCli(info && info.cli);
    // Re-insert so iteration order tracks recency (newest last).
    this.knownSessions.delete(id);
    this.knownSessions.set(id, { id, cwd: info.cwd, cli });
    // Autostart always binds (the launcher targeted this session explicitly).
    // A pre-armed /begin only adopts a session whose CLI matches the pick.
    if (info.autostart || (this.armNext && this.cliMatches(cli))) {
      this.armNext = false;
      this.armCliType = null;
      this.bind(id, info.cwd);
      return { bound: true };
    }
    return { bound: false };
  }

  // Does this session's CLI type match what the current arm is scoped to?
  // armCliType null means "any CLI" (desk begin, or back-compat).
  cliMatches(cli) {
    return !this.armCliType || this.armCliType === normCli(cli);
  }

  // Bind remote control to one session. All hooks gate on this id. Note: this
  // intentionally does NOT touch armNext - the caller decides whether to keep
  // remote control armed (so a different live session can still be adopted) or
  // clear it. Resets the transcript line cursor to 0, so never re-bind a session
  // that is already bound or its whole transcript would be relayed again.
  bind(sessionId, cwd) {
    this.engaged = true;
    this.boundSessionId = sessionId;
    const known = this.knownSessions.get(sessionId);
    this.session = {
      id: sessionId,
      cwd: cwd || (known && known.cwd),
      cli: (known && known.cli) || 'claude',
      line: 0
    };
    this.stopRequested = false;
    this.autoApproveTools.clear(); // a new session starts asking again
  }

  // Remember (or refresh) a session without binding it. Called on every turn of
  // an armed-but-unbound session so the daemon always knows the live sessions -
  // this is what lets an already-running session be adopted, and what survives a
  // daemon restart together with snapshot()/restore().
  touchSession(id, cwd, cli) {
    if (!id) return;
    const prev = this.knownSessions.get(id);
    this.knownSessions.delete(id);
    this.knownSessions.set(id, {
      id,
      cwd: cwd || (prev && prev.cwd),
      cli: normCli(cli || (prev && prev.cli))
    });
  }

  // Is this session the one remote control is bound to?
  isBound(sessionId) {
    return this.engaged && !!sessionId && this.boundSessionId === sessionId;
  }

  // /stop - release remote control. Questions and permissions revert to local
  // prompts and the session is allowed to stop at the next turn boundary.
  disengage() {
    this.engaged = false;
    this.boundSessionId = null;
    this.armNext = false;
    this.armCliType = null;
    this.interrupt = null;
    this.autoApproveTools.clear();
    // Free any parked turn-ended long-poll so Claude stops promptly.
    let w;
    while ((w = this.waiters.shift())) w({ action: 'stop' });
    // Release any pending question/permission to their local fallback.
    for (const [, entry] of this.questionWaiters) entry.resolve({ disengaged: true });
    this.questionWaiters.clear();
    this.pendingQuestion = null;
    for (const [, resolve] of this.permWaiters) resolve({ decision: 'ask', reason: 'Remote control released.' });
    this.permWaiters.clear();
  }

  // /begin - start remote control. Always ARMS, so the next session to drive a
  // turn (e.g. the already-running one where you then run /start-remote) gets
  // adopted even if the daemon never saw its SessionStart. As a convenience it
  // also binds the most recently seen session immediately, so the common
  // single-session case engages without /start-remote; keeping armNext set lets
  // a different live session still take over by producing the next turn.
  // Returns { armed: true } when only waiting, { armed: false } when also bound.
  // cliType scopes adoption to one CLI ('claude' | 'gemini'); null means any
  // (the desk `bin/pilot begin` path). Only a session of the chosen type is
  // bound immediately or adopted later - so a Claude and a Gemini session can
  // both be live and you still control exactly the one you picked.
  engage(cliType) {
    if (this.engaged && this.boundSessionId) return { armed: false, already: true };
    const want = cliType ? normCli(cliType) : null;
    this.armNext = true;
    this.armCliType = want;
    // Bind the most recent session matching the chosen CLI (newest wins).
    let last = null;
    for (const s of this.knownSessions.values()) {
      if (!want || s.cli === want) last = s;
    }
    if (last) {
      this.bind(last.id, last.cwd);
      this.armNext = true;       // bind() leaves armNext alone; keep armed for re-adopt
      this.armCliType = want;    // and keep the scope so re-adopt stays on this CLI
      return { armed: false, cli: last.cli };
    }
    return { armed: true, cli: want };
  }

  // Serialize the daemon's durable state so a restart can resume instead of
  // forgetting every known session. Pairs with restore().
  snapshot() {
    return {
      engaged: this.engaged,
      boundSessionId: this.boundSessionId,
      armNext: this.armNext,
      armCliType: this.armCliType,
      verbose: this.verbose,
      knownSessions: Array.from(this.knownSessions.values())
    };
  }

  // Rehydrate from snapshot() on startup. Transient per-turn fields (queue,
  // waiters, pending question/permission) are deliberately NOT restored - only
  // the session map and engagement survive a restart.
  restore(s) {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s.knownSessions)) {
      for (const k of s.knownSessions) {
        if (k && k.id) this.knownSessions.set(k.id, { id: k.id, cwd: k.cwd, cli: normCli(k.cli) });
      }
    }
    this.engaged = !!s.engaged;
    this.boundSessionId = s.boundSessionId || null;
    this.armNext = !!s.armNext;
    this.armCliType = s.armCliType === 'gemini' || s.armCliType === 'claude' ? s.armCliType : null;
    if (typeof s.verbose === 'boolean') this.verbose = s.verbose;
    if (this.engaged && this.boundSessionId) {
      const known = this.knownSessions.get(this.boundSessionId);
      this.session = { id: this.boundSessionId, cwd: known && known.cwd, cli: (known && known.cli) || 'claude', line: 0 };
    }
  }

  // You sent an instruction from Telegram. Returns { dispatched, position }:
  // dispatched=true means Claude was parked and starts on it now; otherwise it
  // was queued behind the current turn at 1-based `position`.
  pushInstruction(text) {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ action: 'continue', instruction: text });
      return { dispatched: true, position: 0 };
    }
    this.queue.push(text);
    return { dispatched: false, position: this.queue.length };
  }

  // You asked to interrupt the running turn (/now). If a turn boundary is
  // already parked (nothing is running), just dispatch it like a normal
  // instruction so Claude starts at once. Otherwise stash it: the next
  // PreToolUse checkpoint denies the in-flight tool and hands Claude this
  // instruction, and the turn boundary applies it too as a fallback.
  requestInterrupt(text) {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ action: 'continue', instruction: text });
      return { dispatched: true };
    }
    this.interrupt = text;
    return { dispatched: false };
  }

  // Consume any pending interrupt (returns the instruction or null).
  takeInterrupt() {
    const t = this.interrupt;
    this.interrupt = null;
    return t;
  }

  // You sent /clear - drop all queued-but-not-yet-run instructions. Does not
  // touch the current turn or any pending question/permission. Returns the
  // number of instructions discarded.
  clearQueue() {
    const n = this.queue.length;
    this.queue = [];
    return n;
  }

  // Remove the first queued instruction matching `text` (used when promoting a
  // queued instruction to an interrupt, so it doesn't also run from the queue).
  // Returns true if it was still queued.
  removeQueued(text) {
    const i = this.queue.indexOf(text);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    return true;
  }

  // You sent /done - let the session stop at the next turn boundary.
  requestStop() {
    this.stopRequested = true;
    let w;
    while ((w = this.waiters.shift())) w({ action: 'stop' });
  }

  // Called by /turn-ended. Resolves to { action: 'continue'|'stop'|'wait', instruction? }.
  nextInstruction(timeoutMs) {
    if (!this.engaged) {
      return Promise.resolve({ action: 'stop' });
    }
    // A pending interrupt that wasn't consumed mid-turn (e.g. a text-only turn
    // that ran no tools) is applied here at the boundary, ahead of the queue.
    if (this.interrupt) {
      return Promise.resolve({ action: 'continue', instruction: this.takeInterrupt() });
    }
    if (this.stopRequested) {
      this.stopRequested = false;
      return Promise.resolve({ action: 'stop' });
    }
    if (this.queue.length) {
      return Promise.resolve({ action: 'continue', instruction: this.queue.shift() });
    }
    return new Promise((resolve) => {
      const waiter = (value) => { clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        this.expectHeartbeatAck = true; // the heartbeat turn's ack should not be relayed
        resolve({ action: 'wait' });
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  pendingCount() {
    return this.queue.length;
  }

  // A PreToolUse hook is asking permission. Returns { id, promise }; the daemon
  // sends a Telegram prompt referencing `id`, then awaits `promise`. If you do
  // not answer within timeoutMs we deny (a stuck tool must not park forever).
  createPermission(timeoutMs) {
    const id = ++this.permSeq;
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.permWaiters.delete(id);
        resolve({ decision: 'deny', reason: 'No response on Telegram (timed out).' });
      }, timeoutMs);
      this.permWaiters.set(id, (value) => {
        clearTimeout(timer);
        this.permWaiters.delete(id);
        resolve(value);
      });
    });
    return { id, promise };
  }

  // Remember to auto-approve every future request for this tool (the "allow all"
  // button). isAutoApproved is checked before prompting; clearAutoApprove (the
  // /manual command) reverts to asking and returns how many tools were cleared.
  allowAllTool(tool) {
    if (tool) this.autoApproveTools.add(tool);
  }
  isAutoApproved(tool) {
    return !!tool && this.autoApproveTools.has(tool);
  }
  clearAutoApprove() {
    const n = this.autoApproveTools.size;
    this.autoApproveTools.clear();
    return n;
  }

  // An Approve / Deny button was tapped. Returns true if a waiter was resolved.
  resolvePermission(id, decision) {
    const w = this.permWaiters.get(id);
    if (!w) return false;
    w({ decision, reason: decision === 'allow' ? 'Approved via Telegram.' : 'Denied via Telegram.' });
    return true;
  }

  // Claude called AskUserQuestion. `questions` is its tool_input.questions array:
  // [{ question, header, options: [{ label, description }], multiSelect }].
  // Returns { id, questions, promise }. The daemon presents each question on
  // Telegram (option buttons + free-text), and `promise` resolves once every
  // question has an answer (or on timeout / disengage). The answers are fed back
  // to Claude as the deny-reason of the AskUserQuestion tool call.
  createQuestion(questions, timeoutMs) {
    const id = ++this.questionSeq;
    const list = Array.isArray(questions) ? questions : [];
    const state = { id, list, answers: new Array(list.length).fill(null), current: 0 };
    const promise = new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.questionWaiters.delete(id);
        if (this.pendingQuestion && this.pendingQuestion.id === id) this.pendingQuestion = null;
        resolve(value);
      };
      const timer = setTimeout(() => {
        done({ disengaged: true, reason: 'No response on Telegram (timed out).' });
      }, timeoutMs);
      this.questionWaiters.set(id, { resolve: done, state });
    });
    this.pendingQuestion = state;
    return { id, state, promise };
  }

  // Record an answer (from a button tap or a typed reply) for the current
  // question and advance. Returns { state, finished } or null if id is stale.
  // `answer` is a human-readable string for that question.
  answerQuestion(id, answer) {
    const entry = this.questionWaiters.get(id);
    if (!entry) return null;
    const { state, resolve } = entry;
    state.answers[state.current] = answer;
    state.current += 1;
    if (state.current >= state.list.length) {
      const summary = state.list
        .map((q, i) => `• ${q.header || q.question || `Q${i + 1}`}: ${state.answers[i]}`)
        .join('\n');
      resolve({ answer: summary });
      return { state, finished: true };
    }
    return { state, finished: false };
  }

  // The active typed reply belongs to a pending question (not a new instruction)
  // whenever one is awaiting input. Convenience used by the message handler.
  answerPendingQuestionText(text) {
    if (!this.pendingQuestion) return null;
    return this.answerQuestion(this.pendingQuestion.id, text.trim());
  }
}

module.exports = Pilot;
