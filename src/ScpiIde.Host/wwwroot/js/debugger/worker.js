// Script runner (Web Worker).
//
// The instrumented user script runs here synchronously. Everything that has to
// wait – SCPI I/O, sleep(), and being paused in the debugger – blocks on
// Atomics.wait() over a SharedArrayBuffer shared with the main thread:
//
//   ctrl (Int32Array)          see C_* indices below
//   mail (Uint8Array)          main → worker JSON messages (chunked)
//   bp   (Uint8Array)          bp[line] = 1 when a breakpoint is set (updated live)
//
// worker → main uses ordinary postMessage().
'use strict';
importScripts('../util.js');

const C_STOP = 0;    // 1 = stop requested
const C_PAUSE = 1;   // 1 = pause requested
const M_FULL = 2;    // 1 = mail holds an unread chunk
const M_LEN = 3;     // byte length of the current chunk
const M_TOTAL = 4;   // total byte length of the message
const C_SLEEP = 5;   // futex used by sleep()

const { formatValue, childrenOf } = self.ScpiIde;
const decoder = new TextDecoder();

let ctrl, mail, bp, sites, fns, debugMode, breakOnException;
const frames = [];
let step = null;            // { mode: 'into'|'over'|'out', depth }
let lastException = null;  // { err, site, fn }
let objects = new Map();    // object refs for the Variables tree, valid while paused
let nextRef = 1;

class StopSignal extends Error {
  constructor() { super('スクリプトは停止されました'); this.name = 'StopSignal'; }
}

// ---- main-thread mail ------------------------------------------------------

function waitMail() {
  let buf = null;
  let got = 0;
  for (;;) {
    while (Atomics.load(ctrl, M_FULL) === 0) {
      if (Atomics.load(ctrl, C_STOP)) throw new StopSignal();
      Atomics.wait(ctrl, M_FULL, 0, 250);
    }
    const len = ctrl[M_LEN];
    const total = ctrl[M_TOTAL];
    if (!buf) buf = new Uint8Array(total);
    buf.set(mail.subarray(0, len), got);
    got += len;
    Atomics.store(ctrl, M_FULL, 0);
    if (got >= total) break;
    postMessage({ type: 'mailAck' });
  }
  return JSON.parse(decoder.decode(buf));
}

/** Blocking call into the host (via the main thread). */
function rpc(op, args) {
  if (Atomics.load(ctrl, C_STOP)) throw new StopSignal();
  postMessage({ type: 'rpc', op, args });
  const r = waitMail();
  if (!r.ok) {
    const e = new Error(r.error);
    e.name = r.name || 'HostError';
    throw e;
  }
  return r.result;
}

function sleep(ms) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  for (;;) {
    if (Atomics.load(ctrl, C_STOP)) throw new StopSignal();
    const left = end - Date.now();
    if (left <= 0) return;
    Atomics.wait(ctrl, C_SLEEP, 0, Math.min(left, 250));
  }
}

// ---- SCPI API (synchronous) ---------------------------------------------------

const TYPED = {
  int8: [Int8Array, 'getInt8'], uint8: [Uint8Array, 'getUint8'],
  int16: [Int16Array, 'getInt16'], uint16: [Uint16Array, 'getUint16'],
  int32: [Int32Array, 'getInt32'], uint32: [Uint32Array, 'getUint32'],
  float32: [Float32Array, 'getFloat32'], float64: [Float64Array, 'getFloat64'],
};

class ScpiError extends Error {
  constructor(message, errors) { super(message); this.name = 'ScpiError'; this.errors = errors || []; }
}

