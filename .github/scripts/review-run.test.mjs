// Задание ревьюеру идёт файлом и через stdin: PR больше 128 КБ не упирается в предел env/аргумента Linux.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { capCard, writePromptFile } from './review-input.mjs';
import { ARGS, childEnv, diagnose, runClaude } from './review-run.mjs';
import { parseVerdict, toolsFromExecution } from './review-verdict.mjs';

// Подставной claude: читает stdin целиком, отвечает init + result в формате stream-json.
function fakeClaude(dir) {
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    `#!${process.execPath}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (buf += d));
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const env = Object.keys(process.env).sort().join(',');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [] }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { verdict: 'принято', comment: JSON.stringify({ bytes: Buffer.byteLength(buf), tail: buf.slice(-20), args, env, cwd: process.cwd() }) } }));
});
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test('diff 250 КБ: задание файлом → stdin, без «Argument list too long»; ответ и список инструментов читаются', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robot-run-'));
  const diff = `${'+строка diff '.repeat(14_000)}\n`; // > 250 КБ в UTF-8
  const text = `инструкция\n\n=== НАЧАЛО ДАННЫХ PR ===\n${diff}=== КОНЕЦ ДАННЫХ PR ===\n`;
  assert.ok(Buffer.byteLength(text) > 250_000, `задание ${Buffer.byteLength(text)} байт`);
  const promptFile = writePromptFile(join(dir, 'prompt'), 'security-review', text);
  assert.equal(statSync(promptFile).mode & 0o777, 0o600);

  const r = await runClaude({ bin: fakeClaude(dir), promptFile, outDir: join(dir, 'out'), env: { PATH: '/usr/bin:/bin', HOME: dir, CLAUDE_CODE_OAUTH_TOKEN: 'x' } });
  assert.equal(r.code, 0);
  const v = parseVerdict(readFileSync(r.verdictFile, 'utf8'));
  assert.equal(v.verdict, 'принято');
  const seen = JSON.parse(v.text);
  assert.equal(seen.bytes, Buffer.byteLength(text), 'claude получил задание целиком');
  assert.equal(seen.tail, text.slice(-20));
  assert.deepEqual(seen.args, ARGS);
  assert.equal(seen.env, 'CLAUDE_CODE_OAUTH_TOKEN,HOME,PATH', 'окружение — только PATH, HOME и ключ');
  assert.ok(seen.cwd.includes('cwd-'), 'рабочая папка — пустая временная');
  assert.deepEqual(toolsFromExecution(readFileSync(r.executionFile, 'utf8')), { tools: ['StructuredOutput'], mcp: [] });
});

test('ARGS: все встроенные инструменты выключены, MCP только из --mcp-config (его нет), запрет списком на месте', () => {
  const at = (flag) => ARGS[ARGS.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.ok(ARGS.includes('--strict-mcp-config'));
  assert.ok(!ARGS.includes('--mcp-config'));
  assert.equal(at('--permission-mode'), 'dontAsk');
  assert.equal(at('--setting-sources'), '');
  for (const t of ['Bash', 'Read', 'WebFetch', 'Task', 'Agent']) assert.ok(at('--disallowedTools').split(',').includes(t), t);
});

test('нет итогового сообщения — вердикта нет', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robot-run-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>process.exit(1));\n`);
  chmodSync(bin, 0o755);
  const promptFile = writePromptFile(join(dir, 'p'), 'review', 'x');
  const r = await runClaude({ bin, promptFile, outDir: join(dir, 'out'), env: { PATH: '/usr/bin:/bin', HOME: dir } });
  assert.equal(r.code, 1);
  assert.equal(parseVerdict(readFileSync(r.verdictFile, 'utf8')).ok, false);
});

test('childEnv: только PATH, HOME, ключ и запрет автообновления и необязательного трафика', () => {
  assert.deepEqual(Object.keys(childEnv('/h', 'k')).sort(), ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_OAUTH_TOKEN', 'DISABLE_AUTOUPDATER', 'HOME', 'PATH']);
  assert.equal(childEnv('/h', 'k').DISABLE_AUTOUPDATER, '1');
  assert.equal(childEnv('/h', undefined).CLAUDE_CODE_OAUTH_TOKEN, '');
});

test('diagnose: вердикт есть — null; нет итога; признак предела только по 429 и целым словам', () => {
  assert.equal(diagnose([{ type: 'result', structured_output: { verdict: 'принято' } }]), null);
  assert.equal(diagnose([{ type: 'system' }]), 'итогового сообщения нет');
  const limit429 = diagnose([{ type: 'result', subtype: 'error', is_error: true, api_error_status: 429, result: 'x' }]);
  assert.match(limit429, /предел=похоже/);
  assert.match(diagnose([{ type: 'result', is_error: true, result: 'Claude AI usage limit reached' }]), /предел=похоже/);
  assert.match(diagnose([{ type: 'result', is_error: true, result: 'Rate limited, retry later' }]), /предел=похоже/);
  for (const t of ['accurate generate integrate', 'unlimited', 'separate', 'deprecated usage']) {
    assert.match(diagnose([{ type: 'result', is_error: true, result: t }]), /предел=нет признаков/, t);
  }
});

test('diagnose: текст — только при ошибке, ≤ 200 символов, переводы строк экранированы', () => {
  const noErr = diagnose([{ type: 'result', subtype: 'success', is_error: false, result: 'ответ модели с diff' }]);
  assert.ok(!noErr.includes('текст='), noErr);
  const long = diagnose([{ type: 'result', is_error: true, result: `a\n::stop-commands::x${'б'.repeat(500)}` }]);
  const shown = JSON.parse(long.slice(long.indexOf('текст=') + 'текст='.length));
  assert.ok(shown.length <= 200);
  assert.ok(!long.includes('\n'), 'перевод строки не попадает в журнал как есть');
});

test('карточка длиннее предела обрезается с пометкой', () => {
  assert.equal(capCard('коротко', 100), 'коротко');
  const c = capCard('x'.repeat(150), 100);
  assert.ok(c.startsWith('x'.repeat(100)) && c.includes('карточка обрезана: 150 символов'));
});

