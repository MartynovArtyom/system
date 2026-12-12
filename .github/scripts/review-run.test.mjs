// Задание ревьюеру идёт файлом и через stdin: PR больше 128 КБ не упирается в предел env/аргумента Linux.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writePromptFile } from './review-input.mjs';
import { ARGS, runClaude } from './review-run.mjs';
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
