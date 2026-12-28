// Итоговая задача ci и учёт приёмочных тестов по частям (карточка 2.24, #266).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gate as realGate, NOWHERE, PARTS, SPLIT } from './ci-gate.mjs';
import { lines, part, SHARES } from './ci-chat-part.mjs';
import { outputs, testsOf } from './ci-tests.mjs';

// В примерах ниже t-5 — единственный тест, которому у робота идти негде (0.27).
const gate = (n) => realGate(n, { nowhere: ['t-5'] });
const ALL = ['t-1', 't-2', 't-3', 't-4', 't-5', 't-6', 't-7', 't-8', 't-9', 't-10'];
/** Зелёная полная проверка; over правит отдельные части. */
function needs(over = {}) {
  const n = { scope: { result: 'success', outputs: { full: 'true', sandbox: 'false' } } };
  for (const p of PARTS) n[p] = { result: 'success', outputs: {} };
  n.checks.outputs = { all: ALL.join(' ') };
  n['chat-1'].outputs = { ran: 't-1', skipped: '' };
  n['chat-2'].outputs = { ran: 't-2', skipped: '' };
  n['chat-3'].outputs = { ran: 't-6', skipped: '' };
  n['chat-4'].outputs = { ran: 't-7', skipped: '' };
  n['chat-5'].outputs = { ran: 't-8', skipped: '' };
  n['chat-6'].outputs = { ran: 't-9', skipped: '' };
  n['chat-7'].outputs = { ran: 't-10', skipped: '' };
  n.acceptance.outputs = { ran: 't-3', skipped: 't-4 t-5' };
  n.installs.outputs = { ran: 't-4', skipped: '' };
  for (const [k, v] of Object.entries(over)) n[k] = { ...n[k], ...v };
  return n;
}
const short = (over = {}) => {
  const n = { scope: { result: 'success', outputs: { full: 'false' } } };
  for (const p of PARTS) n[p] = { result: 'skipped', outputs: {} };
  return { ...n, ...over };
};
const red = (n, re) => {
  const g = gate(n);
  assert.equal(g.ok, false);
  assert.match(g.lines.join('\n'), re);
};

test('все части зелёные и тесты сошлись → зелёный; нигде не выполненные названы', () => {
  const g = gate(needs());
  assert.equal(g.ok, true, g.lines.join('\n'));
  assert.match(g.lines.join('\n'), /Приёмочных тестов 10: выполнено 9, не выполнялись нигде 1 \(t-5\)/);
});

test('любая часть не success при полной проверке → красный', () => {
  for (const p of PARTS) for (const result of ['failure', 'cancelled', 'skipped', undefined]) red(needs({ [p]: { result } }), new RegExp(`✗ ${p}:`));
});

test('короткая проверка документов: все части пропущены → зелёный, иначе красный', () => {
  assert.equal(gate(short()).ok, true);
  for (const result of ['success', 'failure', 'cancelled']) red(short({ checks: { result, outputs: {} } }), /✗ checks:/);
});

test('scope не успешна или не сказала, полная ли проверка → красный, даже если части пропущены', () => {
  for (const result of ['failure', 'cancelled', 'skipped']) red(short({ scope: { result, outputs: { full: 'false' } } }), /✗ scope/);
  for (const full of [undefined, '', 'yes', 'False']) red(short({ scope: { result: 'success', outputs: { full } } }), /scope не сказал/);
});

test('состав частей другой → красный', () => {
  const less = needs();
  delete less['chat-2'];
  red(less, /состав частей/);
  red({ ...needs(), extra: { result: 'success', outputs: {} } }, /состав частей/);
  red(null, /состав частей/);
});

