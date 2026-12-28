import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- .mjs без описания типов: та же функция, что собирает deploy/worker.js
import { transpileDeploy } from '../scripts/transpile.mjs';
import {
  KEY_ALARM,
  KEY_APPROVED,
  KEY_FOREIGN,
  KEY_MANUAL,
  SUBREQUEST_LIMIT,
  parseRobotMerged,
  handleFetch,
  isProtected,
  matchProtected,
  parseManualList,
  parseMasterApps,
  parseProtectedList,
  runOnce,
  type Env,
} from './worker.js';
import { MemoryKV, MemoryMail, REPO, SITE, World, fakeSha, type MergeOptions } from './testing/world.js';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

function setup(world: World, extra: Partial<Env> = {}) {
  const kv = new MemoryKV();
  const mail = new MemoryMail();
  const env: Env = {
    STATE: kv,
    MAIL: mail,
    GITHUB_TOKEN: 'test-token',
    REPO,
    START_SHA: world.head,
    MAIL_FROM: 'watcher@site.example',
    MAIL_TO: 'artem@site.example',
    ...extra,
  };
  return { kv, mail, env };
}

/** Один запуск по расписанию через `minutes` минут. Считает настоящие обращения наружу. */
async function cron(world: World, env: Env, minutes = 5) {
  world.tick(minutes * 60_000);
  const before = world.calls.length;
  const report = await runOnce(env, world.fetch, world.now);
  const outside = world.calls.length - before;
  expect(outside).toBeLessThanOrEqual(50);
  expect(report.errors).toEqual([]);
  return { ...report, outside };
}

async function approvedOf(kv: MemoryKV): Promise<string | null> {
  return kv.get(KEY_APPROVED);
}

