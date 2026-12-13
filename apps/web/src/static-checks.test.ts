// Проверки кода интерфейса поиском (карточка 1.6):
// Т04.20 — без 3D-сцен, canvas/WebGL и анимаций, кроме переходов состояния до 200 мс;
// Т04.21 — ни одной строки интерфейса мимо словаря (текст в JSX и подписи атрибутов только через tr()).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.(tsx?|css)$/.test(f) && !/\.test\.ts$/.test(f))
  .map((f) => ({ name: f, text: readFileSync(join(SRC, f), 'utf8') }));

describe('без 3D и декоративных анимаций (Т04.20)', () => {
  it('нет canvas, WebGL, 3D-библиотек, @keyframes, animation и requestAnimationFrame', () => {
    const banned = /\x3ccanvas|getContext\(|webgl|from ['"]three|@keyframes|\banimation(-name)?\s*:|requestAnimationFrame|\.animate\(/i;
    expect(files.filter((f) => banned.test(f.text)).map((f) => f.name)).toEqual([]);
  });

  it('переходы состояния не дольше 200 мс', () => {
    const slow: string[] = [];
    for (const f of files) {
      for (const m of f.text.matchAll(/transition[\w-]*\s*:\s*([^;}]+)/gi)) {
        for (const d of (m[1] ?? '').matchAll(/(\d*\.?\d+)(ms|s)\b/g)) {
          const ms = Number(d[1]) * (d[2] === 's' ? 1000 : 1);
          if (ms > 200) slow.push(`${f.name}: ${m[0]}`);
        }
      }
    }
    expect(slow).toEqual([]);
  });
});

describe('строки интерфейса только из словаря (Т04.21)', () => {
  const tsx = files.filter((f) => f.name.endsWith('.tsx'));
  const LETTER = /[A-Za-zА-Яа-яЁёІіЇїЄєҐґ]/;

  it('в JSX нет текста буквами мимо tr()', () => {
    const found: string[] = [];
    for (const f of tsx) {
      // Текст между тегами: >…< без фигурных скобок. Код TypeScript (дженерики, стрелки) отсекается по знакам ;()=.
      for (const m of f.text.matchAll(/>([^<>{}]+)</g)) {
        const text = (m[1] ?? '').trim();
        if (text && LETTER.test(text) && !/[;()=]|&&|\|\||^Promise$/.test(text)) found.push(`${f.name}: «${text}»`);
      }
    }
    expect(found).toEqual([]);
  });

  it('подписи атрибутов (aria-label, alt, title, placeholder) не написаны буквами в коде', () => {
    const found = tsx.flatMap((f) =>
      [...f.text.matchAll(/\b(aria-label|alt|title|placeholder)="([^"]*)"/g)].filter((m) => LETTER.test(m[2] ?? '')).map((m) => `${f.name}: ${m[0]}`),
    );
    expect(found).toEqual([]);
  });
});
