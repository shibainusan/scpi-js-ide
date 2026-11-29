// End-to-end smoke test, evaluated inside the running IDE page via CDP (see run-smoke.ps1).
// Requires the FakeInstrument on 127.0.0.1:5025. Returns a PASS/FAIL report string.
(async () => {
  const app = ScpiIde.app;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, n = 200) => { for (let i = 0; i < n; i++) { if (fn()) return true; await wait(50); } return false; };
  const paused = () => until(() => app.session && app.session.state === 'paused');
  const ended = () => until(() => !app.session);
  const out = () => document.getElementById('output').innerText;
  const results = [];
  const check = (name, ok, detail) => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  → ' + detail}`);
  const load = (src, bps = []) => {
    app.doc.dirty = false;
    app.setDocument(src, null, 'smoke.js');
    app.editor.setBreakpoints(bps);
    app.output.clear();
  };
  const sample = async (f) => (await fetch('samples/' + f)).text();

  try {
    // Run mode
    load(await sample('idn.js'));
    app.command('run'); await ended();
    check('run: *IDN? via TCP', out().includes('SCPI-SIM'), out());

    // Breakpoint + stepping
    load(await sample('sweep.js'), [17]);
    app.panes.setWatches([]);
    app.command('debug'); await paused();
    check('breakpoint hit', app.currentLine === 17, app.currentLine);
    let vars = await app.session.scope(0);
    check('variables: freq = 1000', vars.some((v) => v.name === 'freq' && v.value === '1000'), JSON.stringify(vars));
    app.command('stepInto'); await until(() => app.session.state === 'paused' && app.currentLine === 8);
    check('step into measure()', app.panes.stack.length === 2 && app.panes.stack[0].name === 'measure', JSON.stringify(app.panes.stack));
    app.command('stepOver'); await until(() => app.session.state === 'paused' && app.currentLine === 9);
    check('step over', app.currentLine === 9, app.currentLine);
    app.command('stepOut'); await until(() => app.session.state === 'paused' && app.currentLine === 18);
    check('step out', app.currentLine === 18 && app.panes.stack.length === 1, app.currentLine);
    const [w] = await app.session.evaluate(['r.freq * 2', "gen.query('*IDN?')"], 0);
    check('watch expression', w.value === '2000', w.value);
    const [, q] = await app.session.evaluate(['r.freq * 2', "gen.query('*IDN?')"], 0);
    check('SCPI I/O from watch while paused', q.value.includes('SCPI-SIM'), q.value);
    app.command('debug'); await until(() => app.session.state === 'paused' && app.currentLine === 17);
    vars = await app.session.scope(0);
    check('continue to next iteration', vars.some((v) => v.name === 'freq' && v.value === '10000'), JSON.stringify(vars));
    app.command('stop'); await ended();
    check('stop', out().includes('停止しました'), out());

    // Binary block
    load(await sample('waveform.js'));
    app.command('run'); await ended();
    check('binary block float32', out().includes('サンプル数: 1000') && out().includes('max=0.8000'), out());

    // Exceptions
    load(await sample('errors.js'));
    app.command('run'); await ended();
    check('uncaught exception reports line 19', /数値に変換できません.*\(行 19\)/.test(out()), out());

    // Pause an infinite loop
    load('let n = 0;\nwhile (true) {\n  n++;\n}\n');
    app.command('debug'); await wait(200); app.command('pause'); await paused();
    check('pause infinite loop', app.currentLine === 3, app.currentLine);
    app.command('stop'); await ended();

    // Stop during sleep
    load("print('a');\nsleep(60000);\n");
    const t0 = performance.now();
    app.command('run'); await wait(200); app.command('stop'); await ended();
    check('stop interrupts sleep', performance.now() - t0 < 3000, performance.now() - t0);

    // Callback passed to a builtin is steppable
    load('const ys = [1, 2].map((x) => {\n  return x * 10;\n});\nprint(ys);\n', [2]);
    app.command('debug'); await paused();
    check('breakpoint inside map() callback', app.currentLine === 2, app.currentLine);
    app.editor.setBreakpoints([]);
    app.command('debug'); await ended();
    check('map() result unchanged', out().includes('[10, 20]'), out());

    // Syntax error
    load('const a = ;\n');
    app.command('run'); await wait(100);
    check('syntax error reported', out().includes('構文エラー') && !app.session, out());

    // GPIB via VISA (only when the IDE was started with the test FakeVisa.dll)
    const visa = await host.call('visa.info', {});
    if (visa.available && /FakeVisa/i.test(visa.library || '')) {
      load([
        'print("find:", scpi.find("GPIB?*INSTR"));',
        'const g = scpi.open("GPIB0::22::INSTR", { timeout: 3000 });',
        'print("kind:", g.kind, g.name);',
        'print("idn:", g.query("*IDN?"));',
        'g.write("VOLT 2.5;OUTP ON");',
        'print("volt:", Math.abs(g.queryNumber("MEAS:VOLT?") - 2.5) < 0.01);',
        'const w = g.queryBinary("CURV?", "float32", true);',
        'print("wave:", w.length, Math.max(...w).toFixed(4));',
        'print("after block:", g.query("*OPC?"));',
        'print("errors:", g.errors().length);',
        'g.clear();',
        'print("after clear:", g.query("*IDN?").startsWith("FAKE"));',
      ].join('\n'));
      app.command('run'); await ended();
      const o = out();
      check('GPIB: find resources', /find: .*\["GPIB0::22::INSTR"\]/.test(o), o);
      check('GPIB: open via VISA', o.includes('kind: visa GPIB0::22::INSTR'), o);
      check('GPIB: query (EOI-terminated line)', /idn: .*SCPI-SIM/.test(o), o);
      check('GPIB: queryNumber', o.includes('volt: true'), o);
      check('GPIB: binary block over multiple reads', o.includes('wave: 1000 2.5000'), o);
      check('GPIB: next query after block', o.includes('after block: 1'), o);
      check('GPIB: clear + query', o.includes('after clear: true'), o);

      // Console with a VISA resource
      document.getElementById('conHost').value = 'GPIB0::22::INSTR';
      const con = app.console;
      await con.connect();
      const r = await host.call('io.query', con.args({ data: '*IDN?\n' }));
      check('GPIB: console connect + query', con.handle && r.includes('SCPI-SIM') && document.getElementById('conPort').disabled, r);
      await con.disconnect();
      document.getElementById('conHost').value = '127.0.0.1';
      con.updatePort();
    } else {
      results.push('SKIP  GPIB tests (FakeVisa not loaded)');
    }
  } catch (e) {
    results.push('FAIL  exception in test: ' + e.stack);
    if (app.session) { app.session.stop(); await ended(); }
  }
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  return results.join('\n') + `\n\n${results.length - failed}/${results.length} passed`;
})()
