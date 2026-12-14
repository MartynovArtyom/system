// Запас обращений к восстановлению (/api/recover/*) основной установки прогона.
// Сервер пускает 5 обращений в минуту с одного адреса (apps/server/src/rate-limit.ts, RULES.recoverPerIp;
// окно фиксированное, от первого обращения). Все тесты прогона ходят с одного адреса, поэтому вместе
// за минуту могут упереться в предел: ответ 429 — и тест падает не по существу.
// Решение тимлида (#28): предел в коде не трогаем; тесты считают свои обращения и пережидают окно,
// когда запас кончается. Обращения идут под замком писателя «master-credentials» — это один поток,
// ожидание до минуты допустимо.
// Также предел 10 проверок кода в час на всю Систему (RULES.recoverGlobal): полный прогон делает 5,
// этот помощник его не ждёт (час не пережидается), а сообщает, если прогон к нему подошёл.

import { existsSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '../../../support/test';
import { stateDir, withLock } from './install';

/** RULES.recoverPerIp: 5 обращений за 60 с. */
const PER_WINDOW = 5;
/** Окно сервера 60 с; плюс запас на разницу часов теста и сервера и на время до прихода запроса. */
const WINDOW_MS = 65_000;
/** RULES.recoverGlobal: 10 проверок кода в час на всю Систему. */
const CHECKS_PER_HOUR = 10;

type Hits = { all: number[]; checks: number[] };
const HITS = () => join(stateDir(), 'recover-hits.json');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readHits(): Hits {
  if (!existsSync(HITS())) return { all: [], checks: [] };
  return JSON.parse(readFileSync(HITS(), 'utf8')) as Hits;
}

function writeHits(hits: Hits): void {
  const tmp = `${HITS()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(hits));
  renameSync(tmp, HITS());
}

/** Замок писателя, если он наш: во время ожидания не даём считать его брошенным (withLock снимает замки старше 3 минут). */
function keepWriterLockAlive(): void {
  const lock = join(stateDir(), 'master-credentials.lock');
  try {
    if (readFileSync(join(lock, 'owner'), 'utf8').trim() !== String(process.pid)) return;
    const now = new Date();
    utimesSync(lock, now, now);
  } catch {
    // замка нет или он не наш
  }
}

/**
 * Засчитывает одно обращение к /api/recover/* перед действием, которое его делает (кнопка Э03).
 * kind: 'check' — проверка кода (/api/recover/check), 'password' — новый пароль (/api/recover/password).
 * Если за последние 65 с уже 5 обращений — ждёт, пока самое старое выйдет из окна.
 */
export async function spendRecover(kind: 'check' | 'password'): Promise<void> {
  await withLock('recover-budget', async () => {
    let hits = readHits();
    for (;;) {
      const now = Date.now();
      hits = { all: hits.all.filter((t) => now - t < WINDOW_MS), checks: hits.checks.filter((t) => now - t < 3_600_000) };
      if (hits.all.length < PER_WINDOW) break;
      const wait = Math.min(...hits.all) + WINDOW_MS - now;
      // Внутри теста даём ему время на ожидание; вне теста test.info() бросает — тогда без продления.
      try {
        const info = test.info();
        info.setTimeout(info.timeout + wait + 1_000);
      } catch {
        // не в тесте
      }
      console.log(`восстановление: запас ${PER_WINDOW} обращений в минуту исчерпан, ждём ${Math.ceil(wait / 1000)} с`);
      const until = Date.now() + wait;
      while (Date.now() < until) {
        keepWriterLockAlive();
        await sleep(Math.min(5_000, Math.max(0, until - Date.now())));
      }
    }
    if (kind === 'check' && hits.checks.length >= CHECKS_PER_HOUR) {
      throw new Error(`прогон исчерпал ${CHECKS_PER_HOUR} проверок запасного кода в час на всю Систему: следующая получит 429`);
    }
    const now = Date.now();
    hits.all.push(now);
    if (kind === 'check') hits.checks.push(now);
    writeHits(hits);
  });
}
