// Application glue: toolbar, run/debug control, files, persistence, shortcuts.
(function (global) {
  'use strict';
  const S = global.ScpiIde;

  const STORE = {
    get(key, def) { try { const v = localStorage.getItem('scpiide.' + key); return v == null ? def : JSON.parse(v); } catch { return def; } },
    set(key, v) { try { localStorage.setItem('scpiide.' + key, JSON.stringify(v)); } catch { /* ignore */ } },
  };

  const DEFAULT_SCRIPT = `// SCPI.js — 測定器リモート制御スクリプト
// F5: デバッグ実行 / F9: ブレークポイント / F10: ステップオーバー / F11: ステップイン
// テスト用疑似測定器: dotnet run --project tools/FakeInstrument

const inst = scpi.open("127.0.0.1", 5025, { timeout: 3000 });
print("IDN:", inst.query("*IDN?"));

inst.write("*RST");
inst.write("VOLT 2.5");
inst.write("OUTP ON");

for (let i = 0; i < 5; i++) {
  const v = inst.queryNumber("MEAS:VOLT?");
  print(\`#\${i}: \${v.toFixed(6)} V\`);
  sleep(200);
}

inst.checkErrors();
inst.close();
`;

  const app = {
    session: null,
    doc: { path: null, name: 'untitled.js', dirty: false },
    pendingStart: null,

    init() {
      const $ = (id) => document.getElementById(id);
      this.$ = $;

      this.output = new S.OutputPanel($('output'), (line) => this.editor.reveal(line));
      this.scpiLog = new S.ScpiLogPanel($('scpilog'), $('logAutoScroll'));
      this.console = new S.ScpiConsole();
      this.showTab = S.initTabs();
      S.initSplitters();

      this.editor = new S.Editor($('editor'), {
        changed: () => this.onEdited(),
        breakpointsChanged: () => this.onBreakpointsChanged(),
        evalHover: (expr) => this.evalHover(expr),
      });

      this.panes = new S.DebugPanes(
        { variables: $('variables'), watches: $('watches'), watchInput: $('watchInput'), callstack: $('callstack') },
        {
          scope: (f) => this.session.scope(f),
          evaluate: (exprs, f) => this.session.evaluate(exprs, f),
          children: (ref) => this.session.children(ref),
          frameSelected: (i, frame) => this.editor.showExecution(this.currentLine, i === 0 ? null : frame.line),
          watchesChanged: (list) => STORE.set('watches', list),
        });
      this.panes.setWatches(STORE.get('watches', []));

      // Restore document.
      const saved = STORE.get('doc', null);
      this.loading = true;
      this.editor.value = saved ? saved.content : DEFAULT_SCRIPT;
      this.loading = false;
      if (saved) this.doc = { path: saved.path, name: saved.name, dirty: saved.dirty };
      this.editor.setBreakpoints(STORE.get('breakpoints', []));
      this.updateTitle();
      this.editor.checkSyntax();

      $('breakOnException').checked = STORE.get('breakOnException', false);
      $('breakOnException').onchange = (e) => STORE.set('breakOnException', e.target.checked);

      document.querySelectorAll('#toolbar [data-cmd]').forEach((b) => b.addEventListener('click', () => this.command(b.dataset.cmd)));
      $('clearOutput').onclick = () => this.output.clear();
      $('clearLog').onclick = () => this.scpiLog.clear();
      $('saveLog').onclick = () => this.saveLog();
      $('samples').onchange = (e) => { const v = e.target.value; e.target.value = ''; if (v) this.openSample(v); };
      this.loadSampleList();

      host.on('io', (ev) => this.scpiLog.add(ev));
      window.addEventListener('keydown', (e) => this.onKey(e), true);
      window.addEventListener('beforeunload', () => this.persist());

      if (!host.available) this.banner('ScpiIde.exe の外で開かれているため TCP 通信は使えません (UI 確認のみ)。');
      else if (!global.crossOriginIsolated) this.banner('SharedArrayBuffer が使えないためスクリプトを実行できません (COOP/COEP ヘッダを確認してください)。');

      this.setState('idle');
      this.editor.focus();
    },

    banner(text) {
      const b = this.$('banner');
      b.textContent = text;
      b.hidden = false;
    },

    // ---- state ----------------------------------------------------------------
    setState(state, detail) {
      this.state = state;
      const st = this.$('status');
      st.className = state === 'running' ? 'running' : state === 'paused' ? 'paused' : '';
      this.$('state').textContent = {
        idle: '準備完了', running: detail || '実行中…', paused: detail || '一時停止',
      }[state];
      const can = {
        run: state === 'idle', debug: state !== 'running', pause: state === 'running' && this.session && this.session.debug,
        stepOver: state !== 'running', stepInto: state !== 'running', stepOut: state === 'paused',
        stop: state !== 'idle', new: state === 'idle', open: state === 'idle',
      };
      document.querySelectorAll('#toolbar [data-cmd]').forEach((b) => {
        if (b.dataset.cmd in can) b.disabled = !can[b.dataset.cmd];
      });
      this.$('samples').disabled = state !== 'idle';
      const dbg = document.querySelector('[data-cmd=debug]');
      dbg.textContent = state === 'paused' ? '▶ 続行' : '▶ デバッグ';
      dbg.title = state === 'paused' ? '続行 (F5)' : 'デバッグ開始 (F5)';
    },

    command(cmd) {
      const s = this.session;
      const paused = s && s.state === 'paused';
      switch (cmd) {
        case 'new': return this.newFile();
        case 'open': return this.openFile();
        case 'save': return this.saveFile(false);
        case 'saveAs': return this.saveFile(true);
        case 'run': if (!s) this.start(false); return;
        case 'debug': if (paused) s.resume('continue'); else if (!s) this.start(true); return;
        case 'pause': if (s) s.pause(); return;
        case 'stepOver': if (paused) s.resume('over'); else if (!s) this.start(true, true); return;
        case 'stepInto': if (paused) s.resume('into'); else if (!s) this.start(true, true); return;
        case 'stepOut': if (paused) s.resume('out'); return;
        case 'stop': if (s) s.stop(); return;
        case 'toggleBreakpoint': this.editor.toggleBreakpoint(); return;
      }
    },

    onKey(e) {
      const k = e.key;
      const ctrl = e.ctrlKey || e.metaKey;
      let cmd = null;
      if (k === 'F5') cmd = e.shiftKey ? 'stop' : ctrl ? 'run' : 'debug';
      else if (k === 'F6') cmd = 'pause';
      else if (k === 'F9') cmd = 'toggleBreakpoint';
      else if (k === 'F10') cmd = 'stepOver';
      else if (k === 'F11') cmd = e.shiftKey ? 'stepOut' : 'stepInto';
      else if (ctrl && !e.altKey) {
        const lk = k.toLowerCase();
        if (lk === 's') cmd = e.shiftKey ? 'saveAs' : 'save';
        else if (lk === 'o') cmd = 'open';
        else if (lk === 'n') cmd = 'new';
      }
      if (!cmd) return;
      e.preventDefault();
      e.stopPropagation();
      const btn = document.querySelector(`#toolbar [data-cmd=${cmd}]`);
      if (btn && btn.disabled) return;
      this.command(cmd);
    },

    // ---- run / debug ------------------------------------------------------------
    start(debug, pauseAtStart) {
      if (this.session) return;
      if (!global.crossOriginIsolated) { this.output.print('err', 'SharedArrayBuffer が使えないため実行できません'); return; }
      const program = S.instrument(this.editor.value);
      this.editor.checkSyntax();
      if (program.error) {
        this.output.print('err', `構文エラー: ${program.error.message}`, program.error.line);
        this.editor.showError(program.error.line);
        this.showTab('output');
        return;
      }
      this.persist();
      this.editor.clearExecution();
      this.panes.clear();
      this.output.print('sys', `── ${debug ? 'デバッグ' : '実行'}開始: ${this.doc.name}  ${new Date().toLocaleTimeString()} ──`);
      this.showTab('output');
      this.startedAt = performance.now();

      const session = new S.DebugSession({
        program,
        debug,
        breakpoints: this.editor.breakpointLines(),
        breakOnException: this.$('breakOnException').checked,
        handlers: {
          print: (kind, text) => this.output.print(kind, text),
          paused: (m) => this.onPaused(m),
          resumed: () => this.onResumed(),
          ended: (info) => this.onEnded(info),
        },
      });
      this.session = session;
      this.editor.setReadOnly(true);
      session.start();
      if (pauseAtStart) session.pause();
      this.setState('running', debug ? 'デバッグ実行中…' : '実行中…');
    },

    onPaused(m) {
      clearTimeout(this.resumeTimer);
      const top = m.stack[0];
      this.currentLine = top ? top.line : null;
      const why = { breakpoint: 'ブレークポイント', step: 'ステップ', pause: '一時停止', exception: '例外' }[m.reason] || m.reason;
      this.setState('paused', `一時停止 (${why}) — 行 ${this.currentLine}`);
      this.editor.showExecution(this.currentLine);
      if (m.reason === 'exception' && m.error) this.output.print('err', `例外: ${m.error.name}: ${m.error.message}`, this.currentLine);
      this.panes.showPaused(m.stack);
    },

    onResumed() {
      this.setState('running', 'デバッグ実行中…');
      // Avoid flicker while stepping: only clear if we don't pause again soon.
      clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => {
        if (this.session && this.session.state === 'running') { this.editor.clearExecution(); this.panes.clear(); }
      }, 150);
    },

    onEnded(info) {
      clearTimeout(this.resumeTimer);
      const secs = ((performance.now() - this.startedAt) / 1000).toFixed(2);
      this.session = null;
      this.editor.setReadOnly(false);
      this.editor.clearExecution();
      this.panes.clear();
      if (info.ok) {
        if (info.result !== undefined) this.output.print('out', `戻り値: ${info.result}`);
        this.output.print('sys', `── 終了 (${secs} s) ──`);
      } else if (info.stopped) {
        this.output.print('warn', `── 停止しました (${secs} s) ──`);
      } else {
        const err = info.error || { name: 'Error', message: '不明なエラー' };
        this.output.print('err', `${err.name}: ${err.message}`, info.line);
        this.output.print('sys', `── エラー終了 (${secs} s) ──`);
        if (info.line) this.editor.showError(info.line);
      }
      this.setState('idle');
    },

    async evalHover(expr) {
      const s = this.session;
      if (!s || s.state !== 'paused') return null;
      try {
        const [item] = await s.evaluate([expr], this.panes.frame);
        return item && item.type !== 'error' ? item.value : null;
      } catch { return null; }
    },

    onBreakpointsChanged() {
      if (!this.editor) return;
      const lines = this.editor.breakpointLines();
      STORE.set('breakpoints', lines);
      if (this.session) this.session.setBreakpoints(lines);
    },

    // ---- files ----------------------------------------------------------------------
    onEdited() {
      if (this.loading) return;
      if (!this.doc.dirty) { this.doc.dirty = true; this.updateTitle(); }
      clearTimeout(this.persistTimer);
      this.persistTimer = setTimeout(() => this.persist(), 500);
    },

    persist() {
      if (!this.editor) return;
      STORE.set('doc', { content: this.editor.value, path: this.doc.path, name: this.doc.name, dirty: this.doc.dirty });
    },

    updateTitle() {
      const n = this.$('fileName');
      n.textContent = this.doc.path || this.doc.name;
      n.classList.toggle('dirty', this.doc.dirty);
      document.title = `${this.doc.dirty ? '● ' : ''}${this.doc.name} — SCPI.js IDE`;
    },

    setDocument(content, path, name) {
      this.loading = true;
      this.editor.value = content;
      this.loading = false;
      this.editor.setBreakpoints([]);
      this.editor.clearExecution();
      this.doc = { path, name, dirty: false };
      this.updateTitle();
      this.persist();
      this.editor.checkSyntax();
    },

    confirmDiscard() {
      return !this.doc.dirty || confirm(`${this.doc.name} の変更は保存されていません。破棄しますか？`);
    },

    newFile() {
      if (!this.confirmDiscard()) return;
      this.setDocument('', null, 'untitled.js');
    },

    async openFile() {
      if (!this.confirmDiscard()) return;
      try {
        const f = await host.call('file.open', {});
        if (f) this.setDocument(f.content, f.path, f.name);
      } catch (e) { this.output.print('err', `開けませんでした: ${e.message}`); }
    },

    async saveFile(as) {
      try {
        const r = await host.call('file.save', {
          path: as ? null : this.doc.path, content: this.editor.value, suggestedName: this.doc.name,
        });
        if (!r) return;
        this.doc = { path: r.path, name: r.name, dirty: false };
        this.updateTitle();
        this.persist();
        this.output.print('info', `保存しました: ${r.path}`);
      } catch (e) { this.output.print('err', `保存できませんでした: ${e.message}`); }
    },

    async saveLog() {
      try {
        const r = await host.call('file.save', {
          path: null, content: '﻿' + this.scpiLog.toCsv(), suggestedName: 'scpi-log.csv',
          filter: 'CSV (*.csv)|*.csv|すべてのファイル (*.*)|*.*',
        });
        if (r) this.output.print('info', `SCPI ログを保存しました: ${r.path}`);
      } catch (e) { this.output.print('err', `保存できませんでした: ${e.message}`); }
    },

    async loadSampleList() {
      try {
        const list = await (await fetch('samples/index.json')).json();
        const sel = this.$('samples');
        for (const s of list) {
          const o = document.createElement('option');
          o.value = s.file;
          o.textContent = s.title;
          sel.append(o);
        }
      } catch { /* no samples */ }
    },

    async openSample(file) {
      if (!this.confirmDiscard()) return;
      try {
        const text = await (await fetch('samples/' + file)).text();
        this.setDocument(text, null, file);
      } catch (e) { this.output.print('err', e.message); }
    },
  };

  S.app = app;
})(globalThis);
