// Итоговая задача ci и учёт приёмочных тестов по частям (карточка 2.24, #266).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gate, PARTS, SPLIT } from './ci-gate.mjs';
import { outputs, testsOf } from './ci-tests.mjs';

const ALL = ['t-1', 't-2', 't-3', 't-4', 't-5', 't-6', 't-7', 't-8', 't-9'];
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
  assert.match(g.lines.join('\n'), /Приёмочных тестов 9: выполнено 8, не выполнялись нигде 1 \(t-5\)/);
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
  red(needs({ acceptance: { outputs: { ran: 't-3', skipped: 't-4' } } }), /выполнено 7, ждём 9 − 1/);
});

test('нет списка или выходов части → красный', () => {
  red(needs({ checks: { outputs: {} } }), /нет полного списка/);
  for (const p of SPLIT) red(needs({ [p]: { outputs: {} } }), new RegExp(`${p}: ни одного выполненного`));
  red(needs({ installs: { outputs: {} } }), /installs: ни одного выполненного/);
});

test('installs: тест не включился (пропущен) → красный', () => {
  red(needs({ installs: { outputs: { ran: 't-4', skipped: 't-5' } } }), /installs: тесты не включились: t-5/);
});

test('песочница: нужна и шла → зелёный; нужна и промолчала или scope не ответил → красный', () => {
  const scope = (sandbox) => ({ outputs: { full: 'true', sandbox } });
  assert.equal(gate(needs({ scope: scope('true'), sandbox: { outputs: { ran: 'true' } } })).ok, true);
  for (const ran of [undefined, '', 'false']) red(needs({ scope: scope('true'), sandbox: { outputs: { ran } } }), /sandbox: проверка нужна, но не шла/);
  for (const v of [undefined, '', 'yes']) red(needs({ scope: scope(v) }), /нужна ли проверка песочницы/);
});

test('ci.yml: gVisor ставится с закреплённым ключом и сверяется с минимальной версией, каждый шаг песочницы — по ответу scope', () => {
  const box = jobs.get('sandbox');
  assert.match(box, /\. ops\/server\/apt-lib\.sh\n\s+gvisor_repo\n/);
  assert.match(box, /\n\s+bash ops\/server\/runsc-check\.sh\n/);
  assert.match(box, /live\.sh "\$HEAD_SHA"\n\s+echo ran=true >> "\$GITHUB_OUTPUT"\n/);
  const steps = box.split(/^ {6}- name: /m).slice(1);
  for (const s of steps) assert.match(s, /^ {8}if: \$\{\{ (needs\.scope\.outputs\.sandbox == 'true'|failure\(\)) \}\}$/m, s.split('\n')[0]);
});

const spec = (id, status) => ({ id, file: 'a.spec.ts', title: id, tests: [{ status }] });

test('отчёт Playwright: вложенные группы, «ждём падения» выполнен, пропуск отдельно', () => {
  const report = { errors: [], suites: [{ specs: [spec('a', 'expected')], suites: [{ specs: [spec('b', 'skipped'), spec('c', 'unexpected')] }] }] };
  assert.deepEqual(outputs('ran', [report]), { ran: 'a c', skipped: 'b' });
  assert.deepEqual(outputs('list', [report]), { all: 'a b c' });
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

test('ci.yml: части chat-* делят этап 3 без пропуска: --shard=1/N … N/N, предел у каждой 15 минут', () => {
  const chats = PARTS.filter((p) => p.startsWith('chat-'));
  assert.deepEqual(chats, SPLIT.filter((p) => p.startsWith('chat-')));
  chats.forEach((name, i) => {
    const body = jobs.get(name);
    assert.match(body, new RegExp(`playwright test tests/acceptance/stage3/ --fully-parallel --workers=1 --shard=${i + 1}/${chats.length} `), name);
    assert.match(body, /^ {4}timeout-minutes: 15$/m, name);
  });
});