describe('GET /approved (стык «сторож — сервер»)', () => {
  it('200, text/plain, no-store, в теле только полный хеш', async () => {
    const kv = new MemoryKV();
    const sha = fakeSha('x');
    await kv.put(KEY_APPROVED, sha);
    const res = await handleFetch(new Request('https://w.example/approved'), { STATE: kv } as unknown as Env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe(`${sha}\n`);
  });

  it('годной версии нет или запись испорчена — 404; другие адреса — 404', async () => {
    const kv = new MemoryKV();
    const env = { STATE: kv } as unknown as Env;
    expect((await handleFetch(new Request('https://w.example/approved'), env)).status).toBe(404);
    await kv.put(KEY_APPROVED, 'ABC');
    expect((await handleFetch(new Request('https://w.example/approved'), env)).status).toBe(404);
    expect((await handleFetch(new Request('https://w.example/'), env)).status).toBe(404);
  });
});

describe('правки main', () => {
  it('годное слияние роботом → полный хеш в KV', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    const sha = w.merge();
    const r = await cron(w, env);
    expect(r.approved).toBe(sha);
    expect(await approvedOf(kv)).toBe(sha);
    expect(w.issues).toEqual([]);
  });

  it('прямой push в main → не годно, тревога в KV, issue «откатить», письмо', async () => {
    const w = new World();
    const { kv, env, mail } = setup(w);
    await cron(w, env);
    const good = w.merge();
    await cron(w, env);
    const bad = w.push();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(good);
    expect(w.issues.map((i) => i.title)).toEqual([`Откатить правку ${bad.slice(0, 7)}: негодная правка main`]);
    expect(w.issues[0]?.body).toContain('прямой push');
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(1);
    expect(mail.sent.some((m) => m.subject.includes('негодная правка main'))).toBe(true);
  });

  it('пока тревога в KV, годные версии не отмечаются; закрытый issue открывается заново; после негодной — только через manual-approved (W4)', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const good = w.merge();
    await cron(w, env);
    w.push();
    await cron(w, env);
    const later = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(good);
    const issue = w.issues[0];
    if (!issue) throw new Error('нет issue');
    issue.state = 'closed';
    await cron(w, env);
    expect(issue.state).toBe('open');
    expect(await approvedOf(kv)).toBe(good);
    kv.data.delete(KEY_ALARM);
    await cron(w, env);
    // Тревогу сняли, но после негодной правки годная версия сама не двигается.
    expect(await approvedOf(kv)).toBe(good);
    const after = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(good);
    // Артём называет правку: годной становится она, а правки после неё — как обычно.
    kv.data.set(KEY_MANUAL, later);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(after);
  });

  it('слияние запуском merge.yml из ветки → не годно', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ mergePath: '.github/workflows/merge.yml@claude/evil' });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.body.includes('нет запуска «merge PR #1'))).toBe(true);
  });

  it('слил не робот (нет запуска merge.yml) → не годно', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ mergePath: null });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues).toHaveLength(1);
  });

  it('строка ROBOT-MERGED разбирается строго; запуск merge.yml неуспешный, не на голове PR, у PR менялась база → не годно', async () => {
    const bad: MergeOptions[] = [
      { mergeLog: () => 'слито\n' },
      { mergeLog: (x) => `ROBOT-MERGED pr=${x.pr} head=${x.head} main=${x.main}\n` },
      { mergeLog: (x) => `t ROBOT-MERGED pr=${x.pr} head=${x.head} base=${x.base} main=${x.main}\n` },
      { mergeLog: (x) => `ROBOT-MERGED pr=${x.pr} head=${x.head} base=${x.base} main=${x.main}\nROBOT-MERGED pr=${x.pr} head=${x.head} base=${x.base} main=${x.main}\n` },
      { mergeLog: (x) => `ROBOT-MERGED pr=${x.pr} head=${x.head} base=${x.head} main=${x.main}\n` },
      { mergeLog: (x) => `ROBOT-MERGED pr=${x.pr} head=${x.head} base=${x.base} main=${x.base}\n` },
      { mergeConclusion: 'failure' },
      { mergeRunHeadSha: fakeSha('не голова PR') },
      { baseChanged: true },
      { targetRunsBeforeParentMs: 60_000 },
    ];
    for (const opts of bad) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      w.merge(opts);
      await cron(w, env);
      expect(await approvedOf(kv), JSON.stringify(Object.keys(opts))).toBe(w.root);
    }
  });

  it('parseRobotMerged: метка времени журнала допустима, иначе якорь в начале строки', () => {
    const a = fakeSha('a');
    const b = fakeSha('b');
    const c = fakeSha('c');
    expect(parseRobotMerged(`2026-12-12T09:00:01.1234567Z ROBOT-MERGED pr=5 head=${a} base=${b} main=${c}`)).toEqual({
      pr: 5,
      head: a,
      base: b,
      main: c,
    });
    expect(parseRobotMerged(`echo ROBOT-MERGED pr=5 head=${a} base=${b} main=${c}`)).toBeNull();
  });

  it('проверка «review» не из review.yml main на pull_request_target → не годно', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ reviewPath: '.github/workflows/review.yml@claude/task-1' });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.body.includes('вердикт «review» не найден'))).toBe(true);
  });

  it('красная CI или «вернуть» ревьюера до слияния → не годно', async () => {
    for (const opts of [
      { checks: { ci: 'failure' } },
      { reviews: { review: 'failure' } },
      { checks: {} },
      { reviews: {} },
    ] as MergeOptions[]) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      w.merge(opts);
      await cron(w, env);
      expect(await approvedOf(kv)).toBe(w.root);
    }
  });

  it('защищённый путь (не .github и не ops): нужны ещё security-review и independent-review; письмо даже о годной', async () => {
    const files = [{ filename: 'vitest.config.ts', status: 'modified' as const, sha: fakeSha('v') }];
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ files });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);

    const w2 = new World();
    const s2 = setup(w2);
    await cron(w2, s2.env);
    const sha = w2.merge({
      files,
      reviews: { review: 'success', 'security-review': 'success', 'independent-review': 'success' },
    });
    await cron(w2, s2.env);
    expect(await approvedOf(s2.kv)).toBe(sha);
    expect(s2.mail.sent.some((m) => m.subject.includes('правка защищённых файлов'))).toBe(true);
  });

  it('правка .github/ или ops/watcher/: годной сама не становится, только через manual-approved; письмо', async () => {
    const w = new World();
    const { kv, env, mail } = setup(w);
    await cron(w, env);
    const gh = w.merge({
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci2') }],
      mergePath: null,
      reviews: { review: 'success', 'security-review': 'success', 'independent-review': 'success' },
    });
    await cron(w, env);
    const after = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(mail.sent.some((m) => m.subject.includes(gh.slice(0, 7)))).toBe(true);
    expect(w.issues).toEqual([]);
    // Неверная запись (не 40 строчных hex) не считается.
    await kv.put(KEY_MANUAL, gh.toUpperCase());
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    await kv.put(KEY_MANUAL, `${gh}\n`);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(after);
  });

  it('правила робота, сторож, выкатка, слитые роботом при четырёх проверках: годно без manual-approved, дереву .github/ доверяем (#158)', async () => {
    const four = { review: 'success', 'security-review': 'success', 'independent-review': 'success' };
    for (const f of ['.github/workflows/ci.yml', 'ops/watcher/src/worker.ts', 'ops/server/deploy.sh']) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      const sha = w.merge({ files: [{ filename: f, status: 'modified', sha: fakeSha(`p ${f}`) }], reviews: four });
      await cron(w, env);
      expect(await approvedOf(kv), f).toBe(sha);
      expect(w.issues, f).toEqual([]);
      // Запуски из main дальше идут с нового дерева .github/: обычное слияние после него тоже годно.
      const next = w.merge();
      await cron(w, env);
      expect(await approvedOf(kv), f).toBe(next);
      expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(0);
    }
  });

  it('правила робота: три проверки, independent-review вернула или подделана из файла PR, или вместе с apps/ — негодно (#158)', async () => {
    const variants = [
      { name: 'три', reviews: { review: 'success', 'security-review': 'success' } },
      { name: 'вернула', reviews: { review: 'success', 'security-review': 'success', 'independent-review': 'failure' } },
      { name: 'подделка', reviews: { review: 'success', 'security-review': 'success', 'independent-review': 'success' }, fake: true },
      { name: 'с apps/', reviews: { review: 'success', 'security-review': 'success', 'independent-review': 'success' }, app: true },
    ];
    for (const v of variants) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      const files = [{ filename: '.github/workflows/ci.yml', status: 'modified' as const, sha: fakeSha(`v ${v.name}`) }];
      if (v.app) files.push({ filename: 'apps/server/src/app.ts', status: 'modified', sha: fakeSha(`app ${v.name}`) });
      const sha = w.merge({
        files,
        reviews: v.reviews,
        // Подделка: все четыре «зелёные», но запуск review.yml — из файла ветки, а не из main.
        ...(v.fake ? { reviewPath: '.github/workflows/review.yml@refs/heads/claude/x' } : {}),
      });
      await cron(w, env);
      expect(await approvedOf(kv), v.name).not.toBe(sha);
      expect(w.issues.some((i) => i.title.startsWith('Откатить правку')), v.name).toBe(true);
    }
  });

  it('ops/server/smoke.sh, даже слитый роботом при четырёх: ждёт manual-approved, без тревоги; после записи — годно (В2, #158)', async () => {
    const w = new World();
    const { kv, env, mail } = setup(w);
    await cron(w, env);
    const four = { review: 'success', 'security-review': 'success', 'independent-review': 'success' };
    const sha = w.merge({ files: [{ filename: 'ops/server/smoke.sh', status: 'modified', sha: fakeSha('smoke2') }], reviews: four });
    const after = w.merge();
    await cron(w, env);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues).toEqual([]);
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(0);
    expect(mail.sent.some((m) => m.subject.includes(sha.slice(0, 7)))).toBe(true);
    await kv.put(KEY_MANUAL, sha);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(after);
  });

  it('переименование из ops/server/smoke.sh, слитое роботом при четырёх: ждёт manual-approved, без тревоги (решение 7904430316)', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const four = { review: 'success', 'security-review': 'success', 'independent-review': 'success' };
    const sha = w.merge({
      files: [{ filename: 'ops/server/check-site.sh', previous_filename: 'ops/server/smoke.sh', status: 'renamed', sha: fakeSha('renamed smoke') }],
      reviews: four,
    });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues).toEqual([]);
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(0);
    await kv.put(KEY_MANUAL, sha);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
  });

  it('С4: правка правил робота, слитая не роботом, — в письме о ручном ожидании все найденные причины, а не одна', async () => {
    const w = new World();
    const { kv, env, mail } = setup(w);
    await cron(w, env);
    // Слито руками (нет merge.yml), и вердикта independent-review нет.
    const sha = w.merge({
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('c4 ci') }],
      mergePath: null,
      reviews: { review: 'success', 'security-review': 'success' },
    });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues).toEqual([]);
    const letter = mail.sent.find((m) => m.subject.includes(sha.slice(0, 7)));
    expect(letter?.text).toContain('слит не роботом');
    expect(letter?.text).toContain('вердикт «independent-review»');
  });

  it('30 правок правил робота подряд разбираются в лимите обращений за запуск (#158)', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const four = { review: 'success', 'security-review': 'success', 'independent-review': 'success' };
    let last = '';
    for (let i = 0; i < 30; i++) last = w.merge({ files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha(`ci n${i}`) }], reviews: four });
    let max = 0;
    for (let runs = 0; runs < 60; runs++) {
      const r = await cron(w, env);
      max = Math.max(max, r.outside);
      if (r.queueLeft === 0 && (await approvedOf(kv)) === last) break;
    }
    expect(await approvedOf(kv)).toBe(last);
    expect(max).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
  });

  it('ручная правка .github/: пока она ждёт manual-approved, её дереву не доверяем (запуск из ветки с ним → тревога); после — доверяем', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const gh = w.merge({
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci3') }],
      mergePath: null,
    });
    await cron(w, env);
    w.branches.set('claude/copy', gh);
    w.run({ path: '.github/workflows/ci.yml@refs/heads/claude/copy', event: 'push', head_branch: 'claude/copy', head_sha: gh });
    await cron(w, env);
    expect(w.issues.filter((i) => i.title.startsWith('Сменить ключ ревьюеров'))).toHaveLength(1);
    await kv.put(KEY_MANUAL, gh);
    kv.data.delete(KEY_ALARM);
    await cron(w, env);
    w.run({ path: '.github/workflows/ci.yml@refs/heads/claude/copy', event: 'push', head_branch: 'claude/copy', head_sha: gh });
    await cron(w, env);
    expect(w.issues.filter((i) => i.title.startsWith('Сменить ключ ревьюеров'))).toHaveLength(1);
    expect(await approvedOf(kv)).toBe(gh);
  });

  it('живая форма запусков (path без @ref, head_sha = голова PR, pull_requests пуст после слияния) — годно, без тревог', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const sha = w.merge();
    expect(w.runs.filter((r) => r.event === 'pull_request_target').every((r) => !r.path.includes('@') && (r.pull_requests ?? []).length === 0)).toBe(true);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
    expect(w.issues).toEqual([]);
  });

  it('у слитого PR менялась база → не годно, и запуски pull_request_target этого PR — тревога «сменить ключ»', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ baseChanged: true });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.title.startsWith('Сменить ключ ревьюеров') && i.body.includes('менялась база'))).toBe(true);
    expect(w.issues.some((i) => i.title.startsWith('Откатить правку') && i.body.includes('менялась база'))).toBe(true);
  });

  it('запуски ревью и слияния созданы раньше коммита родителя → не годно', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge({ targetRunsBeforeParentMs: 120_000 });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues[0]?.body ?? '').toContain('вердикт «review» не найден');
  });

  it('двойник: другой PR с той же головой (любое состояние) → не годно, как у merge.mjs', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const sha = w.merge();
    const pull = w.pulls.find((p) => p.merge_commit_sha === sha);
    if (!pull) throw new Error('нет PR');
    w.pulls.push({ number: 99, merged_at: null, merge_commit_sha: null, head: { ...pull.head }, base: { ref: 'develop' } });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    // Двойник с базой не main ловят и просмотр запусков (тревога), и разбор правки (негодна).
    expect(w.issues.some((i) => i.body.includes('двойник: PR #99'))).toBe(true);
    expect(w.issues.some((i) => i.title.startsWith('Сменить ключ ревьюеров') && i.body.includes('PR #99 в develop'))).toBe(true);
  });

  it('закрытый двойник из другой ветки с той же головой и базой-подделкой: его ревью не засчитывается, правка негодна', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const sha = w.merge({
      extraRuns: [
        {
          path: '.github/workflows/review.yml',
          event: 'pull_request_target',
          head_branch: 'claude/twin',
          display_title: 'review PR #1 @ ' + fakeSha('pr1 head'),
          pull_requests: [],
        },
      ],
    });
    const pull = w.pulls.find((p) => p.merge_commit_sha === sha);
    if (!pull) throw new Error('нет PR');
    w.pulls.push({ number: 98, merged_at: null, merge_commit_sha: null, state: 'closed', head: { sha: pull.head.sha, ref: 'claude/twin' }, base: { ref: 'claude/fake-base' } });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.title.startsWith('Откатить правку') && i.body.includes('из ветки claude/twin'))).toBe(true);
    expect(w.issues.some((i) => i.title.startsWith('Сменить ключ ревьюеров') && i.body.includes('ветка claude/twin'))).toBe(true);
  });

  it('список защищённых путей в main испорчен → правки не годны (отказ)', async () => {
    const w = new World();
    w.protectedListText = '{oops';
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues[0]?.body ?? '').toContain('не разобран');
  });

  it('merge.yml поменяли прямым push: следующие слияния не годны (дерево .github/ источника не из main)', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.push([{ filename: '.github/workflows/merge.yml', status: 'modified', sha: fakeSha('evil merge') }]);
    w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.body.includes('не доверенное'))).toBe(true);
  });

  it('история main переписана → тревога и issue', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge();
    await cron(w, env);
    // force-push: main указывает на правку, в истории которой нет курсора
    const other = fakeSha('чужая история');
    w.commits.set(other, { sha: other, parents: [], date: new Date(w.now).toISOString(), message: 'x', files: [] });
    w.head = other;
    await cron(w, env);
    expect(w.issues.some((i) => i.title.startsWith('Откатить: история main переписана'))).toBe(true);
    expect(await kv.get(KEY_ALARM)).not.toBeNull();
  });

  it('запуск merge.yml ещё идёт → правка ждёт следующего запуска сторожа, не объявляется негодной', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const sha = w.merge();
    const run = w.runs.find((r) => r.path.startsWith('.github/workflows/merge.yml'));
    if (!run) throw new Error('нет запуска');
    run.status = 'in_progress';
    run.updated_at = new Date(w.now + 3_600_000).toISOString();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues).toEqual([]);
    run.status = 'completed';
    run.updated_at = new Date(Date.parse(run.created_at) + 40_000).toISOString();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
  });

  it('300 правок разбираются за несколько запусков, каждый в лимите 50 обращений', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    let last = '';
    for (let i = 0; i < 300; i++) last = w.merge();
    let runs = 0;
    let max = 0;
    while (runs < 300) {
      const r = await cron(w, env);
      runs++;
      max = Math.max(max, r.outside);
      if (r.queueLeft === 0 && (await approvedOf(kv)) === last) break;
    }
    expect(await approvedOf(kv)).toBe(last);
    expect(max).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
    // Порядок величины для отчёта: ~12 обращений на правку при лимите 47 за запуск.
    expect(runs).toBeLessThanOrEqual(160);
    console.log(`300 правок: ${runs} запусков сторожа, максимум ${max} обращений за запуск`);
  });
});

