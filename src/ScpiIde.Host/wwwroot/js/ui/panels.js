// Output, SCPI log, Variables / Watch / Call stack panes.
(function (global) {
  'use strict';
  const { escapeHtml } = global.ScpiIde;

  const MAX_LINES = 5000;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---- Output -----------------------------------------------------------------
  class OutputPanel {
    constructor(root, onLocation) {
      this.root = root;
      this.onLocation = onLocation;
    }
    print(kind, text, line) {
      const atBottom = this.root.scrollTop + this.root.clientHeight >= this.root.scrollHeight - 4;
      const div = el('div', 'line ' + kind);
      div.textContent = text;
      if (line) {
        div.append(' ');
        const a = el('a', 'loc', `(行 ${line})`);
        a.onclick = () => this.onLocation(line);
        div.append(a);
      }
      this.root.append(div);
      while (this.root.childElementCount > MAX_LINES) this.root.firstElementChild.remove();
      if (atBottom) this.root.scrollTop = this.root.scrollHeight;
    }
    clear() { this.root.textContent = ''; }
  }

  // ---- SCPI log ------------------------------------------------------------------
  class ScpiLogPanel {
    constructor(table, autoScrollBox) {
      this.tbody = table.querySelector('tbody');
      this.scroller = table.parentElement;
      this.autoScroll = autoScrollBox;
      this.rows = [];
      this.conns = new Map(); // handle → "host:port"
    }
    add(ev) {
      const m = /^connected (.*)$/.exec(ev.text);
      if (ev.dir === 'info' && m) this.conns.set(ev.handle, m[1]);
      const conn = ev.handle ? `#${ev.handle} ${this.conns.get(ev.handle) || ''}` : '';
      const arrow = { tx: '→', rx: '←', err: '✖', info: '·' }[ev.dir] || '';
      const row = { time: ev.time, conn, dir: ev.dir, text: ev.text, ms: ev.dir === 'tx' || ev.dir === 'rx' ? ev.ms.toFixed(1) : '' };
      this.rows.push(row);
      const tr = document.createElement('tr');
      tr.className = ev.dir;
      tr.innerHTML = `<td>${row.time}</td><td>${escapeHtml(conn)}</td><td>${arrow}</td><td>${escapeHtml(row.text)}</td><td>${row.ms}</td>`;
      this.tbody.append(tr);
      if (this.rows.length > MAX_LINES) { this.rows.shift(); this.tbody.firstElementChild.remove(); }
      if (this.autoScroll.checked) this.scroller.scrollTop = this.scroller.scrollHeight;
    }
    clear() { this.rows = []; this.tbody.textContent = ''; }
    toCsv() {
      const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
      return ['time,connection,direction,text,ms']
        .concat(this.rows.map((r) => [r.time, r.conn, r.dir, r.text, r.ms].map(q).join(',')))
        .join('\r\n');
    }
  }

  // ---- variable tree rows ----------------------------------------------------------
  /**
   * Renders a list of {name, value, type, ref} items. `expand(ref)` returns a Promise of child items.
   * `onRemove(index)` adds a remove button (used by Watch).
   */
  function renderItems(container, items, expand, onRemove) {
    container.textContent = '';
    items.forEach((item, i) => container.append(renderItem(item, expand, onRemove ? () => onRemove(i) : null)));
  }

  function renderItem(item, expand, onRemove) {
    const wrap = el('div');
    const row = el('div', 'tree-row');
    const twisty = el('span', 'twisty', item.ref ? '▸' : '');
    const name = el('span', 'name', item.name);
    const value = el('span', 'value ' + (item.type || ''), item.value);
    value.title = item.value;
    row.append(twisty, name, value);
    if (onRemove) {
      const x = el('span', 'remove', '✕');
      x.title = '削除';
      x.onclick = onRemove;
      row.append(x);
    }
    wrap.append(row);
    if (item.ref) {
      let kids = null;
      const toggle = async () => {
        if (kids) { kids.remove(); kids = null; twisty.textContent = '▸'; return; }
        twisty.textContent = '▾';
        kids = el('div', 'tree-children');
        wrap.append(kids);
        try {
          const items = await expand(item.ref);
          if (kids) items.forEach((c) => kids.append(renderItem(c, expand, null)));
        } catch { /* resumed meanwhile */ }
      };
      twisty.onclick = toggle;
      row.ondblclick = toggle;
    }
    return wrap;
  }

  // ---- Debug side panes -------------------------------------------------------------
  class DebugPanes {
    constructor({ variables, watches, watchInput, callstack }, callbacks) {
      this.varsEl = variables;
      this.watchEl = watches;
      this.stackEl = callstack;
      this.cb = callbacks; // { scope(frame), evaluate(exprs, frame), children(ref), frameSelected(frame) }
      this.watchList = [];
      this.frame = 0;
      this.stack = [];
      this.paused = false;

      watchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && watchInput.value.trim()) {
          this.watchList.push(watchInput.value.trim());
          watchInput.value = '';
          this.cb.watchesChanged(this.watchList);
          this.refreshWatches();
        }
      });
      this.clear();
    }

    setWatches(list) { this.watchList = list.slice(); this.refreshWatches(); }

    clear() {
      this.paused = false;
      this.stack = [];
      this.varsEl.innerHTML = '<div class="hint">一時停止中に表示されます</div>';
      this.stackEl.innerHTML = '';
      this.refreshWatches();
    }

    async showPaused(stack) {
      this.paused = true;
      this.stack = stack;
      this.frame = 0;
      this.renderStack();
      await Promise.all([this.refreshVariables(), this.refreshWatches()]);
    }

    renderStack() {
      this.stackEl.textContent = '';
      this.stack.forEach((f, i) => {
        const row = el('div', 'frame' + (i === this.frame ? ' selected' : ''));
        row.append(el('span', 'fn', f.name), el('span', 'ln', `行 ${f.line}`));
        row.onclick = () => this.selectFrame(i);
        this.stackEl.append(row);
      });
    }

    async selectFrame(i) {
      this.frame = i;
      this.renderStack();
      this.cb.frameSelected(i, this.stack[i]);
      await Promise.all([this.refreshVariables(), this.refreshWatches()]);
    }

    async refreshVariables() {
      if (!this.paused) return;
      try {
        const items = await this.cb.scope(this.frame);
        if (!items.length) this.varsEl.innerHTML = '<div class="hint">(変数なし)</div>';
        else renderItems(this.varsEl, items, this.cb.children);
      } catch { /* resumed */ }
    }

    async refreshWatches() {
      const remove = (i) => {
        this.watchList.splice(i, 1);
        this.cb.watchesChanged(this.watchList);
        this.refreshWatches();
      };
      if (!this.paused || !this.watchList.length) {
        renderItems(this.watchEl, this.watchList.map((w) => ({ name: w, value: this.paused ? '' : '—', type: 'undefined' })), null, remove);
        return;
      }
      try {
        const items = await this.cb.evaluate(this.watchList, this.frame);
        renderItems(this.watchEl, items, this.cb.children, remove);
      } catch { /* resumed */ }
    }
  }

  // ---- splitters & tabs ----------------------------------------------------------------
  function initSplitters() {
    document.querySelectorAll('.splitter').forEach((sp) => {
      const target = document.getElementById(sp.dataset.target);
      const horizontal = sp.classList.contains('h');
      sp.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const start = horizontal ? e.clientY : e.clientX;
        const size = horizontal ? target.offsetHeight : target.offsetWidth;
        sp.classList.add('dragging');
        const move = (ev) => {
          const d = (horizontal ? ev.clientY : ev.clientX) - start;
          const v = Math.max(60, size - d);
          target.style[horizontal ? 'height' : 'width'] = v + 'px';
        };
        const up = () => {
          sp.classList.remove('dragging');
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          try { localStorage.setItem('scpiide.size.' + sp.dataset.target, target.style[horizontal ? 'height' : 'width']); } catch { /* ignore */ }
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
      try {
        const saved = localStorage.getItem('scpiide.size.' + sp.dataset.target);
        if (saved) target.style[horizontal ? 'height' : 'width'] = saved;
      } catch { /* ignore */ }
    });
  }

  function initTabs(onShow) {
    const tabs = document.querySelectorAll('.tab');
    tabs.forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
    function showTab(name) {
      tabs.forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
      document.querySelectorAll('.tab-body').forEach((b) => b.classList.toggle('active', b.id === 'tab-' + name));
      document.querySelectorAll('.tab-tools').forEach((b) => { b.hidden = b.dataset.for !== name; });
      if (onShow) onShow(name);
    }
    return showTab;
  }

  Object.assign(global.ScpiIde, { OutputPanel, ScpiLogPanel, DebugPanes, initSplitters, initTabs });
})(globalThis);