test('тест потерян, лишний или посчитан дважды → красный', () => {
  red(needs({ 'chat-2': { outputs: { ran: 't-1', skipped: '' } } }), /тест t-2 есть в списке, но не попал/);
  red(needs({ acceptance: { outputs: { ran: 't-3 t-2', skipped: 't-4 t-5' } } }), /тест t-2 попал в несколько частей/);
  red(needs({ acceptance: { outputs: { ran: 't-3 t-99', skipped: 't-4 t-5' } } }), /тест t-99 .* не из полного списка/);
  red(needs({ acceptance: { outputs: { ran: 't-3', skipped: 't-4' } } }), /выполнено 8, ждём 10 − 1/);
});

test('нет списка или выходов части → красный', () => {
  red(needs({ checks: { outputs: {} } }), /нет полного списка/);
  for (const p of SPLIT) red(needs({ [p]: { outputs: {} } }), new RegExp(`${p}: ни одного выполненного`));
  red(needs({ installs: { outputs: {} } }), /installs: ни одного выполненного/);
});

test('installs: тест не включился (пропущен) → красный', () => {
  red(needs({ installs: { outputs: { ran: 't-4', skipped: 't-5' } } }), /installs: тесты не включились: t-5/);
});

test('замер песочницы: нужен и шёл → зелёный; нужен и промолчал или scope не ответил → красный', () => {
  const scope = (sandbox) => ({ outputs: { full: 'true', sandbox } });
  assert.equal(gate(needs({ scope: scope('true'), sandbox: { outputs: { measured: 'true' } } })).ok, true);
  for (const measured of [undefined, '', 'false']) red(needs({ scope: scope('true'), sandbox: { outputs: { measured } } }), /sandbox: замер нужен, но не шёл/);
  for (const v of [undefined, '', 'yes']) red(needs({ scope: scope(v) }), /нужен ли замер песочницы/);
});

/** Проверка, где t-10 — тест с пометкой @sandbox: в chat-7 пропущен, выполнен в sandbox. */
const ALL_BOX = [...ALL, 't-11'].join(' ');
const boxed = (over = {}) =>
  needs({
    checks: { outputs: { all: ALL_BOX, sandbox: 't-10' } },
    'chat-7': { outputs: { ran: 't-11', skipped: 't-10' } },
    sandbox: { outputs: { ran: 't-10', skipped: '' } },
    ...over,
  });

test('@sandbox: пропущен в части чата и выполнен в sandbox → зелёный, среди невыполненных его нет', () => {
  const g = gate(boxed());
  assert.equal(g.ok, true, g.lines.join('\n'));
  assert.match(g.lines.join('\n'), / {2}sandbox: выполнено 1\nПриёмочных тестов 11: выполнено 10, не выполнялись нигде 1 \(t-5\)/);
});

test('@sandbox: не выполнен или пропущен в sandbox → красный', () => {
  for (const outputs of [{}, { ran: '', skipped: '' }]) red(boxed({ sandbox: { outputs } }), /тест t-10 с пометкой @sandbox не выполнен в sandbox/);
  red(boxed({ sandbox: { outputs: { ran: 't-10', skipped: 't-5' } } }), /sandbox: тест t-5 не включился/);
});

test('@sandbox: в sandbox выполнен тест без пометки → красный', () => {
  red(boxed({ sandbox: { outputs: { ran: 't-10 t-5', skipped: '' } } }), /sandbox: тест t-5 без пометки/);
  red(needs({ sandbox: { outputs: { ran: 't-5', skipped: '' } } }), /sandbox: тест t-5 без пометки/);
});

test('@sandbox: забыт пропуск, тест выполнен и без песочницы → красный', () => {
  red(boxed({ 'chat-7': { outputs: { ran: 't-11 t-10', skipped: '' } } }), /тест t-10 с пометкой @sandbox выполнен в chat-7/);
});

test('@sandbox: забыта пометка, в части чата тест просто пропущен → красный', () => {
  red(boxed({ checks: { outputs: { all: ALL_BOX, sandbox: '' } }, sandbox: { outputs: {} } }), /chat-7: тест t-10 пропущен, а пометки @sandbox у него нет/);
});