describe('правка Мастера: слило приложение Системы (карточка 0.34, #648)', () => {
  const APP = { id: 555001, type: 'Bot' };
  const byApp = { openedBy: APP, mergedBy: APP };
  const on = { MASTER_APP_USERS: '555001' };
  const alarms = async (kv: MemoryKV): Promise<unknown[]> => JSON.parse((await kv.get(KEY_ALARM)) ?? '[]') as unknown[];

  it('зелёная CI — годная, без тревоги, одно спокойное письмо без слов о проверке; следующая правка команды тоже годная', async () => {
    const w = new World();
    const { kv, mail, env } = setup(w, on);
    await cron(w, env);
    const sha = w.merge({ app: byApp });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
    expect([await alarms(kv), w.issues]).toEqual([[], []]);
    expect(mail.sent.map((m) => m.subject)).toEqual([`[Сторож] вышла правка Мастера ${sha.slice(0, 7)}`]);
    const next = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(next);
    expect(mail.sent).toHaveLength(1);
  });

  it('.github/, ops/, smoke.sh и вместе с кодом приложения — годная; письмо одно и называет файлы; новому дереву .github/ доверяем', async () => {
    const w = new World();
    const { kv, mail, env } = setup(w, on);
    await cron(w, env);
    const names = ['.github/scripts/merge.mjs', 'ops/server/smoke.sh', 'ops/watcher/src/worker.ts', 'apps/server/src/app.ts'];
    const sha = w.merge({ app: byApp, files: names.map((filename) => ({ filename, status: 'modified', sha: fakeSha(filename) })) });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
    expect(mail.sent).toHaveLength(1);
    for (const f of names.slice(0, 3)) expect(mail.sent[0]?.text).toContain(`- ${f}`);
    const next = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(next);
    expect(w.issues).toEqual([]);
  });

  it('всё, что не подходит целиком, — тревога, как раньше', async () => {
    const other = { id: 777, type: 'Bot' };
    const variants: Record<string, { extra?: Partial<Env>; merge: MergeOptions }> = {
      'номер не задан': { extra: { MASTER_APP_USERS: '' }, merge: { app: byApp } },
      'номер с опечаткой': { extra: { MASTER_APP_USERS: '555001;x' }, merge: { app: byApp } },
      'слило другое приложение': { merge: { app: { openedBy: APP, mergedBy: other } } },
      'открыло другое приложение': { merge: { app: { openedBy: other, mergedBy: APP } } },
      'слил человек': { merge: { app: { openedBy: APP } } },
      'открыл человек': { merge: { app: { mergedBy: APP } } },
      'человек с тем же номером': { merge: { app: { openedBy: { id: APP.id, type: 'User' }, mergedBy: { id: APP.id, type: 'User' } } } },
      'ветка команды': { merge: { app: { ...byApp, branch: 'claude/x' } } },
      'ветка похожа': { merge: { app: { ...byApp, branch: 'masterful' } } },
      'ветка из форка': { merge: { app: { ...byApp, fork: true } } },
      'красная CI у PR команды': { merge: { checks: { ci: 'failure' } } },
      'красная CI, слил человек': { merge: { app: { openedBy: APP }, checks: { ci: 'failure' } } },
    };
    for (const [name, v] of Object.entries(variants)) {
      const w = new World();
      const { kv, mail, env } = setup(w, { ...on, ...v.extra });
      await cron(w, env);
      const before = await approvedOf(kv);
      w.merge(v.merge);
      await cron(w, env);
      expect(await approvedOf(kv), name).toBe(before);
      expect(await alarms(kv), name).toHaveLength(1);
      expect(w.issues.map((i) => i.title.startsWith('Откатить правку')), name).toEqual([true]);
      expect(mail.sent.some((m) => m.subject.includes('правка Мастера')), name).toBe(false);
    }
  });

  it('CI красная, сломанная, незаконченная или её не было («всё равно») — годная, без тревоги, итог назван в письме', async () => {
    const variants: Record<string, { merge: MergeOptions; says: string }> = {
      красная: { merge: { checks: { ci: 'failure' } }, says: 'внедрено при красной проверке' },
      отменённая: { merge: { checks: { ci: 'cancelled' } }, says: 'внедрено при красной проверке' },
      'сломан сам ci.yml: запуск без задач': { merge: { checks: {} }, says: 'внедрено при красной проверке' },
      'ещё идёт': { merge: { ci: 'running' }, says: 'внедрено до конца проверки' },
      'позеленела после слияния': { merge: { ci: 'late' }, says: 'внедрено до конца проверки' },
      'запуска не было': { merge: { ci: 'none' }, says: 'внедрено без проверки' },
    };
    for (const [name, v] of Object.entries(variants)) {
      const w = new World();
      const { kv, mail, env } = setup(w, on);
      await cron(w, env);
      // С правкой .github/: её дереву доверяем, иначе негодной стала бы следующая правка команды.
      const sha = w.merge({ app: byApp, files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci master') }], ...v.merge });
      await cron(w, env);
      expect(await approvedOf(kv), name).toBe(sha);
      expect(mail.sent.map((m) => m.subject), name).toEqual([`[Сторож] вышла правка Мастера ${sha.slice(0, 7)}, ${v.says}`]);
      expect(mail.sent[0]?.text, name).toContain(`Приложение Системы слило правку, ${v.says}.\nЕсли это были не вы: отключите приложение в GitHub и верните прежнюю версию.`);
      const next = w.merge();
      await cron(w, env);
      expect(await approvedOf(kv), name).toBe(next);
      expect([await alarms(kv), w.issues], name).toEqual([[], []]);
    }
  });

  it('прощается только CI: смена базы, двойник, чужой запуск и два родителя — тревога и при зелёной, и при красной', async () => {
    const foreign = fakeSha('чужая ветка');
    const variants: Record<string, { merge?: MergeOptions; twin?: boolean; says: string }> = {
      'менялась база': { merge: { baseChanged: true }, says: 'менялась база' },
      'два родителя': { merge: { twoParents: true }, says: 'не один родитель' },
      двойник: { twin: true, says: 'двойник: PR #99' },
      'запуск двойника': { merge: { extraRuns: [{ path: '.github/workflows/ci.yml@refs/pull/98/merge', event: 'pull_request', head_branch: 'claude/twin' }] }, says: 'двойник: запуск' },
      'чужой запуск': {
        merge: { extraRuns: [{ path: '.github/workflows/ci.yml@refs/heads/claude/other', event: 'push', head_branch: 'claude/other', head_sha: foreign }] },
        says: 'из чужого файла',
      },
    };
    for (const [name, v] of Object.entries(variants)) {
      for (const ci of ['success', 'failure']) {
        const w = new World();
        const { kv, mail, env } = setup(w, on);
        await cron(w, env);
        const before = await approvedOf(kv);
        w.commits.set(foreign, { sha: foreign, parents: [w.head], date: new Date(w.now).toISOString(), message: 'x', files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci other') }] });
        w.branches.set('claude/other', foreign);
        const sha = w.merge({ app: byApp, checks: { ci }, ...v.merge });
        const pull = w.pulls.find((p) => p.merge_commit_sha === sha);
        if (v.twin && pull) w.pulls.push({ number: 99, merged_at: null, merge_commit_sha: null, head: { ...pull.head }, base: { ref: 'main' } });
        await cron(w, env);
        const what = `${name}, ci: ${ci}`;
        expect(await approvedOf(kv), what).toBe(before);
        expect(w.issues.find((i) => i.title.startsWith('Откатить правку'))?.body, what).toContain(v.says);
        expect(mail.sent.some((m) => m.subject.includes('правка Мастера')), what).toBe(false);
      }
    }
  });

  it('письмо о правке Мастера не теряется: не ушло — повтор в следующий запуск, и только на тот адрес', async () => {
    const w = new World();
    const { kv, mail, env } = setup(w, { ...on, MAIL_TO: 'a@example.com, b@example.com' });
    await cron(w, env);
    mail.down.add('b@example.com');
    const sha = w.merge({ app: byApp });
    await cron(w, env);
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
    expect(mail.sent.map((m) => m.to)).toEqual(['a@example.com']);
    mail.down.clear();
    await cron(w, env);
    await cron(w, env);
    expect(mail.sent.map((m) => m.to)).toEqual(['a@example.com', 'b@example.com']);
    expect(mail.sent[1]?.text).toBe(mail.sent[0]?.text);
  });

  it('после негодной правки и правка Мастера ждёт manual-approved, как все (W4)', async () => {
    const w = new World();
    const { kv, env } = setup(w, on);
    await cron(w, env);
    const before = await approvedOf(kv);
    w.push();
    w.merge({ app: byApp });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(before);
  });

  it('тридцать правок Мастера подряд — в лимите обращений за запуск', async () => {
    const w = new World();
    const { kv, mail, env } = setup(w, on);
    let last = '';
    for (let i = 0; i < 30; i++) last = w.merge({ app: byApp });
    for (let i = 0; i < 15 && (await approvedOf(kv)) !== last; i++) await cron(w, env);
    expect(await approvedOf(kv)).toBe(last);
    for (let i = 0; i < 10; i++) await cron(w, env);
    expect(mail.sent).toHaveLength(30);
  });

  it('номера: через запятую; одна опечатка — ни одного', () => {
    expect(parseMasterApps(undefined)).toEqual([]);
    expect(parseMasterApps(' 1, 22 ,')).toEqual([1, 22]);
    for (const bad of ['1,x', '0', '-5', '1.5', '1 2', 'system[bot]']) expect(parseMasterApps(bad), bad).toEqual([]);
  });
});

describe('запуски робота во всех ветках', () => {
  it('запуск из чужого файла проверок в ветке → issue «сменить ключ ревьюеров» и письмо', async () => {
    const w = new World();
    const { env, mail, kv } = setup(w);
    await cron(w, env);
    const branchHead = fakeSha('evil branch');
    w.commits.set(branchHead, {
      sha: branchHead,
      parents: [w.head],
      date: new Date(w.now).toISOString(),
      message: 'evil',
      files: [{ filename: '.github/workflows/steal.yml', status: 'added', sha: fakeSha('steal') }],
    });
    w.branches.set('claude/evil', branchHead);
    w.run({ path: '.github/workflows/steal.yml@refs/heads/claude/evil', event: 'push', head_branch: 'claude/evil', head_sha: branchHead });
    await cron(w, env);
    expect(w.issues.map((i) => i.title)).toEqual(['Сменить ключ ревьюеров: запуск из чужого файла workflow (1)']);
    expect(await kv.get(KEY_FOREIGN)).toBeNull();
    expect(mail.sent.some((m) => m.subject.includes('сменить ключ ревьюеров'))).toBe(true);
  });

  it('запуск из изменённого ci.yml между пушем и слиянием делает слияние негодным', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const evil = fakeSha('evil head');
    w.commits.set(evil, {
      sha: evil,
      parents: [w.head],
      date: new Date(w.now).toISOString(),
      message: 'x',
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci evil') }],
    });
    w.branches.set('claude/other', evil);
    // Чужой запуск в другой ветке — после пуша головы PR и до слияния.
    w.merge({
      extraRuns: [{ path: '.github/workflows/ci.yml@refs/heads/claude/other', event: 'push', head_branch: 'claude/other', head_sha: evil }],
    });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(w.issues.some((i) => i.body.includes('из чужого файла'))).toBe(true);
  });

  it('pull_request_target с базой не main → тревога и issue «сменить ключ»', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.run({ path: '.github/workflows/review.yml@claude/base', event: 'pull_request_target', head_branch: 'claude/x' });
    await cron(w, env);
    expect(w.issues.some((i) => i.title.startsWith('Сменить ключ ревьюеров'))).toBe(true);
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(1);
    const good = w.merge();
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(w.root);
    expect(good).not.toBe(w.root);
  });

  it('pull_request от PR, который сам меняет .github/: в KV foreign-runs, не тревога и не портит чужие слияния', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const ghHead = fakeSha('gh pr head');
    w.commits.set(ghHead, {
      sha: ghHead,
      parents: [w.head],
      date: new Date(w.now).toISOString(),
      message: 'gh pr',
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci new') }],
    });
    const sha = w.merge({
      extraRuns: [
        {
          path: '.github/workflows/ci.yml@refs/pull/77/merge',
          event: 'pull_request',
          head_sha: ghHead,
          head_branch: 'claude/gh',
          pull_requests: [{ number: 77, base: { ref: 'main' } }],
        },
      ],
    });
    await cron(w, env);
    expect(await approvedOf(kv)).toBe(sha);
    expect(w.issues).toEqual([]);
    const soft = JSON.parse((await kv.get(KEY_FOREIGN)) ?? '[]') as { pr: number }[];
    expect(soft.map((x) => x.pr)).toEqual([77]);
  });

  it('pull_request из форка (даже с secrets под .github/): не тревога, в KV foreign-runs (карточка 0.10)', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const head = fakeSha('fork head');
    w.commits.set(head, {
      sha: head,
      parents: [w.head],
      date: new Date(w.now).toISOString(),
      message: 'fork',
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha('ci fork') }],
    });
    w.compares.set(head, [
      { filename: '.github/workflows/ci.yml', status: 'modified', patch: '@@ -1 +1,2 @@\n+      t: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}' },
    ]);
    const sha = w.merge({
      extraRuns: [
        {
          path: '.github/workflows/ci.yml',
          event: 'pull_request',
          head_sha: head,
          head_branch: 'main',
          pull_requests: [],
          head_repository: { full_name: 'stranger/system' },
        },
      ],
    });
    await cron(w, env);
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(0);
    expect(w.issues).toEqual([]);
    expect(await approvedOf(kv)).toBe(sha);
    const soft = JSON.parse((await kv.get(KEY_FOREIGN)) ?? '[]') as { run: number }[];
    expect(soft).toHaveLength(1);
  });

  it('pull_request_target из форка на нашу ветку: правила базы из main → мягкий; подменены, база менялась, нет PR → тревога (#118)', async () => {
    for (const variant of ['trusted', 'evil-base', 'basechange', 'no-pr', 'own-branch'] as const) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      const forkHead = fakeSha(`fork target ${variant}`);
      w.commits.set(forkHead, { sha: forkHead, parents: [w.head], date: new Date(w.now).toISOString(), message: 'fork', files: [{ filename: 'apps/x.ts', status: 'modified', sha: fakeSha('x') }] });
      let base = w.head;
      if (variant === 'evil-base') {
        base = fakeSha('evil base');
        w.commits.set(base, { sha: base, parents: [w.head], date: new Date(w.now).toISOString(), message: 'evil', files: [{ filename: '.github/workflows/review.yml', status: 'modified', sha: fakeSha('evil review') }] });
      }
      w.branches.set('claude/old', base);
      if (variant !== 'no-pr') {
        w.pulls.push({ number: 77, merged_at: null, merge_commit_sha: null, state: 'open', head: { sha: forkHead, ref: 'patch-1' }, base: { ref: 'claude/old' } });
      }
      if (variant === 'basechange') w.events.set(77, [{ event: 'base_ref_changed', created_at: new Date(w.now).toISOString() }]);
      w.run({
        path: '.github/workflows/review.yml',
        event: 'pull_request_target',
        head_sha: forkHead,
        head_branch: 'patch-1',
        display_title: `review PR #77 @ ${forkHead}`,
        pull_requests: [],
        head_repository: { full_name: variant === 'own-branch' ? REPO : 'stranger/system' },
      });
      const sha = w.merge();
      await cron(w, env);
      const alarms = JSON.parse((await kv.get(KEY_ALARM)) ?? '[]') as unknown[];
      if (variant === 'trusted') {
        expect(alarms, variant).toHaveLength(0);
        expect(await approvedOf(kv)).toBe(sha);
        expect(JSON.parse((await kv.get(KEY_FOREIGN)) ?? '[]')).toHaveLength(1);
      } else {
        expect(alarms, variant).toHaveLength(1);
        expect(await approvedOf(kv)).not.toBe(sha);
      }
    }
  });

  it('форк-двойник (PR и запуски из форка на голове PR владельца, и удалённый форк) — не мешает: годно, без тревог (С1, С2)', async () => {
    for (const forkRepo of [{ full_name: 'stranger/system' }, null]) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      const sha = w.merge({
        extraRuns: [
          { path: '.github/workflows/ci.yml', event: 'pull_request', head_branch: 'main', pull_requests: [], head_repository: forkRepo },
          { path: '.github/workflows/review.yml', event: 'pull_request_target', head_branch: 'main', pull_requests: [], head_repository: forkRepo, display_title: 'review PR #98 @ x' },
        ],
      });
      const pull = w.pulls.find((p) => p.merge_commit_sha === sha);
      if (!pull) throw new Error('нет PR');
      w.pulls.push({ number: 98, merged_at: null, merge_commit_sha: null, state: 'open', head: { sha: pull.head.sha, ref: 'main', repo: forkRepo }, base: { ref: 'main' } });
      await cron(w, env);
      expect(await approvedOf(kv), JSON.stringify(forkRepo)).toBe(sha);
      expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(0);
      expect(w.issues).toEqual([]);
    }
  });

  it('запуск не pull_request с чужим head_repository (push) — по-старому: тревога', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    const head = fakeSha('fork push');
    w.commits.set(head, { sha: head, parents: [w.head], date: new Date(w.now).toISOString(), message: 'x', files: [{ filename: '.github/workflows/steal.yml', status: 'added', sha: fakeSha('steal2') }] });
    w.branches.set('claude/evil2', head);
    w.run({ path: '.github/workflows/steal.yml@refs/heads/claude/evil2', event: 'push', head_branch: 'claude/evil2', head_sha: head, head_repository: { full_name: 'stranger/system' } });
    await cron(w, env);
    expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]')).toHaveLength(1);
  });

  it('pull_request без PR, с базой не main, со сменой базы или с secrets под .github/ → жёсткая тревога (W1, б, п. 2)', async () => {
    for (const variant of ['empty', 'develop', 'secrets', 'basechange'] as const) {
      const w = new World();
      const { kv, env } = setup(w);
      await cron(w, env);
      const head = fakeSha(`pr head ${variant}`);
      w.commits.set(head, {
        sha: head,
        parents: [w.head],
        date: new Date(w.now).toISOString(),
        message: variant,
        files: [{ filename: '.github/workflows/ci.yml', status: 'modified', sha: fakeSha(`ci ${variant}`) }],
      });
      if (variant === 'basechange') w.events.set(78, [{ event: 'base_ref_changed', created_at: new Date(w.now).toISOString() }]);
      if (variant === 'secrets') {
        w.compares.set(head, [
          { filename: '.github/workflows/ci.yml', status: 'modified', patch: '@@ -1 +1,2 @@\n+      t: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}' },
        ]);
      }
      w.run({
        path: '.github/workflows/ci.yml@refs/pull/78/merge',
        event: 'pull_request',
        head_sha: head,
        head_branch: 'claude/x',
        pull_requests: variant === 'empty' ? [] : [{ number: 78, base: { ref: variant === 'develop' ? 'develop' : 'main' } }],
      });
      await cron(w, env);
      expect(JSON.parse((await kv.get(KEY_ALARM)) ?? '[]'), variant).toHaveLength(1);
      expect(w.issues.some((i) => i.title.startsWith('Сменить ключ ревьюеров')), variant).toBe(true);
      expect(await kv.get(KEY_FOREIGN), variant).toBeNull();
    }
  });

  it('свои запуски (из main, из PR без правки workflow) тревог не поднимают; простой запуск пишет KV не больше раза', async () => {
    const w = new World();
    const { kv, env } = setup(w);
    await cron(w, env);
    w.merge();
    await cron(w, env);
    const puts = kv.puts;
    await cron(w, env);
    expect(kv.puts - puts).toBeLessThanOrEqual(1);
    expect(w.issues).toEqual([]);
  });
});

