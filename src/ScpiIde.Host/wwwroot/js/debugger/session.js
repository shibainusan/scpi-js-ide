// Main-thread side of a script run: owns the worker and shared buffers, forwards
// SCPI RPCs to the host, and exposes debugger controls to the UI.
(function (global) {
  'use strict';

  const C_STOP = 0, C_PAUSE = 1, M_FULL = 2, M_LEN = 3, M_TOTAL = 4, C_SLEEP = 5;
  const MAIL_SIZE = 1 << 20; // 1 MiB per chunk
  const encoder = new TextEncoder();

  class DebugSession {
    /**
     * @param {object} opts
     *   program            result of ScpiIde.instrument()
     *   debug              true = honour breakpoints/stepping
     *   breakpoints        Iterable<number> of 1-based lines
     *   breakOnException   boolean
     *   handlers           { print(kind,text), paused(info), resumed(), ended(info) }
     */
    constructor(opts) {
      this.program = opts.program;
      this.debug = !!opts.debug;
      this.handlers = opts.handlers;
      this.state = 'idle';            // idle | running | paused | ended
      this.handles = new Set();       // TCP handles opened by this run

      this.ctrl = new Int32Array(new SharedArrayBuffer(16 * 4));
      this.mail = new Uint8Array(new SharedArrayBuffer(MAIL_SIZE));
      this.bp = new Uint8Array(new SharedArrayBuffer(this.program.lines + 2));
      this.setBreakpoints(opts.breakpoints || []);
      this.breakOnException = !!opts.breakOnException;

      this._outbox = null;            // remaining chunks of a message being sent
      this._commandQueue = [];        // debugger commands waiting for the worker
      this._commandInFlight = null;
      this._nextReq = 1;
    }

    start() {
      this.worker = new Worker('js/debugger/worker.js');
      this.worker.onmessage = (e) => this._onWorker(e.data);
      this.worker.onerror = (e) => {
        e.preventDefault();
        this.handlers.print('err', `Worker エラー: ${e.message}`);
        this._end({ ok: false, error: { name: 'Error', message: e.message } });
      };
      this.state = 'running';
      this.worker.postMessage({
        type: 'start',
        code: this.program.code,
        sites: this.program.sites,
        fns: this.program.fns,
        debug: this.debug,
        breakOnException: this.breakOnException,
        ctrl: this.ctrl.buffer,
        mail: this.mail.buffer,
        bp: this.bp.buffer,
      });
    }

    // ---- controls ----------------------------------------------------------
    setBreakpoints(lines) {
      this.bp.fill(0);
      for (const l of lines) if (l >= 0 && l < this.bp.length) this.bp[l] = 1;
    }

    pause() {
      if (this.state === 'running') Atomics.store(this.ctrl, C_PAUSE, 1);
    }

    /** mode: 'continue' | 'over' | 'into' | 'out' */
    resume(mode) {
      if (this.state !== 'paused') return;
      this.state = 'running';
      this._rejectCommands('resumed');
      this._command({ cmd: 'resume', mode }, true);
    }

    stop() {
      if (this.state === 'ended') return;
      Atomics.store(this.ctrl, C_STOP, 1);
      Atomics.notify(this.ctrl, M_FULL);
      Atomics.notify(this.ctrl, C_SLEEP);
      this._rejectCommands('stopped');
      // If the script is stuck where no hook runs (e.g. a long builtin call), kill it.
      clearTimeout(this._killTimer);
      this._killTimer = setTimeout(() => {
        if (this.state !== 'ended') {
          this.handlers.print('warn', 'スクリプトが応答しないため強制終了しました');
          this._end({ ok: false, stopped: true });
        }
      }, 1500);
    }

    // ---- inspection (only while paused) -------------------------------------
    scope(frame) { return this._command({ cmd: 'scope', frame }); }
    evaluate(exprs, frame) { return this._command({ cmd: 'eval', exprs, frame }); }
    children(ref) { return this._command({ cmd: 'children', ref }); }

    _command(msg, noReply) {
      if (this.state === 'ended') return Promise.reject(new Error('ended'));
      return new Promise((resolve, reject) => {
        msg.req = this._nextReq++;
        this._commandQueue.push({ msg, resolve, reject, noReply });
        this._pumpCommands();
      });
    }

    _pumpCommands() {
      if (this._commandInFlight || !this._commandQueue.length) return;
      if (this.state !== 'paused' && this._commandQueue[0].msg.cmd !== 'resume') return;
      const c = this._commandQueue.shift();
      this._commandInFlight = c.noReply ? null : c;
      this._sendMail(c.msg);
      if (c.noReply) c.resolve();
    }

    _rejectCommands(why) {
      for (const c of this._commandQueue) c.reject(new Error(why));
      this._commandQueue = [];
      // The worker is still processing the in-flight command (it may even be doing an RPC
      // for a watch expression), so keep blocking the mailbox until its reply arrives.
      if (this._commandInFlight) this._commandInFlight.reject(new Error(why));
    }

    // ---- mail (main → worker) ------------------------------------------------
    _sendMail(obj) {
      const bytes = encoder.encode(JSON.stringify(obj));
      this._outbox = { bytes, offset: 0 };
      this._sendChunk();
    }

    _sendChunk() {
      const ob = this._outbox;
      if (!ob) return;
      const len = Math.min(MAIL_SIZE, ob.bytes.length - ob.offset);
      this.mail.set(ob.bytes.subarray(ob.offset, ob.offset + len), 0);
      ob.offset += len;
      if (ob.offset >= ob.bytes.length) this._outbox = null;
      this.ctrl[M_LEN] = len;
      this.ctrl[M_TOTAL] = ob.bytes.length;
      Atomics.store(this.ctrl, M_FULL, 1);
      Atomics.notify(this.ctrl, M_FULL);
    }

    // ---- worker messages ----------------------------------------------------
    _onWorker(m) {
      if (this.state === 'ended') return;
      switch (m.type) {
        case 'print':
          this.handlers.print(m.kind, m.text);
          break;
        case 'mailAck':
          this._sendChunk();
          break;
        case 'rpc':
          this._rpc(m.op, m.args);
          break;
        case 'paused':
          this.state = 'paused';
          this.handlers.paused(m);
          this._pumpCommands();
          break;
        case 'resumed':
          this.state = 'running';
          this.handlers.resumed();
          break;
        case 'reply': {
          const c = this._commandInFlight;
          this._commandInFlight = null;
          if (c && c.msg.req === m.req) c.resolve(m.items);
          this._pumpCommands();
          break;
        }
        case 'done':
          this._end(m);
          break;
      }
    }

    async _rpc(op, args) {
      let reply;
      try {
        const result = await host.call(op, args);
        if (op === 'io.connect' && result) {
          if (this.state === 'ended') { host.call('io.close', { handle: result.handle }).catch(() => {}); return; }
          this.handles.add(result.handle);
        }
        if (op === 'io.close') this.handles.delete(args.handle);
        reply = { ok: true, result };
      } catch (e) {
        reply = { ok: false, error: e.message, name: e.name };
      }
      if (this.state === 'ended' || Atomics.load(this.ctrl, C_STOP)) return;
      this._sendMail(reply);
    }

    async _end(info) {
      if (this.state === 'ended') return;
      this.state = 'ended';
      clearTimeout(this._killTimer);
      this._rejectCommands('ended');
      this._commandInFlight = null;
      try { this.worker.terminate(); } catch { /* ignore */ }
      // Close every connection the script left open.
      for (const h of this.handles) await host.call('io.close', { handle: h }).catch(() => {});
      this.handles.clear();
      this.handlers.ended(info);
    }
  }

  global.ScpiIde.DebugSession = DebugSession;
})(globalThis);
