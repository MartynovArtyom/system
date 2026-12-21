// Правила робота без обращений к GitHub: что PR трогает и что из этого следует.
// Карточка 0.3 (#3), план разработки ред. 9, раздел 3; стык «робот — сторож» (комментарий техлида в #3).
// Чистые функции, проверяются .github/scripts/*.test.mjs (node --test).

export const ACCEPTANCE_DIR = 'tests/acceptance/';
export const EXPECTED_FAIL_FILE = 'tests/expected-fail.json';

/**
 * Шаблон из .github/robot-protected.json → RegExp.
 * Запись с «/» на конце — папка со всем содержимым. Иначе шаблон: «*» — любые знаки, кроме «/»;
 * «**\/» в начале — любая глубина (включая корень). Сравнивается весь путь от корня репозитория.
 */
export function patternToRegExp(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) throw new Error(`плохой шаблон: ${JSON.stringify(pattern)}`);
  let rest = pattern;
  let prefix = '';
  if (rest.startsWith('**/')) {
    prefix = '(?:.*/)?';
    rest = rest.slice(3);
  }
  if (rest.includes('**')) throw new Error(`«**» допустим только в начале шаблона: ${pattern}`);
  const body = rest
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  const tail = rest.endsWith('/') ? '.*' : '';
  return new RegExp(`^${prefix}${body}${tail}$`);
}

export function loadProtected(json) {
  if (json?.version !== 1 || !Array.isArray(json.paths)) {
    throw new Error('robot-protected.json: ожидается {"version": 1, "paths": [...]}');
  }
  return json.paths.map((p) => ({ pattern: p, re: patternToRegExp(p) }));
}

export function matchProtected(path, compiled) {
  return compiled.filter((c) => c.re.test(path)).map((c) => c.pattern);
}

/**
 * Пути, при которых нужен второй ревьюер — безопасности (карточка: шов, права, журнал, шифрование,
 * вход, загрузки, .github, ops/). Модулей ещё нет, поэтому узнаём их по имени папки или файла.
 * Когда модули появятся, техлид сверяет этот список с их настоящими именами (правка — отдельным PR).
 */
export const SECURITY_SEGMENTS = {
  шов: ['seam', 'db', 'database', 'migrations'],
  права: ['rights', 'permissions', 'access', 'acl', 'roles'],
  журнал: ['journal', 'audit'],
  шифрование: ['crypto', 'encryption', 'vault', 'secrets'],
  вход: ['auth', 'login', 'session', 'sessions'],
  загрузки: ['upload', 'uploads'],
};
export const SECURITY_PREFIXES = ['.github/', 'ops/'];

export function securityReasons(path) {
  const reasons = [];
  for (const prefix of SECURITY_PREFIXES) if (path.startsWith(prefix)) reasons.push(prefix);
  const segments = path
    .toLowerCase()
    .split('/')
    .map((s) => s.replace(/\.[^.]*$/, '').split(/[.\-_]/)[0]);
  for (const [zone, names] of Object.entries(SECURITY_SEGMENTS)) {
    if (segments.some((s) => names.includes(s))) reasons.push(zone);
  }
  return reasons;
}

/**
 * Правила робота, сторож и выкатка. До карточки 2.7 (#158) такой PR робот не сливал никогда; теперь сливает,
 * как любой защищённый, при четырёх зелёных проверках (ci, review, security-review, independent-review —
 * решение техлида в #158, комментарий 7896667300). Но вместе с ними PR не может трогать код приложения —
 * apps/ и packages/ (карточка 2.7, п. 3; уточнение техлида в #158, комментарий 7896676239): правка правил
 * робота не прячется в PR с кодом. docker-compose, Dockerfile, документы и тесты вместе с ними — можно.
 */
export const APP_CODE_PREFIXES = ['apps/', 'packages/'];

/**
 * Пока не сливает никогда (замечание безопасности В2 по #158): deploy.sh на сервере запускает smoke.sh не из
 * установленной копии, а из каталога версии, от пользователя в группе docker (равно root). Снять — после того,
 * как deploy.sh будет брать smoke.sh из установленной копии или запускать без группы docker и это поставлено
 * на сервер через setup.sh. До тех пор такой PR сливает человек, сторож ждёт manual-approved.
 */
export const NEVER_MERGE_FILES = ['ops/server/smoke.sh'];
export const ROBOT_RULES_PATTERNS = ['.github/', 'ops/watcher/', 'ops/server/'];
const ROBOT_RULES = ROBOT_RULES_PATTERNS.map(patternToRegExp);

/** Сверить сопоставитель с парами из .github/robot-protected.cases.json; вернуть расхождения. */
export function checkCases(compiled, casesJson) {
  if (casesJson?.version !== 1 || !Array.isArray(casesJson.cases)) return ['robot-protected.cases.json: ожидается {"version": 1, "cases": [...]}'];
  return casesJson.cases
    .filter((c) => matchProtected(c.path, compiled).length > 0 !== c.protected)
    .map((c) => `${c.path}: ожидалось ${c.protected ? 'защищён' : 'не защищён'}`);
}

export const isAcceptance = (path) => path.startsWith(ACCEPTANCE_DIR);

/** Код — всё, кроме приёмочных тестов, списка «ждём падения», docs/ и файлов .md. */
export function isCode(path) {
  if (isAcceptance(path) || path === EXPECTED_FAIL_FILE) return false;
  if (path.startsWith('docs/')) return false;
  if (path.toLowerCase().endsWith('.md')) return false;
  return true;
}