describe('«жив ли»', () => {
  it('два провала подряд → одно письмо', async () => {
    const w = new World();
    const { env, mail } = setup(w, { SITE_URL: SITE });
    w.health = { status: 200, body: { status: 'ok', version: w.root } };
    await cron(w, env);
    w.health = 'down';
    await cron(w, env);
    expect(mail.sent).toHaveLength(0);
    await cron(w, env);
    await cron(w, env);
    expect(mail.sent.filter((m) => m.subject.includes('сайт не отвечает'))).toHaveLength(1);
  });

  it('версия сайта расходится с годной дольше 15 минут → одно письмо, повтор не чаще раза в сутки', async () => {
    const w = new World();
    const { env, mail } = setup(w, { SITE_URL: SITE });
    w.health = { status: 200, body: { status: 'ok', version: fakeSha('старая') } };
    const count = () => mail.sent.filter((m) => m.subject.includes('не на годной версии')).length;
    await cron(w, env);
    await cron(w, env);
    await cron(w, env);
    expect(count()).toBe(0);
    await cron(w, env);
    expect(count()).toBe(1);
    for (let i = 0; i < 12; i++) await cron(w, env, 60);
    expect(count()).toBe(1);
    for (let i = 0; i < 13; i++) await cron(w, env, 60);
    expect(count()).toBe(2);
    w.health = { status: 200, body: { status: 'ok', version: w.root } };
    await cron(w, env);
    expect(count()).toBe(2);
  });
});

