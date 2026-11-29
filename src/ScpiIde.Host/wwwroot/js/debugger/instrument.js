// Source instrumentation for the debugger.
//
// The user script is parsed with acorn and rewritten so that:
//   * every statement is preceded by   __dbg.s(SITE, __dbg_e => eval(__dbg_e));
//     (SITE indexes a table holding the line/column and the names in scope; the arrow
//      closure gives the debugger direct-eval access to the local variables.)
//   * every function body is wrapped in
//       __dbg.e(FN); try { ... } catch (__dbg_x) { __dbg.x(__dbg_x); throw __dbg_x; } finally { __dbg.l(); }
//     to maintain the call stack (Step Into / Out) and report where exceptions occur.
// Semantics are otherwise unchanged: the script runs synchronously in a worker, and
// the hooks block (Atomics.wait) while paused.
(function (global) {
  'use strict';

  const PARSE_OPTIONS = {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    allowHashBang: true,
  };

  // ---- AST builders --------------------------------------------------------
  const id = (name) => ({ type: 'Identifier', name });
  const lit = (value) => ({ type: 'Literal', value, raw: JSON.stringify(value) });
  const member = (obj, prop) => ({ type: 'MemberExpression', object: id(obj), property: id(prop), computed: false, optional: false });
  const call = (callee, args) => ({ type: 'CallExpression', callee, arguments: args, optional: false });
  const exprStmt = (expression) => ({ type: 'ExpressionStatement', expression });
  const block = (body) => ({ type: 'BlockStatement', body });

  function hookStmt(siteId) {
    const evalFn = {
      type: 'ArrowFunctionExpression', id: null, params: [id('__dbg_e')],
      body: call(id('eval'), [id('__dbg_e')]), expression: true, async: false, generator: false,
    };
    return exprStmt(call(member('__dbg', 's'), [lit(siteId), evalFn]));
  }

  function frameWrap(fnId, statements) {
    return [
      exprStmt(call(member('__dbg', 'e'), [lit(fnId)])),
      {
        type: 'TryStatement',
        block: block(statements),
        handler: {
          type: 'CatchClause',
          param: id('__dbg_x'),
          body: block([
            exprStmt(call(member('__dbg', 'x'), [id('__dbg_x')])),
            { type: 'ThrowStatement', argument: id('__dbg_x') },
          ]),
        },
        finalizer: block([exprStmt(call(member('__dbg', 'l'), []))]),
      },
    ];
  }

  // ---- scope analysis ------------------------------------------------------
  class Scope {
    constructor(parent, names) {
      this.parent = parent;
      this.names = new Set();
      if (names) names.forEach((n) => this.names.add(n));
      this._cache = null;
    }
    /** Visible names, innermost first. */
    visible() {
      if (this._cache) return this._cache;
      const out = [];
      const seen = new Set();
      for (let s = this; s; s = s.parent) {
        for (const n of s.names) {
          if (!seen.has(n) && !n.startsWith('__dbg')) { seen.add(n); out.push(n); }
        }
      }
      return (this._cache = out);
    }
  }

  function patternNames(p, out = []) {
    if (!p) return out;
    switch (p.type) {
      case 'Identifier': out.push(p.name); break;
      case 'ObjectPattern':
        p.properties.forEach((pr) => patternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out));
        break;
      case 'ArrayPattern': p.elements.forEach((el) => patternNames(el, out)); break;
      case 'AssignmentPattern': patternNames(p.left, out); break;
      case 'RestElement': patternNames(p.argument, out); break;
    }
    return out;
  }

  /** let/const/class/function names declared directly in a statement list. */
  function lexicalNames(list) {
    const out = [];
    for (const s of list) {
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') s.declarations.forEach((d) => patternNames(d.id, out));
      else if ((s.type === 'ClassDeclaration' || s.type === 'FunctionDeclaration') && s.id) out.push(s.id.name);
    }
    return out;
  }

  /** var names declared anywhere in a function body (not inside nested functions). */
  function varNames(node, out = []) {
    if (!node || typeof node.type !== 'string') return out;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return out;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') node.declarations.forEach((d) => patternNames(d.id, out));
    for (const key in node) {
      if (key === 'loc') continue;
      const v = node[key];
      if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && varNames(c, out));
      else if (v && typeof v.type === 'string') varNames(v, out);
    }
    return out;
  }

  function keyName(key, computed) {
    if (!key) return null;
    if (!computed && key.type === 'Identifier') return key.name;
    if (key.type === 'Literal') return String(key.value);
    if (key.type === 'PrivateIdentifier') return '#' + key.name;
    return null;
  }

  // ---- instrumenter --------------------------------------------------------
  function instrument(source) {
    let ast;
    try {
      ast = global.acorn.parse(source, PARSE_OPTIONS);
    } catch (e) {
      return { error: { message: e.message.replace(/\s*\(\d+:\d+\)$/, ''), line: e.loc ? e.loc.line : 1, column: e.loc ? e.loc.column : 0 } };
    }

    const sites = []; // { line, col, fn, names }
    const fns = [{ name: '(main)', line: 1 }];
    let currentFn = 0;

    function addSite(node, scope) {
      sites.push({ line: node.loc.start.line, col: node.loc.start.column, fn: currentFn, names: scope.visible() });
      return sites.length - 1;
    }

    function isHookable(s) {
      if (s.type === 'FunctionDeclaration' || s.type === 'EmptyStatement') return false;
      if (s.type === 'ExpressionStatement' && s.directive) return false;
      return true;
    }

    function instrumentList(list, scope) {
      const out = [];
      for (const s of list) {
        if (isHookable(s)) out.push(hookStmt(addSite(s, scope)));
        walk(s, scope);
        out.push(s);
      }
      return out;
    }

    function visitBlock(node, parentScope) {
      const scope = new Scope(parentScope, lexicalNames(node.body));
      node.body = instrumentList(node.body, scope);
    }

    function wrapBody(stmt, scope) {
      const b = stmt.type === 'BlockStatement' ? stmt : Object.assign(block([stmt]), { loc: stmt.loc });
      visitBlock(b, scope);
      return b;
    }

    function visitFunction(fn, scope, hint) {
      const name = (fn.id && fn.id.name) || hint || '(anonymous)';
      const fnScope = new Scope(scope);
      if (fn.type === 'FunctionExpression' && fn.id) fnScope.names.add(fn.id.name);
      fn.params.forEach((p) => patternNames(p, []).forEach((n) => fnScope.names.add(n)));

      // Default parameter values may contain functions.
      fn.params.forEach((p) => walk(p, fnScope));

      if (fn.body.type !== 'BlockStatement') {
        // Arrow with expression body → block with return so it can be stepped.
        fn.body = Object.assign(block([{ type: 'ReturnStatement', argument: fn.body, loc: fn.body.loc }]), { loc: fn.body.loc });
        fn.expression = false;
      }
      const body = fn.body.body;
      varNames(fn.body).forEach((n) => fnScope.names.add(n));
      lexicalNames(body).forEach((n) => fnScope.names.add(n));

      const savedFn = currentFn;
      fns.push({ name, line: fn.loc.start.line });
      currentFn = fns.length - 1;

      let directives = [];
      let rest = body;
      let i = 0;
      while (i < body.length && body[i].type === 'ExpressionStatement' && body[i].directive) i++;
      directives = body.slice(0, i);
      rest = body.slice(i);

      const instrumented = instrumentList(rest, fnScope);
      // Generators interleave with their caller, so a frame push/pop would be wrong there.
      fn.body.body = fn.generator ? directives.concat(instrumented) : directives.concat(frameWrap(currentFn, instrumented));
      currentFn = savedFn;
    }

    function walkClass(node, scope) {
      const className = node.id ? node.id.name : null;
      if (node.superClass) walk(node.superClass, scope);
      for (const m of node.body.body) {
        if (m.computed && m.key) walk(m.key, scope);
        const k = keyName(m.key, m.computed) || '?';
        const label = m.kind === 'constructor' ? (className || 'constructor')
          : (className ? `${className}.${k}` : k) + (m.kind === 'get' ? ' (get)' : m.kind === 'set' ? ' (set)' : '');
        if (m.type === 'MethodDefinition') visitFunction(m.value, scope, label);
        else if (m.type === 'PropertyDefinition' && m.value) walk(m.value, scope, label);
        else if (m.type === 'StaticBlock') {
          const b = { type: 'BlockStatement', body: m.body };
          visitBlock(b, scope);
          m.body = b.body;
        }
      }
    }

    /** Generic walk; transforms in place. */
    function walk(node, scope, hint) {
      if (!node || typeof node.type !== 'string') return;
      switch (node.type) {
        case 'FunctionDeclaration':
        case 'FunctionExpression':
        case 'ArrowFunctionExpression':
          visitFunction(node, scope, hint);
          return;
        case 'ClassDeclaration':
        case 'ClassExpression':
          walkClass(node, scope);
          return;
        case 'BlockStatement':
          visitBlock(node, scope);
          return;
        case 'IfStatement':
          walk(node.test, scope);
          node.consequent = wrapBody(node.consequent, scope);
          if (node.alternate) {
            if (node.alternate.type === 'IfStatement') walk(node.alternate, scope);
            else node.alternate = wrapBody(node.alternate, scope);
          }
          return;
        case 'ForStatement': {
          const loopScope = new Scope(scope, node.init && node.init.type === 'VariableDeclaration' && node.init.kind !== 'var'
            ? node.init.declarations.flatMap((d) => patternNames(d.id)) : null);
          walk(node.init, loopScope);
          walk(node.test, loopScope);
          walk(node.update, loopScope);
          node.body = wrapBody(node.body, loopScope);
          return;
        }
        case 'ForInStatement':
        case 'ForOfStatement': {
          const loopScope = new Scope(scope, node.left.type === 'VariableDeclaration' && node.left.kind !== 'var'
            ? node.left.declarations.flatMap((d) => patternNames(d.id)) : null);
          walk(node.left, loopScope);
          walk(node.right, scope);
          node.body = wrapBody(node.body, loopScope);
          return;
        }
        case 'WhileStatement':
        case 'DoWhileStatement':
          walk(node.test, scope);
          node.body = wrapBody(node.body, scope);
          return;
        case 'WithStatement':
          walk(node.object, scope);
          node.body = wrapBody(node.body, scope);
          return;
        case 'TryStatement':
          visitBlock(node.block, scope);
          if (node.handler) {
            const catchScope = new Scope(scope, patternNames(node.handler.param));
            if (node.handler.param) walk(node.handler.param, catchScope);
            visitBlock(node.handler.body, catchScope);
          }
          if (node.finalizer) visitBlock(node.finalizer, scope);
          return;
        case 'SwitchStatement': {
          walk(node.discriminant, scope);
          const switchScope = new Scope(scope, node.cases.flatMap((c) => lexicalNames(c.consequent)));
          for (const c of node.cases) {
            walk(c.test, switchScope);
            c.consequent = instrumentList(c.consequent, switchScope);
          }
          return;
        }
        case 'LabeledStatement':
          if (node.body.type === 'FunctionDeclaration' || node.body.type === 'BlockStatement' ||
              /^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(node.body.type)) walk(node.body, scope);
          else node.body = wrapBody(node.body, scope);
          return;
        case 'VariableDeclarator':
          walk(node.id, scope);
          walk(node.init, scope, node.id.type === 'Identifier' ? node.id.name : undefined);
          return;
        case 'AssignmentExpression': {
          walk(node.left, scope);
          const l = node.left;
          const h = l.type === 'Identifier' ? l.name : l.type === 'MemberExpression' ? keyName(l.property, l.computed) : undefined;
          walk(node.right, scope, h || undefined);
          return;
        }
        case 'Property':
          if (node.computed) walk(node.key, scope);
          walk(node.value, scope, keyName(node.key, node.computed) || undefined);
          return;
        default:
          for (const key in node) {
            if (key === 'loc' || key === 'type') continue;
            const v = node[key];
            if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c, scope));
            else if (v && typeof v.type === 'string') walk(v, scope);
          }
      }
    }

    // Program = the (main) frame.
    const programScope = new Scope(null, varNames(ast).concat(lexicalNames(ast.body)));
    let i = 0;
    while (i < ast.body.length && ast.body[i].type === 'ExpressionStatement' && ast.body[i].directive) i++;
    const directives = ast.body.slice(0, i);
    const body = instrumentList(ast.body.slice(i), programScope);
    ast.body = directives.concat(frameWrap(0, body));

    // A breakpoint fires only at the first statement on its line.
    const firstCol = new Map();
    for (const s of sites) {
      const c = firstCol.get(s.line);
      if (c === undefined || s.col < c) firstCol.set(s.line, s.col);
    }
    sites.forEach((s) => { s.bp = firstCol.get(s.line) === s.col; });

    const inner = global.astring.generate(ast);
    const code = `return (async function __dbg_main() {\n${inner}\n})();`;
    return { code, sites, fns, lines: source.split('\n').length };
  }

  /** Syntax check only (for editor markers). */
  function check(source) {
    try {
      global.acorn.parse(source, PARSE_OPTIONS);
      return null;
    } catch (e) {
      return { message: e.message.replace(/\s*\(\d+:\d+\)$/, ''), line: e.loc ? e.loc.line : 1, column: e.loc ? e.loc.column : 0 };
    }
  }

  global.ScpiIde = global.ScpiIde || {};
  global.ScpiIde.instrument = instrument;
  global.ScpiIde.checkSyntax = check;
})(globalThis);