class Instrument {
  constructor(info, opts) {
    this.handle = info.handle;
    this.name = info.name;   // "host:port" or VISA resource string
    this.kind = info.kind;   // 'tcp' | 'visa'
    this.timeout = opts.timeout ?? 5000;
    this.terminator = opts.terminator ?? '\n';
    this.closed = false;
  }
  __describe() { return `Instrument(${this.name}${this.closed ? ', closed' : ''})`; }
  _call(op, args) {
    if (this.closed) throw new Error(`${this.name} は既に閉じられています`);
    return rpc(op, Object.assign({ handle: this.handle, timeout: this.timeout }, args));
  }
  /** Send a command (terminator appended). */
  write(cmd) { this._call('io.write', { data: String(cmd) + this.terminator }); }
  /** Read one response line. */
  read() { return this._call('io.read', {}); }
  /** Send a command and read one response line. */
  query(cmd) { return this._call('io.query', { data: String(cmd) + this.terminator }); }
  queryNumber(cmd) {
    const s = this.query(cmd);
    const v = Number(s.trim());
    if (s.trim() === '' || Number.isNaN(v)) throw new ScpiError(`数値ではない応答: "${s}" (${cmd})`);
    return v;
  }
  queryNumbers(cmd) {
    const s = this.query(cmd);
    if (s.trim() === '') return [];
    return s.split(',').map((x) => {
      const v = Number(x.trim());
      if (Number.isNaN(v)) throw new ScpiError(`数値ではない要素: "${x}" (${cmd})`);
      return v;
    });
  }
  /** IEEE 488.2 binary block as Uint8Array. */
  queryBlock(cmd) {
    const b64 = this._call('io.queryBlock', { data: cmd == null ? null : String(cmd) + this.terminator });
    return self.ScpiIde.base64ToBytes(b64);
  }
  /** IEEE 488.2 binary block converted to a typed array. */
  queryBinary(cmd, type = 'uint8', littleEndian = true) {
    const t = TYPED[type];
    if (!t) throw new Error(`未知の型: ${type}`);
    const [Ctor, getter] = t;
    const bytes = this.queryBlock(cmd);
    const size = Ctor.BYTES_PER_ELEMENT;
    const n = Math.floor(bytes.length / size);
    const out = new Ctor(n);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, n * size);
    for (let i = 0; i < n; i++) out[i] = dv[getter](i * size, littleEndian);
    return out;
  }
  /** Wait for operation complete (*OPC?). */
  opc() { this.query('*OPC?'); }
  /** Drain SYST:ERR? and return the error strings. */
  errors(max = 100) {
    const list = [];
    for (let i = 0; i < max; i++) {
      const e = this.query('SYST:ERR?');
      if (/^\s*[+]?0\s*,/.test(e)) break;
      list.push(e);
    }
    return list;
  }
  /** Throw ScpiError if the error queue is not empty. */
  checkErrors() {
    const list = this.errors();
    if (list.length) throw new ScpiError(`測定器エラー:\n  ${list.join('\n  ')}`, list);
  }
  /** Discard unread input. */
  clear() { return this._call('io.clear', {}); }
  close() {
    if (this.closed) return;
    this.closed = true;
    rpc('io.close', { handle: this.handle });
  }
}

function emit(kind, args) {
  postMessage({ type: 'print', kind, text: args.map((a) => formatValue(a)).join(' ') });
}

const api = {
  scpi: {
    /**
     * Open an instrument.
     *   scpi.open("192.168.0.10", 5025, opts)   raw TCP socket (SCPI over TCP)
     *   scpi.open("GPIB0::22::INSTR", opts)     VISA resource (GPIB, USB-TMC, serial, VXI-11 ...)
     */
    open(address, port = 5025, opts = {}) {
      if (port !== null && typeof port === 'object') { opts = port; port = 5025; }
      opts = opts || {};
      const info = rpc('io.connect', { address: String(address), port: Number(port), timeout: opts.timeout ?? 5000 });
      return new Instrument(info, opts);
    },
    /** List VISA resources, e.g. scpi.find("GPIB?*INSTR"). Requires NI-VISA / Keysight VISA. */
    find(expr = '?*INSTR') { return rpc('visa.find', { expr: String(expr) }); },
    ScpiError,
    Instrument,
  },
  print: (...a) => emit('out', a),
  warn: (...a) => emit('warn', a),
  sleep,
  console: {
    log: (...a) => emit('out', a), info: (...a) => emit('out', a), debug: (...a) => emit('out', a),
    warn: (...a) => emit('warn', a), error: (...a) => emit('err', a),
  },
};

// ---- debugger hooks -----------------------------------------------------------

function describeValue(name, v) {
  const item = { name, value: typeof v === 'string' ? JSON.stringify(v) : formatValue(v), type: v === null ? 'null' : typeof v };
  const kids = childrenOf(v);
  if (kids && kids.length) {
    item.ref = nextRef++;
    objects.set(item.ref, v);
  }
  return item;
}

function scopeItems(frameIndex) {
  const f = frames[frames.length - 1 - frameIndex];
  if (!f || f.site < 0 || !f.ev) return [];
  return sites[f.site].names.map((name) => {
    try {
      return describeValue(name, f.ev(name));
    } catch (e) {
      return { name, value: e instanceof ReferenceError ? '<未初期化>' : `<${e.name}>`, type: 'uninit' };
    }
  });
}