describe('список защищённых путей', () => {
  it('папки, *, **/', () => {
    expect(matchProtected('.github/workflows/ci.yml', '.github/')).toBe(true);
    expect(matchProtected('github/x', '.github/')).toBe(false);
    expect(matchProtected('vitest.config.ts', 'vitest.config.ts')).toBe(true);
    expect(matchProtected('apps/vitest.config.ts', 'vitest.config.ts')).toBe(false);
    expect(matchProtected('tsconfig.json', '**/tsconfig*.json')).toBe(true);
    expect(matchProtected('apps/server/tsconfig.build.json', '**/tsconfig*.json')).toBe(true);
    expect(matchProtected('apps/server/tsconfig.json.bak', '**/tsconfig*.json')).toBe(false);
    expect(matchProtected('a/b.ts', '*.ts')).toBe(false);
    expect(matchProtected('b.ts', '*.ts')).toBe(true);
  });

  it('нет файла → защищена только .github/; испорчен → null (отказ)', () => {
    expect(parseProtectedList(null)).toEqual(['.github/']);
    expect(parseProtectedList('{oops')).toBeNull();
    expect(parseProtectedList('{"version":1,"paths":"a/"}')).toBeNull();
    expect(parseProtectedList('{"version":1,"paths":["a/"]}')).toEqual(['a/']);
  });

  const casesPath = here('../../../.github/robot-protected.cases.json');
  const listPath = here('../../../.github/robot-protected.json');
  it.skipIf(!existsSync(casesPath) || !existsSync(listPath))('общие пары из .github/robot-protected.cases.json', () => {
    const list = parseProtectedList(readFileSync(listPath, 'utf8'));
    const raw = JSON.parse(readFileSync(casesPath, 'utf8')) as unknown;
    const cases = (Array.isArray(raw) ? raw : ((raw as { cases?: unknown[] }).cases ?? [])) as unknown[];
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const [path, expected] = Array.isArray(c)
        ? (c as [string, boolean])
        : [(c as { path: string }).path, (c as { protected?: boolean; expected?: boolean }).protected ?? (c as { expected?: boolean }).expected];
      expect(list).not.toBeNull();
      expect(isProtected(path, list ?? []), path).toBe(expected);
    }
  });

  it('ручной список: только 40 строчных hex', () => {
    const a = fakeSha('a');
    expect([...parseManualList(`${a}\n${a.toUpperCase()}\nabc`)]).toEqual([a]);
    expect([...parseManualList(JSON.stringify([a]))]).toEqual([a]);
  });
});

