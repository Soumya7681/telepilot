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
  }

  setSession(info) {
    this.session = { id: info.session_id, cwd: info.cwd, line: 0 };
    this.stopRequested = false;
  }

  // You sent an instruction from Telegram.
  pushInstruction(text) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ action: 'continue', instruction: text });
    else this.queue.push(text);
  }

  // You sent /done - let the session stop at the next turn boundary.
  requestStop() {
    this.stopRequested = true;
    let w;
    while ((w = this.waiters.shift())) w({ action: 'stop' });
  }

  // Called by /turn-ended. Resolves to { action: 'continue'|'stop'|'wait', instruction? }.
  nextInstruction(timeoutMs) {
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
}

module.exports = Pilot;