/** Номер карточки PR — из начала заголовка: «0.3: …» или «0.3 [роль] …». */
export function cardFromTitle(title) {
  const m = /^\s*(\d+\.\d+)(?=[\s:]|$)/.exec(title ?? '');
  return m ? m[1] : null;
}

/**
 * Правило пометок tests/expected-fail.json (решение тимлида 12.12):
 *  - PR без кода (PR тестировщика) может ДОБАВЛЯТЬ записи — allowAdd = true;
 *  - любой PR может снять только пометки своей карточки (номер — из заголовка PR);
 *  - снятие или замена чужих пометок, добавление пометок вместе с кодом — отказ.
 * base/head — разобранный JSON до и после (null, если файла нет). Возвращает список нарушений.
 */
export function expectedFailViolations(base, head, card, { allowAdd = false } = {}) {
  const problems = [];
  const b = base ?? {};
  const h = head ?? {};
  for (const obj of [b, h]) {
    if (typeof obj !== 'object' || Array.isArray(obj)) return ['tests/expected-fail.json: не объект {карточка: [названия]}'];
    for (const [k, v] of Object.entries(obj)) {
      if (!Array.isArray(v) || v.some((t) => typeof t !== 'string')) return [`tests/expected-fail.json: у карточки ${k} не список строк`];
    }
  }
  const keys = new Set([...Object.keys(b), ...Object.keys(h)]);
  for (const key of keys) {
    const before = b[key] ?? [];
    const after = h[key] ?? [];
    const added = after.filter((t) => !before.includes(t));
    const removed = before.filter((t) => !after.includes(t));
    if (added.length === 0 && removed.length === 0) continue;
    if (added.length > 0 && !allowAdd) problems.push(`вместе с кодом добавлены пометки карточки ${key}: ${added.join(' | ')}`);
    if (removed.length > 0 && key !== card) {
      problems.push(
        card === null
          ? `сняты пометки карточки ${key}, а номер карточки PR в заголовке не найден`
          : `сняты чужие пометки: карточка ${key}, а PR — карточки ${card}`,
      );
    }
  }
  return problems;
}

/** Поменялись ли команды (поле scripts) в package.json. */
export function scriptsChanged(basePkg, headPkg) {
  const a = JSON.stringify(sortKeys(basePkg?.scripts ?? {}));
  const b = JSON.stringify(sortKeys(headPkg?.scripts ?? {}));
  return a !== b;
}

function sortKeys(obj) {
  return Object.fromEntries(Object.entries(obj).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

/**
 * Итог по PR. facts:
 *  files            — [{filename, previous_filename?}]
 *  protectedList    — результат loadProtected
 *  packageJsons     — [{path, base, head}] для изменённых package.json (разобранный JSON или null)
 *  expectedFail     — {base, head} или null, если файл не менялся
 *  title            — заголовок PR
 */
export function classify(facts) {
  const paths = new Set();
  for (const f of facts.files) {
    paths.add(f.filename);
    if (f.previous_filename) paths.add(f.previous_filename);
  }
  const all = [...paths].sort();
  const card = cardFromTitle(facts.title);

  const protectedHits = [];
  for (const p of all) {
    const hits = matchProtected(p, facts.protectedList);
    if (hits.length > 0) protectedHits.push(`${p} (${hits.join(', ')})`);
  }
  for (const pkg of facts.packageJsons ?? []) {
    if (scriptsChanged(pkg.base, pkg.head)) protectedHits.push(`${pkg.path} (команды в scripts)`);
  }

  const securityHits = [];
  for (const p of all) {
    const r = securityReasons(p);
    if (r.length > 0) securityHits.push(`${p} (${r.join(', ')})`);
  }

  const refusals = [];
  const touchesCode = all.some(isCode);
  const touchesAcceptance = all.some(isAcceptance);
  if (touchesCode && touchesAcceptance) {
    refusals.push('PR меняет и код, и tests/acceptance/: так нельзя, тест меняется отдельным PR');
  }
  if (facts.expectedFail) {
    for (const v of expectedFailViolations(facts.expectedFail.base, facts.expectedFail.head, card, { allowAdd: !touchesCode })) {
      refusals.push(`tests/expected-fail.json: ${v}`);
    }
  }

  const robotRulesHits = all.filter((p) => ROBOT_RULES.some((re) => re.test(p)));
  if (robotRulesHits.length > 0) {
    const appCode = all.filter((p) => APP_CODE_PREFIXES.some((d) => p.startsWith(d)));
    if (appCode.length > 0) {
      refusals.push(`PR меняет ${ROBOT_RULES_PATTERNS.join(', ')} и вместе с ними код приложения (${appCode.join(', ')}): правила робота, сторож и выкатка — отдельным PR`);
    }
  }

  // Правила робота, сторож и выкатка — четыре проверки всегда, а не по списку из main: список сам правится через PR
  // (замечание В1 независимого проверяющего и ревьюера безопасности по #158).
  const needsIndependent = protectedHits.length > 0 || robotRulesHits.length > 0;
  const needsSecurity = needsIndependent || securityHits.length > 0;
  const requiredChecks = ['ci', 'review'];
  if (needsSecurity) requiredChecks.push('security-review');
  if (needsIndependent) requiredChecks.push('independent-review');

  const neverMergeHits = all.filter((p) => NEVER_MERGE_FILES.includes(p));

  return { card, files: all, protectedHits, securityHits, robotRulesHits, neverMergeHits, refusals, needsSecurity, needsIndependent, requiredChecks };
}
