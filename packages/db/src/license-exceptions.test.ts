// Поимённые исключения лицензий для рабочих зависимостей шва к базе (карточка 1.1): node-pg-migrate тянет
// glob и соседей с лицензией BlueOak-1.0.0. Решение тимлида (комментарий в #29, 7656932407): только эти пакеты, белый список
// не расширяется. Тест держит, что любой другой пакет с BlueOak по-прежнему валит проверку.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkPackages, type LicenseException } from '../../../scripts/check-licenses.mjs';

const exceptions = JSON.parse(
  readFileSync(new URL('../../../scripts/license-exceptions.json', import.meta.url), 'utf8'),
) as LicenseException[];

const BLUEOAK_PROD = ['glob', 'minimatch', 'minipass', 'path-scurry', 'lru-cache', '@isaacs/nonrecursive-glob-match'];

describe('исключения лицензий', () => {
  it('шесть пакетов node-pg-migrate с BlueOak проходят и в рабочих зависимостях', () => {
    const groups = { 'BlueOak-1.0.0': BLUEOAK_PROD.map((name) => ({ name, versions: ['1.0.0'] })) };
    const r = checkPackages(groups, new Set(BLUEOAK_PROD), exceptions);
    expect(r.errors).toEqual([]);
    expect(r.count).toBe(6);
  });

  it('другой пакет с BlueOak валит проверку — и в рабочих, и в dev', () => {
    const groups = { 'BlueOak-1.0.0': [{ name: 'jackspeak', versions: ['4.1.1'] }] };
    expect(checkPackages(groups, new Set(['jackspeak']), exceptions).errors).toEqual(['нет в белом списке: jackspeak@4.1.1 (BlueOak-1.0.0)']);
    expect(checkPackages(groups, new Set(), exceptions).errors).toHaveLength(1);
  });

  it('исключение с областью dev в рабочих зависимостях — ошибка', () => {
    const ex: LicenseException[] = [{ package: 'x', license: 'BlueOak-1.0.0', scope: 'dev', reason: 'r' }];
    const groups = { 'BlueOak-1.0.0': [{ name: 'x', versions: ['1.0.0'] }] };
    expect(checkPackages(groups, new Set(['x']), ex).errors[0]).toMatch(/только для зависимостей разработки/);
    expect(checkPackages(groups, new Set(), ex).errors).toEqual([]);
  });

  it('исключение без области или с той же лицензией у другого пакета не помогает', () => {
    const groups = { 'BlueOak-1.0.0': [{ name: 'x', versions: ['1.0.0'] }] };
    expect(checkPackages(groups, new Set(), [{ package: 'x', license: 'BlueOak-1.0.0', scope: '', reason: 'r' }]).errors[0]).toMatch(/без области/);
    expect(checkPackages({ 'WTFPL': [{ name: 'glob', versions: ['1.0.0'] }] }, new Set(), exceptions).errors).toHaveLength(1);
  });

  it('запрещённую лицензию исключение не снимает', () => {
    const ex: LicenseException[] = [{ package: 'x', license: 'AGPL-3.0', scope: 'prod', reason: 'r' }];
    expect(checkPackages({ 'AGPL-3.0': [{ name: 'x', versions: ['1.0.0'] }] }, new Set(['x']), ex).errors[0]).toMatch(/ЗАПРЕЩЕНО/);
  });

  it('у каждого исключения есть область dev или prod и причина', () => {
    for (const e of exceptions) {
      expect(['dev', 'prod']).toContain(e.scope);
      expect(e.reason.length).toBeGreaterThan(10);
    }
  });
});