describe('записанные ответы настоящего GitHub (репозиторий Системы, 12.12)', () => {
  // PR #8 и #10 слиты человеком, робота ещё нет: сторож обязан назвать обе правки негодными.
  const dir = here('../test/recorded/');
  const read = (f: string): string => readFileSync(`${dir}${f}`, 'utf8');
  const START = 'dcb8084ee4819f9fc3fd672153637a5eb7fae7dc';
  const PR8 = 'dbd83b28c6dd980c83deb812dc8d0c9c6acd9362';
  const PR10 = 'fffdf9617cd7d358026ede897c1f5557abe51a67';
  const routes: Record<string, string> = {
    [`/commits?sha=main&per_page=50&page=1`]: read('commits-main.json'),
    [`/commits/${PR8}`]: read('commit-dbd83b2.json'),
    [`/commits/${PR8}/pulls`]: read('commit-dbd83b2-pulls.json'),
    [`/actions/runs?head_sha=24c8a4d2d63255735dc325b844b78cb5d5170b0d&per_page=100`]: read('runs-head-24c8a4d.json'),
    [`/commits/24c8a4d2d63255735dc325b844b78cb5d5170b0d/pulls?per_page=100`]: read('head-24c8a4d-pulls.json'),
    [`/issues/8/events?per_page=100&page=1`]: read('events-pr8.json'),
    [`/pulls?state=all&head=MartynovArtyom%3Aclaude%2Fproject-thread-w16ev9&per_page=100`]: read('branch-pulls-pr8.json'),
    [`/commits/${PR10}`]: read('commit-fffdf96.json'),
    [`/commits/${PR10}/pulls`]: read('commit-fffdf96-pulls.json'),
    [`/actions/runs?head_sha=20c2b7115832d53b3697bac13d930b3fac81ea6c&per_page=100`]: read('runs-head-pr10.json'),
    [`/commits/20c2b7115832d53b3697bac13d930b3fac81ea6c/pulls?per_page=100`]: read('head-pr10-pulls.json'),
    [`/issues/10/events?per_page=100&page=1`]: read('events-pr10.json'),
    [`/pulls?state=all&head=MartynovArtyom%3Aclaude%2Fproject-thread-sv5xrs&per_page=100`]: read('branch-pulls-pr10.json'),
    [`/contents?ref=${START}`]: read('contents-root-dcb8084.json'),
    [`/contents?ref=${PR8}`]: read('contents-root-dbd83b2.json'),
  };

  it('слияния PR #8 и #10 человеком → обе правки не годны, годной остаётся START_SHA', async () => {
    const kv = new MemoryKV();
    const issues: string[] = [];
    const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
      const path = input.replace(`https://api.github.com/repos/${REPO}`, '');
      if (init?.method === 'POST') {
        issues.push((JSON.parse(String(init.body)) as { title: string }).title);
        return new Response(JSON.stringify({ number: issues.length }), { status: 201 });
      }
      const body = routes[path];
      if (body !== undefined) return new Response(body, { status: 200 });
      // Запусков в репозитории ещё нет (записанные ответы runs-head-*.json пусты): тот же вид ответа.
      if (path.startsWith('/actions/runs?')) return new Response('{"total_count":0,"workflow_runs":[]}');
      // Файлов workflow в main ещё нет: GitHub отвечает 404 на /actions/workflows/<файл>/runs.
      if (path.startsWith('/actions/workflows/')) return new Response('{"message":"Not Found"}', { status: 404 });
      if (path.startsWith('/contents/')) return new Response('{"message":"Not Found"}', { status: 404 });
      return new Response(`{"message":"нет записи для ${path}"}`, { status: 501 });
    };
    const env: Env = { STATE: kv, GITHUB_TOKEN: 'test-token', REPO, START_SHA: START };
    const r = await runOnce(env, fetchFn, Date.parse('2026-12-12T09:00:00Z'));
    expect(r.errors).toEqual([]);
    expect(r.queueLeft).toBe(0);
    expect(r.approved).toBe(START);
    expect(issues).toEqual([`Откатить правку ${PR8.slice(0, 7)}: негодная правка main`, `Откатить правку ${PR10.slice(0, 7)}: негодная правка main`]);
    const alarm = JSON.parse((await kv.get(KEY_ALARM)) ?? '[]') as { reason: string }[];
    expect(alarm[0]?.reason).toContain('нет запуска «merge PR #8 @ 24c8a4d2d63255735dc325b844b78cb5d5170b0d»');
    expect(alarm[0]?.reason).toContain('вердикт «review» не найден');
  });
});

describe('выкладка', () => {
  it('deploy/worker.js собран из src/worker.ts (pnpm --filter @system/watcher build:deploy)', () => {
    const src = readFileSync(here('./worker.ts'), 'utf8');
    const built = readFileSync(here('../deploy/worker.js'), 'utf8');
    expect(built).toBe(transpileDeploy(src));
  });
});