test('@sandbox: помеченный тест выполнен в acceptance → красный (0.27)', () => {
  red(boxed({ acceptance: { outputs: { ran: 't-3 t-10', skipped: 't-4 t-5' } }, 'chat-7': { outputs: { ran: 't-11', skipped: '' } } }), /тест t-10 с пометкой @sandbox выполнен в acceptance/);
});

test('тест не выполнен ни в одной части → красный, кроме названного в NOWHERE (0.27)', () => {
  const n = needs({ acceptance: { outputs: { ran: 't-3', skipped: 't-4 t-5' } }, installs: { outputs: { ran: 't-3', skipped: '' } } });
  red(n, /✗ тест t-4 не выполнен ни в одной части/);
  assert.doesNotMatch(gate(n).lines.join('\n'), /✗ тест t-5/);
  assert.equal(realGate(needs()).ok, false, 'без исключения t-5 — красный');
  assert.equal(NOWHERE.length, 1);
  const own = { checks: { outputs: { all: [...ALL.slice(0, 4), ...ALL.slice(5), ...NOWHERE].join(' ') } }, acceptance: { outputs: { ran: 't-3', skipped: `t-4 ${NOWHERE[0]}` } } };
  const g = realGate(needs(own));
  assert.equal(g.ok, true, g.lines.join('\n'));
  // Запуск из ci.yml: своих исключений он не добавляет.
  const run = (x) => spawnSync(process.execPath, [fileURLToPath(new URL('./ci-gate.mjs', import.meta.url))], { env: { ...process.env, NEEDS: JSON.stringify(x) }, encoding: 'utf8' });
  assert.equal(run(needs(own)).status, 0);
  const lost = run(needs());
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /✗ тест t-5 не выполнен ни в одной части/);
});

test('ci.yml: gVisor ставится с закреплённым ключом и сверяется с минимальной версией; по ответу scope идёт только замер', () => {
  const box = jobs.get('sandbox');
  assert.match(box, /\. ops\/server\/apt-lib\.sh\n\s+gvisor_repo\n/);
  assert.match(box, /for n in 1 2 3; do/);
  assert.match(box, /::error::ХРАНИЛИЩЕ GVISOR НЕДОСТУПНО/);
  assert.match(box, /::error::КЛЮЧ ХРАНИЛИЩА GVISOR НЕ ТОТ/);
  assert.match(box, /::error::ПОДПИСЬ ХРАНИЛИЩА GVISOR НЕ СОШЛАСЬ/);
  assert.match(box, /\n\s+bash ops\/server\/runsc-check\.sh\n/);
  assert.match(box, /live\.sh "\$HEAD_SHA"\n\s+echo measured=true >> "\$GITHUB_OUTPUT"\n/);
  const steps = box.split(/^ {6}- name: /m).slice(1).map((s) => [s.split('\n')[0], /^ {8}if: \$\{\{ (.+) \}\}$/m.exec(s)?.[1]]);
  assert.deepEqual(steps.filter(([, when]) => when !== undefined), [
    ['Образ Системы и файл пароля базы для замера', "needs.scope.outputs.sandbox == 'true'"],
    ['Система без песочницы, замер, Система с песочницей', "needs.scope.outputs.sandbox == 'true'"],
    ['Журналы при сбое', 'failure()'],
  ]);
});

