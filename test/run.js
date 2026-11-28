#!/usr/bin/env node
/**
 * Dependency-free test runner.
 *
 * Covers the pure logic (comment scanning / rendering / JSON parsing) plus an
 * end-to-end pass against a local mock gateway that speaks both the Anthropic
 * Messages and OpenAI Chat Completions protocols.
 */
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  scanComments,
  renderInsertedLines,
  renderInsertedText,
  renderReplacement,
  groupComments
} = require(path.join(ROOT, 'out/comments.js'));
const { syntaxFor } = require(path.join(ROOT, 'out/languages.js'));
const { complete, extractJsonPayload, endpointFor, normalizeBaseUrl } = require(path.join(ROOT, 'out/api.js'));
const { translateComments } = require(path.join(ROOT, 'out/translator.js'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${(err && err.stack) || err}`);
  }
}

function commentsOf(code, languageId) {
  const lang = syntaxFor(languageId);
  assert.ok(lang, `no syntax for ${languageId}`);
  return scanComments(code, lang);
}

function texts(code, languageId) {
  return commentsOf(code, languageId).comments.map((c) => c.text);
}

const quietLogger = { info() {}, warn() {}, error() {} };

// ---------------------------------------------------------------------------
console.log('\nscanning');
// ---------------------------------------------------------------------------

async function main() {
  await test('typescript: line, block and jsdoc comments', () => {
    const code = [
      '// first line',
      'const a = 1; // trailing note',
      '/* block one */',
      '/**',
      ' * Doc comment',
      ' * @param x the thing',
      ' */',
      'function f(x) { return x; }'
    ].join('\n');
    const all = texts(code, 'typescript');
    assert.deepEqual(all, [
      'first line',
      'trailing note',
      'block one',
      'Doc comment\n@param x the thing'
    ]);
  });

  await test('typescript: comment-like text inside strings is ignored', () => {
    const code = [
      "const url = 'http://example.com//path';",
      'const tpl = `// not a comment ${a} /* nor this */`;',
      'const re = /https?:\\/\\/x/;',
      '// real comment'
    ].join('\n');
    assert.deepEqual(texts(code, 'typescript'), ['real comment']);
  });

  await test('typescript: block comment spanning lines records both ends', () => {
    const code = ['a();', '/*', '  multi', '  line', '*/', 'b();'].join('\n');
    const { comments } = commentsOf(code, 'typescript');
    assert.equal(comments.length, 1);
    assert.equal(comments[0].startLine, 1);
    assert.equal(comments[0].endLine, 4);
    assert.equal(comments[0].text, 'multi\nline');
  });

  await test('javascript: regex detection after = and ,', () => {
    const code = ['const a = /abc/g; // after regex', 'foo(/,/.test(x)); // second'].join('\n');
    assert.deepEqual(texts(code, 'javascript'), ['after regex', 'second']);
  });

  await test('python: hash comments, triple-quoted strings, shebang', () => {
    const code = [
      '#!/usr/bin/env python',
      '# Module docstring-ish comment',
      's = "text with # not a comment"',
      'd = """',
      '# inside a string',
      '"""',
      'x = 1  # trailing',
      "c = '#'",
      '# last'
    ].join('\n');
    assert.deepEqual(texts(code, 'python'), [
      'usr/bin/env python',
      'Module docstring-ish comment',
      'trailing',
      'last'
    ]);
  });

  await test('shell: # only at a word boundary', () => {
    const code = ['echo foo#bar', '# real', 'x=${#y}', 'echo a # trailing'].join('\n');
    assert.deepEqual(texts(code, 'shellscript'), ['real', 'trailing']);
  });

  await test('go: raw strings with backticks and // comments', () => {
    const code = ['var s = `// not a comment`', '// real comment', 'var c = \'"\'', '// second'].join('\n');
    assert.deepEqual(texts(code, 'go'), ['real comment', 'second']);
  });

  await test('rust: nested-looking block delimiters and doc comments', () => {
    const code = ['/// Docs', 'let c = \'"\';', '/* block */', 'let s = "/* not */";'].join('\n');
    assert.deepEqual(texts(code, 'rust'), ['Docs', 'block']);
  });

  await test('css/html: only block comments', () => {
    assert.deepEqual(texts('/* color */\na{color:red}', 'css'), ['color']);
    assert.deepEqual(texts('<!-- heading -->\n<div></div>', 'html'), ['heading']);
  });

  await test('sql: -- and /* */, ignores quoted text', () => {
    const code = ["-- select everything", "SELECT '-- not a comment';", '/* block */'].join('\n');
    assert.deepEqual(texts(code, 'sql'), ['select everything', 'block']);
  });

  await test('html-like: comment inside javascript string is not a comment', () => {
    const code = '<p>{{ "<!--" }}</p>\n<!-- real -->';
    assert.deepEqual(texts(code, 'html'), ['real']);
  });

  await test('python: hash inside f-string braces is skipped when quoted', () => {
    const code = 'x = f"{a} # nope"\n# yes';
    assert.deepEqual(texts(code, 'python'), ['yes']);
  });

  await test('lua: -- and --[[ ]]', () => {
    const code = ['-- line', '--[[ block ]]', 'print("--no")'].join('\n');
    assert.deepEqual(texts(code, 'lua'), ['line', 'block']);
  });

  await test('unknown language falls back to the file extension', () => {
    const lang = syntaxFor('plaintext', '/tmp/demo.py');
    assert.ok(lang);
    const { comments } = scanComments('# hello\nx = 1', lang);
    assert.equal(comments[0].text, 'hello');
  });

  await test('block comment content is exposed per line for decoration', () => {
    const code = ['/**', ' * line one', ' *', ' * line two', ' */'].join('\n');
    const { comments } = commentsOf(code, 'typescript');
    assert.equal(comments[0].inner[1], 'line one');
    assert.equal(comments[0].text, 'line one\nline two');
    assert.equal(comments[0].isDoc, true);
  });

  // -------------------------------------------------------------------------
  console.log('\nrendering');
  // -------------------------------------------------------------------------

  await test('insertBelow: keeps indent and appends marker', () => {
    const code = '    // install deps';
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const lines = renderInsertedLines(comments[0], '安装依赖', lang, {
      marker: true,
      markerText: '[translated]',
      wrapWidth: 80
    });
    assert.deepEqual(lines, ['    // 安装依赖 [translated]']);
  });

  await test('insertBelow: wraps long translations at the column budget', () => {
    const code = '// short';
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const long = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj';
    const lines = renderInsertedLines(comments[0], long, lang, {
      marker: true,
      markerText: '[t]',
      wrapWidth: 24
    });
    assert.ok(lines.length > 1, 'expected wrapping');
    for (const line of lines) {
      assert.ok(line.length <= 24 + '// '.length + ' [t]'.length, `line too long: ${line}`);
    }
  });

  await test('insertBelow: css uses a block comment and keeps the marker inside', () => {
    const code = '/* color */';
    const lang = syntaxFor('css');
    const { comments } = scanComments(code, lang);
    const lines = renderInsertedLines(comments[0], '颜色', lang, {
      marker: true,
      markerText: '[t]',
      wrapWidth: 80
    });
    assert.deepEqual(lines, ['/* 颜色 [t] */']);
  });

  await test('insertBelow: block terms inside the translation cannot break the comment', () => {
    const code = '/* x */';
    const lang = syntaxFor('css');
    const { comments } = scanComments(code, lang);
    const lines = renderInsertedLines(comments[0], 'use a */ pair', lang, {
      marker: false,
      markerText: '',
      wrapWidth: 80
    });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].slice(2).includes('*/ ') || lines[0].trimEnd().endsWith('*/'));
    assert.ok(lines[0].endsWith('*/'));
    assert.equal(lines[0].match(/\*\//g).length, 1);
  });

  await test('replace: line comment', () => {
    const lang = syntaxFor('python');
    const { comments } = scanComments('# install deps', lang);
    assert.equal(renderReplacement(comments[0], '安装依赖', lang, ''), '# 安装依赖');
  });

  await test('replace: jsdoc keeps star decoration', () => {
    const code = '/**\n * hello\n */';
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const out = renderReplacement(comments[0], 'one\ntwo', lang, '');
    assert.equal(out, '/**\n * one\n * two\n */');
  });

  // -------------------------------------------------------------------------
  console.log('\napi helpers');
  // -------------------------------------------------------------------------

  await test('endpointFor strips a trailing /v1', () => {
    assert.equal(
      endpointFor({ protocol: 'anthropic', baseUrl: 'https://x.dev/v1/' }),
      'https://x.dev/v1/messages'
    );
    assert.equal(
      endpointFor({ protocol: 'openai', baseUrl: 'https://x.dev' }),
      'https://x.dev/v1/chat/completions'
    );
    assert.equal(normalizeBaseUrl('http://127.0.0.1:18317/'), 'http://127.0.0.1:18317');
  });

  await test('extractJsonPayload handles fences and prose', () => {
    assert.deepEqual(extractJsonPayload('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJsonPayload('Sure: {"translations":[]} hope that helps'), { translations: [] });
    assert.deepEqual(extractJsonPayload('[{"id":1}]'), [{ id: 1 }]);
    assert.equal(extractJsonPayload('nope'), undefined);
  });

  // -------------------------------------------------------------------------
  console.log('\nmock gateway');
  // -------------------------------------------------------------------------

  function parseCommentsPayload(user) {
    const start = user.indexOf('{"targetLanguage"');
    return JSON.parse(start >= 0 ? user.slice(start) : user.slice(user.indexOf('{')));
  }

  const seen = [];
  let failNext = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ url: req.url, headers: req.headers, body });
      if (failNext > 0) {
        failNext--;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'overloaded' } }));
        return;
      }
      if (req.url === '/v1/messages') {
        const payload = parseCommentsPayload(body.messages[0].content);
        const translations = payload.comments.map((c) => ({
          id: c.id,
          translation: `[zh] ${c.text}`
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: JSON.stringify({ translations }) }],
            stop_reason: 'end_turn'
          })
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const payload = parseCommentsPayload(body.messages[1].content);
        const translations = payload.comments.map((c) => ({
          id: c.id,
          translation: `[zh] ${c.text}`
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl_1',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '```json\n' + JSON.stringify({ translations }) + '\n```' },
                finish_reason: 'stop'
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseCfg = {
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: 'test-key',
    authStyle: 'both',
    model: 'mock-model',
    maxTokens: 1000,
    temperature: 0,
    timeoutMs: 5000
  };
  const translateOpts = {
    targetLanguage: 'Chinese (Simplified)',
    extraInstructions: '',
    chunkSize: 2,
    concurrency: 2,
    maxCommentLength: 4000
  };

  await test('anthropic protocol: auth headers, system prompt, ordered results', async () => {
    seen.length = 0;
    const result = await complete(
      { ...baseCfg, protocol: 'anthropic' },
      quietLogger,
      { system: 'sys', user: 'comments {"comments":[]}' }
    );
    assert.ok(result.includes('translations'));
    const call = seen[0];
    assert.equal(call.url, '/v1/messages');
    assert.equal(call.headers['x-api-key'], 'test-key');
    assert.equal(call.headers['authorization'], 'Bearer test-key');
    assert.equal(call.headers['anthropic-version'], '2023-06-01');
    assert.equal(call.body.system, 'sys');
    assert.equal(call.body.model, 'mock-model');
  });

  await test('openai protocol: uses chat/completions and system role', async () => {
    seen.length = 0;
    await complete({ ...baseCfg, protocol: 'openai' }, quietLogger, { system: 'sys', user: 'comments {"comments":[]}' });
    const call = seen[0];
    assert.equal(call.url, '/v1/chat/completions');
    assert.equal(call.body.messages[0].role, 'system');
    assert.equal(call.body.messages[0].content, 'sys');
    assert.equal(call.headers['authorization'], 'Bearer test-key');
  });

  await test('authStyle: x-api-key only works for openai shape too', async () => {
    seen.length = 0;
    await complete(
      { ...baseCfg, protocol: 'openai', authStyle: 'x-api-key' },
      quietLogger,
      { system: 's', user: 'comments {"comments":[]}' }
    );
    assert.equal(seen[0].headers['authorization'], undefined);
    assert.equal(seen[0].headers['x-api-key'], 'test-key');
  });

  await test('authStyle: bearer only', async () => {
    seen.length = 0;
    await complete(
      { ...baseCfg, protocol: 'anthropic', authStyle: 'bearer' },
      quietLogger,
      { system: 's', user: 'comments {"comments":[]}' }
    );
    assert.equal(seen[0].headers['x-api-key'], undefined);
    assert.equal(seen[0].headers['authorization'], 'Bearer test-key');
  });

  await test('retries a 503 and then succeeds', async () => {
    seen.length = 0;
    failNext = 1;
    const result = await complete(
      { ...baseCfg, protocol: 'anthropic' },
      quietLogger,
      { system: 's', user: 'comments {"comments":[]}' }
    );
    assert.ok(result.includes('translations'));
    assert.equal(seen.length, 2);
  });

  await test('reports 401 with a helpful hint', async () => {
    const bad = http.createServer((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    });
    await new Promise((r) => bad.listen(0, '127.0.0.1', r));
    const badPort = bad.address().port;
    await assert.rejects(
      complete(
        { ...baseCfg, baseUrl: `http://127.0.0.1:${badPort}`, protocol: 'anthropic' },
        quietLogger,
        { system: 's', user: 'comments {"comments":[]}' }
      ),
      (err) => {
        assert.equal(err.status, 401);
        assert.match(err.message, /invalid api key/);
        assert.match(err.message, /authStyle/);
        return true;
      }
    );
    await new Promise((r) => bad.close(r));
  });

  await test('translates many comments across chunks and protocols', async () => {
    seen.length = 0;
    const items = Array.from({ length: 5 }, (_, i) => ({ text: `comment ${i}`, code: `code${i}()` }));
    for (const protocol of ['anthropic', 'openai']) {
      const out = await translateComments(
        items,
        { ...baseCfg, protocol },
        translateOpts,
        quietLogger,
        undefined
      );
      assert.deepEqual(out, items.map((i) => `[zh] ${i.text}`));
    }
    // 5 comments, chunkSize 2 -> 3 requests per protocol
    assert.equal(seen.length, 6);
    assert.ok(seen[0].body.messages[0].content.includes('code0()'));
  });

  await test('skips comments with no letters or over the length limit', async () => {
    seen.length = 0;
    const out = await translateComments(
      [{ text: '---' }, { text: 'x'.repeat(50) }, { text: 'ok' }],
      { ...baseCfg, protocol: 'anthropic' },
      { ...translateOpts, maxCommentLength: 10 },
      quietLogger,
      undefined
    );
    assert.equal(out[0], undefined);
    assert.equal(out[1], undefined);
    assert.equal(out[2], '[zh] ok');
    assert.equal(seen.length, 1);
  });

  await test('aborted requests stop cleanly', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      translateComments(
        [{ text: 'hi' }],
        { ...baseCfg, protocol: 'anthropic' },
        translateOpts,
        quietLogger,
        controller.signal
      )
    );
  });

  await new Promise((resolve) => server.close(resolve));

  // -------------------------------------------------------------------------
  console.log('\nend to end: file translation');
  // -------------------------------------------------------------------------

  // Re-implements the extension's insertion logic without the vscode API so the
  // exact bytes that would be written are asserted here.
  function applyInsertions(code, languageId, translationsByText, opts) {
    const lang = syntaxFor(languageId);
    const { comments } = scanComments(code, lang);
    const groups = groupComments(comments, !(opts && opts.merge === false));
    const lines = code.split('\n');
    const inserts = new Map();
    for (const group of groups) {
      const translated = translationsByText[group.text];
      if (!translated) {
        continue;
      }
      const rendered = renderInsertedText(group, translated, lang, {
        marker: !!(opts && opts.marker),
        markerText: '[translated]',
        wrapWidth: 80
      });
      inserts.set(group.endLine, rendered);
    }
    const out = [];
    lines.forEach((line, index) => {
      out.push(line);
      if (inserts.has(index)) {
        out.push(...inserts.get(index));
      }
    });
    return out.join('\n');
  }

  await test('inserting into a typescript file preserves code and indentation', () => {
    const code = [
      '// Load configuration',
      'const cfg = load();',
      '',
      'function run() {',
      '  // Guard against empty input',
      '  if (!cfg) return;',
      '}'
    ].join('\n');
    const out = applyInsertions(code, 'typescript', {
      'Load configuration': '加载配置',
      'Guard against empty input': '防止输入为空'
    });
    assert.equal(
      out,
      [
        '// Load configuration',
        '// 加载配置',
        'const cfg = load();',
        '',
        'function run() {',
        '  // Guard against empty input',
        '  // 防止输入为空',
        '  if (!cfg) return;',
        '}'
      ].join('\n')
    );
  });

  await test('no marker by default: translation is plain comment text', () => {
    const code = '// install deps\nnpm ci';
    const out = applyInsertions(code, 'javascript', { 'install deps': '安装依赖' });
    assert.equal(out, '// install deps\n// 安装依赖\nnpm ci');
    assert.ok(!out.includes('[translated]'));
  });

  await test('adjacent comment lines become one paragraph with one translation', () => {
    const code = [
      '// First read the config,',
      '// then validate it before use.',
      'const cfg = read();'
    ].join('\n');
    const out = applyInsertions(code, 'typescript', {
      'First read the config, then validate it before use.': '先读取配置，再在使用前校验。'
    });
    assert.equal(
      out,
      [
        '// First read the config,',
        '// then validate it before use.',
        '// 先读取配置，再在使用前校验。',
        'const cfg = read();'
      ].join('\n')
    );
  });

  await test('a blank line between comments keeps them separate', () => {
    const code = ['// alpha', '', '// beta'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const groups = groupComments(comments, true);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((g) => g.text), ['alpha', 'beta']);
  });

  await test('grouping respects indentation changes', () => {
    const code = ['  // inside', '// outside'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    assert.equal(groupComments(comments, true).length, 2);
  });

  await test('grouping can be turned off', () => {
    const code = ['// a', '// b'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const groups = groupComments(comments, false);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].merged, false);
  });

  await test('a doc block stays its own group after a line comment', () => {
    const code = ['// note', '/**', ' * Doc', ' */', 'const x = 1;'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const groups = groupComments(comments, true);
    assert.equal(groups.length, 2);
    assert.equal(groups[1].kind, 'block');
    assert.equal(groups[1].text, 'Doc');
  });

  await test('insertion lands below the whole group, not each line', () => {
    const code = ['// one', '// two', '// three', 'call();'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const groups = groupComments(comments, true);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].endLine, 2);
    const rendered = renderInsertedText(groups[0], '一二三', lang, {
      marker: false,
      markerText: '',
      wrapWidth: 80
    });
    assert.deepEqual(rendered, ['// 一二三']);
  });

  await test('replace mode collapses a merged paragraph into one comment', () => {
    const code = ['// one', '// two', 'call();'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    assert.equal(renderReplacement(group, '合并后', lang, group.indent), '// 合并后');
    // The caller replaces startLine..endLine, so both original lines go away.
    assert.equal(group.startLine, 0);
    assert.equal(group.endLine, 1);
  });

  await test('marker mode still works for explicit removal', () => {
    const out = applyInsertions('// a\nx();', 'typescript', { a: '甲' }, { marker: true });
    assert.equal(out, '// a\n// 甲 [translated]\nx();');
    const restored = out
      .split('\n')
      .filter((line) => !line.trimEnd().endsWith('[translated]'))
      .join('\n');
    assert.equal(restored, '// a\nx();');
  });

  await test('python docstrings are scanned as comments', () => {
    const code = [
      'def run(cfg):',
      '    """Load the config.',
      '',
      '    Raises if the file is missing.',
      '    """',
      '    return cfg'
    ].join('\n');
    const lang = syntaxFor('python');
    const { comments } = scanComments(code, lang);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].isDocstring, true);
    assert.equal(comments[0].text, 'Load the config.\nRaises if the file is missing.');
  });

  await test('module-level docstring is scanned too', () => {
    const code = ['"""Module docs.', '', 'Details."""', 'import os'].join('\n');
    const lang = syntaxFor('python');
    const { comments } = scanComments(code, lang);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].text, 'Module docs.\nDetails.');
  });

  await test('triple-quoted data strings are NOT treated as comments', () => {
    const lang = syntaxFor('python');
    const cases = [
      'x = call("""multi\nline""")',
      'SQL = """SELECT 1"""',
      'msg = """a""" """b"""',
      'd = {"""k""": 1}'
    ];
    for (const code of cases) {
      const { comments } = scanComments(code, lang);
      assert.equal(comments.length, 0, `should ignore: ${code}`);
    }
  });

  await test('docstring translation is rendered with quotes, not #', () => {
    const code = ['def run(cfg):', '    """Load the config."""', '    return cfg'].join('\n');
    const lang = syntaxFor('python');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    const out = renderInsertedText(group, '加载配置。', lang, {
      marker: false,
      markerText: '',
      wrapWidth: 80
    });
    assert.deepEqual(out, ['    """ 加载配置。 """']);
    assert.ok(!out[0].includes('#'));
  });

  await test('multi-line docstring translation keeps the docstring shape', () => {
    const code = ['def f():', '    """One.', '', '    Two.', '    """'].join('\n');
    const lang = syntaxFor('python');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    const out = renderInsertedText(group, '第一行。\n第二行。', lang, {
      marker: false,
      markerText: '',
      wrapWidth: 80
    });
    assert.deepEqual(out, ['    """ 第一行。', '    第二行。', '    """']);
    // The result must re-scan as exactly one docstring.
    const reparsed = scanComments(code.split('\n').slice(0, 1).concat(out).join('\n'), lang);
    assert.equal(reparsed.comments.length, 1);
    assert.equal(reparsed.comments[0].isDocstring, true);
  });

  await test('docstring replace mode keeps the quote style', () => {
    const code = ['def run(cfg):', '    """Load the config."""', '    return cfg'].join('\n');
    const lang = syntaxFor('python');
    const { comments } = scanComments(code, lang);
    assert.equal(renderReplacement(comments[0], '加载配置。', lang, '    '), '    """ 加载配置。 """');
  });

  // Mirrors dropAlreadyTranslated() in extension.ts.
  const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/;
  function scriptOf(text) {
    if (CJK.test(text)) return 'cjk';
    if (/[A-Za-z]/.test(text)) return 'latin';
    return 'other';
  }
  function looksTranslated(group) {
    if (group.kind !== 'line') return false;
    const lines = group.members.map((m) => m.text.trim()).filter(Boolean);
    if (lines.length < 2) return false;
    const scripts = lines.map(scriptOf);
    if (scripts.some((s) => s === 'other')) return false;
    const head = scripts[0];
    const split = scripts.findIndex((s) => s !== head);
    if (split <= 0) return false;
    if (!scripts.slice(split).every((s) => s !== head)) return false;
    return lines.slice(split).some((l) => l.length >= 2);
  }

  await test('re-running skips a single comment that already has a translation', () => {
    const code = ['// Load the config', '// 加载配置', 'const x = 1;'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    assert.equal(looksTranslated(group), true);
  });

  await test('re-running skips a translated paragraph', () => {
    const code = [
      '// Load the config,',
      '// then run it.',
      '// 加载配置再运行。',
      'const x = 1;'
    ].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    assert.equal(looksTranslated(group), true);
  });

  await test('a genuine multi-line comment is not mistaken for a translation', () => {
    const cases = [
      ['// Load the config,', '// then run it.'],
      ['// Use the API v2', '// 返回 JSON 的接口', '// it never fails'],
      ['// 读取配置', '// 然后运行']
    ];
    const lang = syntaxFor('typescript');
    for (const lines of cases) {
      const code = [...lines, 'const x = 1;'].join('\n');
      const { comments } = scanComments(code, lang);
      const [group] = groupComments(comments, true);
      assert.equal(looksTranslated(group), false, lines.join(' / '));
    }
  });

  await test('translating a fresh file twice in one pass is not blocked', () => {
    const code = ['// a note', 'const x = 1;'].join('\n');
    const lang = syntaxFor('typescript');
    const { comments } = scanComments(code, lang);
    const [group] = groupComments(comments, true);
    assert.equal(looksTranslated(group), false);
  });

  await test('python file round trip keeps comments and code intact', () => {
    const code = ['def f():', '    # do the thing', '    return 1'].join('\n');
    const out = applyInsertions(code, 'python', { 'do the thing': '执行操作' });
    assert.equal(out, ['def f():', '    # do the thing', '    # 执行操作', '    return 1'].join('\n'));
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