function evaluate(expr, frameIndex) {
  const f = frames[frames.length - 1 - frameIndex];
  try {
    const v = f && f.ev ? f.ev(expr) : (0, eval)(expr);
    return describeValue(expr, v);
  } catch (e) {
    if (e instanceof StopSignal) throw e;
    return { name: expr, value: `${e.name}: ${e.message}`, type: 'error' };
  }
}

function stackInfo() {
  const out = [];
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i];
    const s = sites[f.site];
    out.push({ name: fns[f.fn].name, line: s ? s.line : fns[f.fn].line, col: s ? s.col : 0 });
  }
  return out;
}

function errorInfo(err) {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: 'throw ' + formatValue(err) };
}

function pauseHere(reason, extra) {
  step = null;
  objects = new Map();
  nextRef = 1;
  postMessage(Object.assign({ type: 'paused', reason, stack: stackInfo() }, extra || {}));
  for (;;) {
    const msg = waitMail();
    switch (msg.cmd) {
      case 'scope':
        postMessage({ type: 'reply', req: msg.req, items: scopeItems(msg.frame | 0) });
        break;
      case 'eval':
        postMessage({ type: 'reply', req: msg.req, items: msg.exprs.map((x) => evaluate(x, msg.frame | 0)) });
        break;
      case 'children': {
        const v = objects.get(msg.ref);
        const kids = childrenOf(v) || [];
        postMessage({ type: 'reply', req: msg.req, items: kids.map(([k, x]) => describeValue(k, x)) });
        break;
      }
      case 'resume':
        Atomics.store(ctrl, C_PAUSE, 0);
        step = msg.mode === 'continue' ? null : { mode: msg.mode, depth: frames.length };
        objects = new Map();
        postMessage({ type: 'resumed' });
        return;
      default:
        postMessage({ type: 'reply', req: msg.req, items: [] });
    }
  }
}

const dbg = {
  /** Statement hook. */
  s(siteId, ev) {
    const f = frames[frames.length - 1];
    f.site = siteId;
    f.ev = ev;
    if (Atomics.load(ctrl, C_STOP)) throw new StopSignal();
    if (!debugMode) return;

    let reason = null;
    if (Atomics.load(ctrl, C_PAUSE)) reason = 'pause';
    else if (step) {
      const d = frames.length;
      if (step.mode === 'into' || (step.mode === 'over' && d <= step.depth) || (step.mode === 'out' && d < step.depth)) reason = 'step';
    }
    if (!reason) {
      const s = sites[siteId];
      if (s.bp && bp[s.line]) reason = 'breakpoint';
    }
    if (reason) pauseHere(reason);
  },
  /** Function entry. */
  e(fnId) { frames.push({ fn: fnId, site: -1, ev: null }); },
  /** Function exit. */
  l() { frames.pop(); },
  /** Exception leaving a function. */
  x(err) {
    if (err instanceof StopSignal) return;
    if (lastException && lastException.err === err) return;
    const f = frames[frames.length - 1];
    lastException = { err, site: f ? f.site : -1 };
    if (debugMode && breakOnException) pauseHere('exception', { error: errorInfo(err) });
  },
};

// ---- entry point --------------------------------------------------------------

self.onmessage = (e) => {
  const m = e.data;
  if (m.type !== 'start') return;
  ctrl = new Int32Array(m.ctrl);
  mail = new Uint8Array(m.mail);
  bp = new Uint8Array(m.bp);
  sites = m.sites;
  fns = m.fns;
  debugMode = m.debug;
  breakOnException = m.breakOnException;
  run(m.code);
};

async function run(code) {
  let fn;
  try {
    fn = new Function('__dbg', 'scpi', 'print', 'warn', 'sleep', 'console', code);
  } catch (err) {
    postMessage({ type: 'done', ok: false, error: errorInfo(err) });
    return;
  }
  try {
    const result = await fn(dbg, api.scpi, api.print, api.warn, api.sleep, api.console);
    postMessage({ type: 'done', ok: true, result: result === undefined ? undefined : formatValue(result) });
  } catch (err) {
    if (err instanceof StopSignal) {
      postMessage({ type: 'done', ok: false, stopped: true });
      return;
    }
    const at = lastException && lastException.err === err && lastException.site >= 0 ? sites[lastException.site] : null;
    postMessage({
      type: 'done', ok: false,
      error: errorInfo(err),
      line: at ? at.line : undefined,
      col: at ? at.col : undefined,
    });
  }
}
