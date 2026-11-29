// Interactive SCPI console: connect to an instrument and type commands by hand.
(function (global) {
  'use strict';

  class ScpiConsole {
    constructor() {
      this.$ = (id) => document.getElementById(id);
      this.out = this.$('conOutput');
      this.input = this.$('conInput');
      this.handle = null;
      this.history = [];
      this.histPos = 0;
      try { this.history = JSON.parse(localStorage.getItem('scpiide.console.history') || '[]'); } catch { /* ignore */ }
      try {
        const saved = JSON.parse(localStorage.getItem('scpiide.console.target') || 'null');
        if (saved) { this.$('conHost').value = saved.host; this.$('conPort').value = saved.port; this.$('conTimeout').value = saved.timeout || 5000; }
      } catch { /* ignore */ }
      this.histPos = this.history.length;

      this.$('conConnect').onclick = () => (this.handle ? this.disconnect() : this.connect());
      this.$('conRead').onclick = () => this.run(async () => this.line('rx', await host.call('io.read', this.args())));
      this.$('conHost').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.connect(); });
      this.$('conHost').addEventListener('input', () => this.updatePort());
      this.$('conFind').onclick = () => this.find();
      this.updatePort();
      this.input.addEventListener('keydown', (e) => this.onKey(e));
    }

    get timeout() { return Number(this.$('conTimeout').value) || 5000; }
    args(extra) { return Object.assign({ handle: this.handle, timeout: this.timeout }, extra); }

    line(kind, text) {
      const d = document.createElement('div');
      d.className = 'line ' + kind;
      d.textContent = (kind === 'tx' ? '› ' : kind === 'rx' ? '‹ ' : '') + text;
      this.out.append(d);
      this.out.scrollTop = this.out.scrollHeight;
    }

    setConnected(on, label) {
      this.$('conState').textContent = on ? `接続中: ${label}` : '未接続';
      this.$('conState').classList.toggle('on', on);
      this.$('conConnect').textContent = on ? '切断' : '接続';
      this.input.disabled = !on;
      this.$('conHost').disabled = on;
      this.$('conPort').disabled = on || this.isVisa();
      this.$('conRead').disabled = !on;
      if (on) this.input.focus();
    }

    /** VISA resources ("GPIB0::22::INSTR") have no port. */
    isVisa() { return this.$('conHost').value.includes('::'); }
    updatePort() { this.$('conPort').disabled = this.isVisa(); }

    async find() {
      this.line('sys', 'VISA リソースを検索中 …');
      try {
        const list = await host.call('visa.find', { expr: '?*INSTR' });
        const dl = this.$('conResources');
        dl.replaceChildren(...list.map((r) => Object.assign(document.createElement('option'), { value: r })));
        this.line('sys', list.length ? `見つかったリソース:\n  ${list.join('\n  ')}` : 'VISA リソースは見つかりませんでした');
        if (list.length && !this.isVisa()) { this.$('conHost').value = list[0]; this.updatePort(); }
      } catch (e) {
        this.line('err', e.message);
      }
    }

    async connect() {
      const address = this.$('conHost').value.trim();
      const port = Number(this.$('conPort').value) || 5025;
      if (!address) return;
      try { localStorage.setItem('scpiide.console.target', JSON.stringify({ host: address, port, timeout: this.timeout })); } catch { /* ignore */ }
      const label = this.isVisa() ? address : `${address}:${port}`;
      this.line('sys', `接続中 ${label} …`);
      try {
        const info = await host.call('io.connect', { address, port, timeout: this.timeout });
        this.handle = info.handle;
        this.setConnected(true, info.name);
        this.line('sys', '接続しました');
      } catch (e) {
        this.line('err', e.message);
      }
    }

    async disconnect() {
      if (!this.handle) return;
      await host.call('io.close', { handle: this.handle }).catch(() => {});
      this.handle = null;
      this.setConnected(false);
      this.line('sys', '切断しました');
    }

    async run(fn) {
      try { await fn(); } catch (e) {
        this.line('err', e.message);
        if (/閉じ|存在しません/.test(e.message)) { this.handle = null; this.setConnected(false); }
      }
    }

    onKey(e) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        this.histPos = Math.max(0, Math.min(this.history.length, this.histPos + (e.key === 'ArrowUp' ? -1 : 1)));
        this.input.value = this.history[this.histPos] || '';
        return;
      }
      if (e.key !== 'Enter') return;
      const cmd = this.input.value.trim();
      if (!cmd) return;
      this.input.value = '';
      if (this.history[this.history.length - 1] !== cmd) this.history.push(cmd);
      if (this.history.length > 200) this.history.shift();
      this.histPos = this.history.length;
      try { localStorage.setItem('scpiide.console.history', JSON.stringify(this.history)); } catch { /* ignore */ }

      this.line('tx', cmd);
      // A query (any header ending in '?') reads one response line.
      const isQuery = cmd.split(';').some((part) => /\?(\s|$)/.test(part.trim().split(/\s+/)[0] + ' '));
      this.run(async () => {
        if (isQuery) this.line('rx', await host.call('io.query', this.args({ data: cmd + '\n' })));
        else await host.call('io.write', this.args({ data: cmd + '\n' }));
      });
    }
  }

  global.ScpiIde.ScpiConsole = ScpiConsole;
})(globalThis);
