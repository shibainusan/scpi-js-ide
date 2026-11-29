// Monaco editor: breakpoints in the glyph margin, execution-line highlight,
// syntax markers, the SCPI API typings, and hover values while paused.
(function (global) {
  'use strict';

  const API_TYPES = `
/** IEEE 488.2 / SCPI 測定器への raw socket 接続 */
declare class Instrument {
  /** 接続先 ("host:port" または VISA リソース名) */
  readonly name: string;
  /** 接続方式 */
  readonly kind: 'tcp' | 'visa';
  /** I/O タイムアウト (ms)。既定 5000 */
  timeout: number;
  /** 送信時に付加する終端文字。既定 "\\n" */
  terminator: string;
  readonly closed: boolean;
  /** コマンドを送信する */
  write(cmd: string): void;
  /** 応答を 1 行読む */
  read(): string;
  /** コマンドを送信して応答を 1 行読む */
  query(cmd: string): string;
  /** 応答を数値として返す */
  queryNumber(cmd: string): number;
  /** カンマ区切りの応答を数値配列として返す */
  queryNumbers(cmd: string): number[];
  /** IEEE 488.2 バイナリブロック (#NLLL...) をバイト列で返す */
  queryBlock(cmd?: string): Uint8Array;
  /** バイナリブロックを型付き配列に変換して返す */
  queryBinary(cmd: string, type?: 'int8'|'uint8'|'int16'|'uint16'|'int32'|'uint32'|'float32'|'float64', littleEndian?: boolean): any;
  /** *OPC? で動作完了を待つ */
  opc(): void;
  /** SYST:ERR? を空になるまで読み、エラー文字列を返す */
  errors(max?: number): string[];
  /** エラーキューが空でなければ ScpiError を投げる */
  checkErrors(): void;
  /** 未読の受信データを捨てる (VISA 接続ではデバイスクリア) */
  clear(): number;
  /** 接続を閉じる (スクリプト終了時にも自動で閉じられます) */
  close(): void;
}
declare class ScpiError extends Error { errors: string[]; }
declare const scpi: {
  /** 測定器に TCP 接続する (既定ポート 5025) */
  open(host: string, port?: number, opts?: { timeout?: number; terminator?: string }): Instrument;
  /** VISA リソースを開く (GPIB / USB-TMC / シリアルなど)。例: scpi.open("GPIB0::22::INSTR") */
  open(resource: string, opts?: { timeout?: number; terminator?: string }): Instrument;
  /** VISA リソースを検索する。例: scpi.find("GPIB?*INSTR") */
  find(expr?: string): string[];
  ScpiError: typeof ScpiError;
};
/** 出力パネルに表示する */
declare function print(...args: any[]): void;
/** 出力パネルに警告として表示する */
declare function warn(...args: any[]): void;
/** 指定ミリ秒待つ (停止ボタンで中断可) */
declare function sleep(ms: number): void;
`;

  class Editor {
    constructor(container, callbacks) {
      this.cb = callbacks; // { changed(), breakpointsChanged(), evalHover(expr) -> Promise<string|null> }
      const monaco = global.monaco;
      this.monaco = monaco;

      const js = monaco.languages.typescript.javascriptDefaults;
      js.setCompilerOptions({ target: monaco.languages.typescript.ScriptTarget.ES2022, allowNonTsExtensions: true, noLib: false, lib: ['es2022'] });
      // acorn does the syntax check; TS would complain about top-level return/await.
      js.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });
      js.addExtraLib(API_TYPES, 'ts:scpi-api.d.ts');

      this.editor = monaco.editor.create(container, {
        language: 'javascript',
        theme: 'vs-dark',
        automaticLayout: true,
        glyphMargin: true,
        fontFamily: "Consolas, 'Cascadia Mono', 'BIZ UDGothic', monospace",
        fontSize: 14,
        minimap: { enabled: false },
        tabSize: 2,
        scrollBeyondLastLine: false,
        renderLineHighlight: 'line',
        fixedOverflowWidgets: true,
      });
      this.model = this.editor.getModel();

      this.bpDecorations = this.editor.createDecorationsCollection();
      this.execDecorations = this.editor.createDecorationsCollection();
      this.hoverDecorations = this.editor.createDecorationsCollection();
      this.readOnly = false;

      this._wireGutter();
      this._wireHover();

      let timer = null;
      this.model.onDidChangeContent(() => {
        clearTimeout(timer);
        timer = setTimeout(() => this.checkSyntax(), 300);
        this.cb.changed();
        this.cb.breakpointsChanged();
      });
      this.editor.onDidChangeCursorPosition((e) => {
        const el = document.getElementById('cursorPos');
        if (el) el.textContent = `行 ${e.position.lineNumber}, 列 ${e.position.column}`;
      });
    }

    get value() { return this.model.getValue(); }
    set value(v) { this.model.setValue(v); }
    focus() { this.editor.focus(); }

    // ---- breakpoints ----
    _wireGutter() {
      const T = this.monaco.editor.MouseTargetType;
      this.editor.onMouseDown((e) => {
        if (e.target.type === T.GUTTER_GLYPH_MARGIN || e.target.type === T.GUTTER_LINE_NUMBERS) {
          this.toggleBreakpoint(e.target.position.lineNumber);
        }
      });
      this.editor.onMouseMove((e) => {
        if (e.target.type === T.GUTTER_GLYPH_MARGIN && !this.breakpointLines().includes(e.target.position.lineNumber)) {
          const ln = e.target.position.lineNumber;
          this.hoverDecorations.set([{ range: new this.monaco.Range(ln, 1, ln, 1), options: { glyphMarginClassName: 'bp-hover' } }]);
        } else this.hoverDecorations.clear();
      });
      this.editor.onMouseLeave(() => this.hoverDecorations.clear());
    }

    breakpointLines() {
      const lines = this.bpDecorations.getRanges().map((r) => r.startLineNumber);
      return [...new Set(lines)].sort((a, b) => a - b);
    }

    setBreakpoints(lines) {
      const max = this.model.getLineCount();
      this.bpDecorations.set(lines.filter((l) => l >= 1 && l <= max).map((l) => ({
        range: new this.monaco.Range(l, 1, l, 1),
        options: {
          glyphMarginClassName: 'bp-glyph',
          glyphMarginHoverMessage: { value: 'ブレークポイント' },
          stickiness: this.monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      })));
      this.cb.breakpointsChanged();
    }

    toggleBreakpoint(line) {
      if (line == null) line = this.editor.getPosition().lineNumber;
      const lines = this.breakpointLines();
      const i = lines.indexOf(line);
      if (i >= 0) lines.splice(i, 1); else lines.push(line);
      this.setBreakpoints(lines);
    }

    // ---- execution position ----
    showExecution(line, frameLine) {
      const R = this.monaco.Range;
      const decos = [];
      if (line) decos.push({ range: new R(line, 1, line, 1), options: { isWholeLine: true, className: 'current-line', glyphMarginClassName: 'current-glyph' } });
      if (frameLine && frameLine !== line) decos.push({ range: new R(frameLine, 1, frameLine, 1), options: { isWholeLine: true, className: 'frame-line' } });
      this.execDecorations.set(decos);
      const target = frameLine || line;
      if (target) this.editor.revealLineInCenterIfOutsideViewport(target);
    }

    showError(line) {
      if (!line) return;
      this.execDecorations.set([{ range: new this.monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: 'error-line' } }]);
      this.editor.revealLineInCenterIfOutsideViewport(line);
    }

    clearExecution() { this.execDecorations.clear(); }

    reveal(line) {
      this.editor.revealLineInCenter(line);
      this.editor.setPosition({ lineNumber: line, column: 1 });
      this.editor.focus();
    }

    setReadOnly(ro) {
      this.readOnly = ro;
      this.editor.updateOptions({ readOnly: ro, readOnlyMessage: { value: '実行中は編集できません' } });
    }

    // ---- diagnostics ----
    checkSyntax() {
      const err = global.ScpiIde.checkSyntax(this.value);
      const markers = err ? [{
        severity: this.monaco.MarkerSeverity.Error,
        message: err.message,
        startLineNumber: err.line, startColumn: err.column + 1,
        endLineNumber: err.line, endColumn: err.column + 2,
      }] : [];
      this.monaco.editor.setModelMarkers(this.model, 'acorn', markers);
      return err;
    }

    // ---- hover evaluation while paused ----
    _wireHover() {
      this.monaco.languages.registerHoverProvider('javascript', {
        provideHover: async (model, position) => {
          if (model !== this.model) return null;
          const expr = this._expressionAt(position);
          if (!expr) return null;
          const value = await this.cb.evalHover(expr.text);
          if (value == null) return null;
          return {
            range: expr.range,
            contents: [{ value: '```js\n' + expr.text + ' = ' + value + '\n```' }],
          };
        },
      });
    }

    /** Identifier under the cursor, extended leftwards over `a.b.c` member chains. */
    _expressionAt(pos) {
      const line = this.model.getLineContent(pos.lineNumber);
      const word = this.model.getWordAtPosition(pos);
      if (!word || !/^[A-Za-z_$]/.test(word.word)) return null;
      let start = word.startColumn - 1;
      while (start > 1 && line[start - 1] === '.') {
        const m = /[A-Za-z_$][\w$]*$/.exec(line.slice(0, start - 1));
        if (!m) break;
        start = start - 1 - m[0].length;
      }
      const text = line.slice(start, word.endColumn - 1);
      if (/^(if|else|for|while|do|return|const|let|var|function|new|typeof|await|async|class|try|catch|finally|throw|switch|case|break|continue|of|in|true|false|null|undefined)$/.test(text)) return null;
      return { text, range: new this.monaco.Range(pos.lineNumber, start + 1, pos.lineNumber, word.endColumn) };
    }
  }

  global.ScpiIde.Editor = Editor;
})(globalThis);