test('ci.yml: тесты @sandbox идут с песочницей и включаются там, итог сверяется со списком checks', () => {
  const box = jobs.get('sandbox');
  const order = ['COMPOSE_FILE=docker-compose.yml:docker-compose.sandbox.yml >> "$GITHUB_ENV"', 'uses: ./.github/actions/system', 'ПЕСОЧНИЦА НЕ РАБОТАЕТ', 'playwright test --grep @sandbox --pass-with-no-tests --workers=1', 'ci-tests.mjs sandbox "$RUNNER_TEMP/report.json"'].map((s) => box.indexOf(s));
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), String(order));
  assert.match(box, /^ {10}SANDBOX: '1'$/m);
  assert.match(box, /console\.log\(r\.status, .+\);"\)" \|\| true\n/, 'проба упала сама — строка о песочнице всё равно печатается');
  for (const [name, step] of [['measured', 'live'], ['ran', 'tests'], ['skipped', 'tests']]) assert.ok(box.includes(`      ${name}: \${{ steps.${step}.outputs.${name} }}\n`), name);
  assert.ok(jobs.get('checks').includes('      sandbox: ${{ steps.list.outputs.sandbox }}\n'));
  for (const [name, body] of jobs) if (name !== 'sandbox') assert.doesNotMatch(body, /SANDBOX: |COMPOSE_FILE/, name);
});

const spec = (id, status, tags = []) => ({ id, file: 'a.spec.ts', title: id, tags, tests: [{ status }] });

test('отчёт Playwright: вложенные группы, «ждём падения» выполнен, пропуск отдельно', () => {
  const report = { errors: [], suites: [{ specs: [spec('a', 'expected')], suites: [{ specs: [spec('b', 'skipped'), spec('c', 'unexpected')] }] }] };
  assert.deepEqual(outputs('ran', [report]), { ran: 'a c', skipped: 'b' });
  assert.deepEqual(outputs('list', [report]), { all: 'a b c', sandbox: '' });
});

test('отчёт Playwright: пометка @sandbox — отдельным списком; без поля tags — исключение; часть sandbox может быть пустой', () => {
  const report = { errors: [], suites: [{ specs: [spec('a', 'expected'), spec('b', 'skipped', ['sandbox']), spec('c', 'skipped', ['@sandbox', 'x']), spec('d', 'skipped', ['sandbox-2'])] }] };
  assert.equal(outputs('list', [report]).sandbox, 'b c');
  assert.throws(() => outputs('list', [{ suites: [{ specs: [{ ...spec('a', 'expected'), tags: undefined }] }] }]), /нет пометок/);
  assert.deepEqual(outputs('sandbox', [{ errors: [], suites: [] }]), { ran: '', skipped: '' });
  for (const mode of ['list', 'ran']) assert.throws(() => outputs(mode, [{ errors: [], suites: [] }]), /ни одного теста/);
  assert.deepEqual(outputs('sandbox', [report]), { ran: 'a', skipped: 'b c d' });
  assert.throws(() => outputs('sandbox', [{ errors: [{ message: 'нет модуля' }], suites: [] }]), /нет модуля/);
});

test('отчёт с ошибкой загрузки, пустой или чужой → исключение', () => {
  assert.throws(() => testsOf({ errors: [{ message: 'нет модуля' }], suites: [] }), /нет модуля/);
  assert.throws(() => testsOf({ errors: [], suites: [] }), /ни одного теста/);
  assert.throws(() => testsOf({}), /не JSON-отчёт/);
  assert.throws(() => outputs('иначе', [{ suites: [{ specs: [spec('a', 'expected')] }] }]), /неизвестный режим/);
});

// ci.yml читается как текст: разборщика YAML среди зависимостей нет.
const YML = readFileSync(fileURLToPath(new URL('../workflows/ci.yml', import.meta.url)), 'utf8');
const jobs = new Map(
  YML.slice(YML.indexOf('\njobs:\n') + 7)
    .split(/^(?= {2}[\w-]+:$)/m)
    .map((b) => [/^ {2}([\w-]+):$/m.exec(b)?.[1], b])
    .filter(([name]) => name),
);

