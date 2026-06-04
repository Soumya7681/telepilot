/**
 * Pilot state machine - the bridge between Telegram and the Claude session.
 *
 * The plugin's Stop hook calls /turn-ended at the end of every assistant turn.
 * That handler asks this object for the next instruction; if none is queued it
 * parks the request (long-poll) until you send one from Telegram or until the
 * poll times out. Resolving the wait is how we "drive" the live session.
 */
class Pilot {
  constructor() {
    this.queue = [];            // instructions you've sent, not yet consumed
    this.waiters = [];          // pending long-poll resolvers
    this.stopRequested = false; // /done was sent
    this.session = null;        // { id, cwd, line } for the active session
    this.expectHeartbeatAck = false; // skip relaying the next (idle) ack
    this.permWaiters = new Map(); // permission id -> resolver
    this.permSeq = 0;           // monotonic permission request id
    // Remote control is OFF until you start it. It never auto-engages: a session
    // only becomes piloted when launched with autostart, or when you send /begin
    // from Telegram. /stop turns it off again mid-session.
    this.engaged = false;
    // Control is bound to exactly one session id. Only that session is piloted;
    // every other Claude CLI (same plugin, same daemon) stays dormant.
    this.boundSessionId = null;
    this.armNext = false;       // /begin sent with no session yet: bind the next
    this.knownSessions = new Map(); // sessionId -> { id, cwd }, recency-ordered
    this.questionWaiters = new Map(); // question id -> { resolve, state }
    this.questionSeq = 0;       // monotonic question request id
    this.pendingQuestion = null;// the AskUserQuestion currently awaiting your reply
  }

  // A session announced itself (SessionStart). Record it, and bind remote control
  // to it if it launched piloted (autostart) or you pre-armed with /begin. An
  // ordinary session is just remembered (so /begin can target it) and never
  // changes engagement or disturbs an already-bound session. Returns { bound }.
  registerSession(info) {
    const id = info && info.session_id;
    if (!id) return { bound: false };
    // Re-insert so iteration order tracks recency (newest last).
    this.knownSessions.delete(id);
    this.knownSessions.set(id, { id, cwd: info.cwd });
    if (info.autostart || this.armNext) {
      this.armNext = false;
      this.bind(id, info.cwd);
      return { bound: true };
    }
    return { bound: false };
  }

  // Bind remote control to one session. All hooks gate on this id.
  bind(sessionId, cwd) {
    this.engaged = true;
    this.boundSessionId = sessionId;
    const known = this.knownSessions.get(sessionId);
    this.session = { id: sessionId, cwd: cwd || (known && known.cwd), line: 0 };
    this.stopRequested = false;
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

  // /begin - start remote control. Bind to the most recently seen session if
  // one exists; otherwise arm so the next session to register gets bound.
  // Returns { armed: true } when waiting for a session, { armed: false } when
  // bound immediately. Takes effect at that session's next turn boundary.
  engage() {
    let last = null;
    for (const s of this.knownSessions.values()) last = s; // newest
    if (last) {
      this.bind(last.id, last.cwd);
      return { armed: false };
    }
    this.armNext = true;
    return { armed: true };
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

  // You sent /clear - drop all queued-but-not-yet-run instructions. Does not
  // touch the current turn or any pending question/permission. Returns the
  // number of instructions discarded.
  clearQueue() {
    const n = this.queue.length;
    this.queue = [];
    return n;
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
