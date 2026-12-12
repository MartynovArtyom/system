// review.yml, job reviewer: запуск Claude Code (закреплённая версия, см. review.yml) на задании из файла.
// Задание идёт в stdin из файла: никаких ограничений длины env/аргумента (в Linux ≤ 128 КБ на строку).
// Claude получает только инструмент ответа по схеме: --tools "" отключает все встроенные инструменты,
// --strict-mcp-config без --mcp-config — ни одного MCP-сервера; запрет списком — второй рубеж.
// Окружение процесса — только PATH, пустой HOME и ключ; рабочая папка — пустая.
// Выход: execution_file (все сообщения stream-json массивом, в том числе init со списком инструментов)
// и verdict_file (structured_output итогового сообщения или null) — их читает review-verdict.mjs.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SCHEMA = JSON.stringify({
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['принято', 'вернуть'] }, comment: { type: 'string' } },
  required: ['verdict', 'comment'],
  additionalProperties: false,
});

export const DENY =
  'Bash,BashOutput,KillShell,KillTask,TaskOutput,Read,Write,Edit,MultiEdit,NotebookEdit,Glob,Grep,LS,WebFetch,WebSearch,Task,Agent,TodoWrite,Skill,SlashCommand,ExitPlanMode,ListMcpResourcesTool,ReadMcpResourceTool';

export const ARGS = [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--permission-mode',
  'dontAsk',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--setting-sources',
  '',
  '--tools',
  '',
  '--disallowedTools',
  DENY,
  '--json-schema',
  SCHEMA,
];

/**
 * Запускает bin с ARGS, stdin — файл задания. Возвращает {code, executionFile, verdictFile, messages}.
 * env — полное окружение процесса (ничего не наследуется).
 */
export function runClaude({ bin, promptFile, outDir, env, timeoutMs = 15 * 60_000 }) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(outDir, 'cwd-'));
  const fd = openSync(promptFile, 'r');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ARGS, { cwd, env, stdio: [fd, 'pipe', 'inherit'] });
    closeSync(fd);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const messages = out
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      const result = [...messages].reverse().find((m) => m.type === 'result');
      const executionFile = join(outDir, 'execution.json');
      const verdictFile = join(outDir, 'verdict.json');
      writeFileSync(executionFile, JSON.stringify(messages), { mode: 0o600 });
      writeFileSync(verdictFile, JSON.stringify(result?.structured_output ?? null), { mode: 0o600 });
      resolve({ code, executionFile, verdictFile, messages });
    });
  });
}

/**
 * Окружение процесса Claude: только PATH, пустой HOME, ключ и запрет автообновления и необязательного
 * сетевого трафика (телеметрия и т. п.) — запускается всегда закреплённый бинарник.
 */
export function childEnv(home, token) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: home,
    CLAUDE_CODE_OAUTH_TOKEN: token ?? '',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

/**
 * Если вердикта нет — тип ошибки из итогового сообщения (для журнала); если вердикт есть — null.
 * Пишутся subtype, is_error, api_error_status, признак предела; текст ответа — только при ошибке,
 * до 200 символов, через JSON.stringify (переводы строк экранированы, команду раннеру не подать).
 * Признак предела: api_error_status 429 или целые слова «rate limit», «usage limit», «quota» в тексте ошибки.
 * Текст задания и ключ сюда не попадают.
 */
export function diagnose(messages) {
  const result = [...messages].reverse().find((m) => m?.type === 'result');
  if (result?.structured_output) return null;
  if (!result) return 'итогового сообщения нет';
  const text = result.is_error ? String(result.result ?? '') : '';
  const limit = Number(result.api_error_status) === 429 || /\b(rate[ _-]?limit(ed)?|usage[ _-]?limit|quota)\b/i.test(text);
  return [
    `subtype=${result.subtype ?? '?'}`,
    `is_error=${Boolean(result.is_error)}`,
    `api_error_status=${result.api_error_status ?? '—'}`,
    `предел=${limit ? 'похоже' : 'нет признаков'}`,
    result.is_error ? `текст=${JSON.stringify(text.slice(0, 200))}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

async function main() {
  const outDir = join(process.env.RUNNER_TEMP ?? '/tmp', 'robot-claude');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(outDir, 'home-'));
  const r = await runClaude({
    bin: process.env.CLAUDE_BIN,
    promptFile: process.env.PROMPT_FILE,
    outDir,
    env: childEnv(home, process.env.CLAUDE_CODE_OAUTH_TOKEN),
  });
  console.log(`claude: код выхода ${r.code}, сообщений ${r.messages.length}`);
  const why = diagnose(r.messages);
  if (why) console.log(`claude: вердикта нет — ${why}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `execution_file=${r.executionFile}\nverdict_file=${r.verdictFile}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