test('ci.yml: у итоговой ci в needs все остальные задачи, она идёт всегда', () => {
  const others = [...jobs.keys()].filter((n) => n !== 'ci').sort();
  assert.deepEqual(others, ['scope', ...PARTS].sort());
  const ci = jobs.get('ci');
  const list = /^ {4}needs: \[(.+)\]$/m.exec(ci)[1].split(', ').sort();
  assert.deepEqual(list, others);
  assert.match(ci, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  assert.match(ci, /NEEDS: \$\{\{ toJSON\(needs\) \}\}\n\s+run: node \.github\/scripts\/ci-gate\.mjs\n/);
});

test('ci.yml: имя каждой задачи равно ключу, части пропускаются только по ответу scope, сбои не глушатся', () => {
  for (const [name, body] of jobs) {
    assert.match(body, new RegExp(`^ {4}name: ${name}$`, 'm'));
    if (PARTS.includes(name)) assert.match(body, /^ {4}needs: scope\n {4}if: \$\{\{ needs\.scope\.outputs\.full == 'true' \}\}$/m, name);
  }
  assert.doesNotMatch(YML, /^\s*continue-on-error:/m);
});

test('ci.yml: части chat-* делят этап 3 без пропуска: у каждой свой номер по порядку, долей столько же, предел 15 минут', () => {
  const chats = PARTS.filter((p) => p.startsWith('chat-'));
  assert.deepEqual(chats, SPLIT.filter((p) => p.startsWith('chat-')));
  assert.equal(SHARES.length, chats.length);
  chats.forEach((name, i) => {
    const body = jobs.get(name);
    assert.equal(name, `chat-${i + 1}`);
    const run = [
      '          pnpm exec playwright test tests/acceptance/stage3/ --list --reporter=json > "$RUNNER_TEMP/list.json"',
      `          node .github/scripts/ci-chat-part.mjs ${i + 1} "$RUNNER_TEMP/list.json" > "$RUNNER_TEMP/part.txt"`,
    ];
    assert.ok(body.includes(`        run: |\n${run.join('\n')}\n      - name: `), name);
    assert.ok(body.includes('        run: pnpm exec playwright test tests/acceptance/stage3/ --test-list "$RUNNER_TEMP/part.txt" --workers=1 --reporter=list,json\n'), name);
    assert.match(body, /^ {4}timeout-minutes: 15$/m, name);
  });
  assert.doesNotMatch(YML, /--shard/);
});

test('части чата: при любом числе тестов каждый ровно в одной, порядок файла сохранён', () => {
  for (let n = SHARES.length * 4; n <= 700; n++) {
    const list = Array.from({ length: n }, (_, i) => `a.spec.ts › ${i}`);
    assert.deepEqual(SHARES.flatMap((_, i) => part(list, i + 1)), list);
  }
  const now = Array.from({ length: SHARES.reduce((a, b) => a + b) }, (_, i) => String(i));
  assert.deepEqual(SHARES.map((_, i) => part(now, i + 1).length), SHARES);
});

test('части чата: нет такой части, пустая часть → исключение', () => {
  for (const n of [0, SHARES.length + 1, 1.5, Number('x')]) assert.throws(() => part(['a'], n), /части .* нет/);
  assert.throws(() => part(['a'], 1), /не досталось/);
});

test('список части: файл, группы и название; непонятный отчёт или название → исключение', () => {
  const s = (title, file = 'a.spec.ts') => ({ file, title });
  const report = (...suites) => ({ errors: [], suites });
  assert.deepEqual(lines(report({ title: 'a.spec.ts', specs: [s('один')], suites: [{ title: 'группа', specs: [s('два')] }] })), ['a.spec.ts › один', 'a.spec.ts › группа › два']);
  assert.throws(() => lines({}), /не JSON-отчёт/);
  assert.throws(() => lines(report()), /ни одного теста/);
  assert.throws(() => lines({ errors: [{ message: 'нет модуля' }], suites: [] }), /нет модуля/);
  assert.throws(() => lines(report({ specs: [s('а'), s('а')] })), /с одним названием/);
  for (const bad of ['', 'а › б', 'а\nб', undefined]) assert.throws(() => lines(report({ specs: [s(bad)] })), /не годится/);
});
