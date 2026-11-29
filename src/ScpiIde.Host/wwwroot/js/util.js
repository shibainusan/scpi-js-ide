// Shared helpers.
(function (global) {
  'use strict';

  /** Short, human readable rendering of any JS value (for Output / Variables / Watch). */
  function formatValue(v, depth = 0) {
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'string') return depth === 0 ? v : JSON.stringify(v);
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
    if (t === 'symbol') return v.toString();
    if (t === 'function') return `ƒ ${v.name || '(anonymous)'}()`;
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (v instanceof Date) return v.toISOString();
    if (depth > 2) return Array.isArray(v) ? `Array(${v.length})` : '{…}';
    if (ArrayBuffer.isView(v)) {
      const head = Array.from(v.slice(0, 20), (x) => String(x)).join(', ');
      return `${v.constructor.name}(${v.length}) [${head}${v.length > 20 ? ', …' : ''}]`;
    }
    if (Array.isArray(v)) {
      const head = v.slice(0, 20).map((x) => formatValue(x, depth + 1)).join(', ');
      return `(${v.length}) [${head}${v.length > 20 ? ', …' : ''}]`;
    }
    if (v instanceof Map) return `Map(${v.size})`;
    if (v instanceof Set) return `Set(${v.size})`;
    if (v && typeof v.__describe === 'function') return v.__describe();
    try {
      const keys = Object.keys(v);
      const body = keys.slice(0, 10).map((k) => `${k}: ${formatValue(v[k], depth + 1)}`).join(', ');
      const name = v.constructor && v.constructor !== Object ? v.constructor.name + ' ' : '';
      return `${name}{${body}${keys.length > 10 ? ', …' : ''}}`;
    } catch {
      return Object.prototype.toString.call(v);
    }
  }

  /** Expandable children of a value, for the Variables tree. Returns null for primitives. */
  function childrenOf(v) {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return null;
    if (typeof v === 'function') return null;
    const out = [];
    if (ArrayBuffer.isView(v) || Array.isArray(v)) {
      const n = Math.min(v.length, 500);
      for (let i = 0; i < n; i++) out.push([String(i), v[i]]);
      if (v.length > n) out.push(['…', `${v.length - n} more`]);
      out.push(['length', v.length]);
      return out;
    }
    if (v instanceof Map) {
      for (const [k, x] of v) out.push([formatValue(k, 1), x]);
      return out;
    }
    if (v instanceof Set) {
      let i = 0;
      for (const x of v) out.push([String(i++), x]);
      return out;
    }
    for (const k of Object.keys(v)) {
      if (k.startsWith('_')) continue;
      try { out.push([k, v[k]]); } catch (e) { out.push([k, e]); }
    }
    return out;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  global.ScpiIde = global.ScpiIde || {};
  Object.assign(global.ScpiIde, { formatValue, childrenOf, escapeHtml, base64ToBytes });
})(globalThis);
