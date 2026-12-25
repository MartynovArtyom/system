// Признак выполнения скилла (карточка 6.87; Т07.18, Т07.21): как он хранится. Годен ли признак и выполнен ли он в ответе,
// решает сервер (apps/server/src/signs.ts): список инструментов знает только он.

export type Sign =
  | { readonly kind: 'table' | 'list' }
  /** Раздел с этим заголовком, любого уровня. */
  | { readonly kind: 'heading'; readonly value: string }
  /** Все эти слова, каждое точно в этой форме. */
  | { readonly kind: 'words'; readonly value: readonly string[] }
  /** Длина в словах: не больше, не меньше. */
  | { readonly kind: 'max-words' | 'min-words'; readonly value: number }
  /** Инструмент вызван в этом ответе и выполнен. */
  | { readonly kind: 'tool'; readonly value: string };

export type SkillSign = Sign & {
  /** Проверять в каждом ответе, а не только в том, где скилл применён (Т07.18). */
  readonly everyAnswer: boolean;
};

/** Одинаковы ли списки: jsonb возвращает поля в своём порядке, поэтому сравниваются значения, а не строки. */
export function sameSigns(a: readonly SkillSign[], b: readonly SkillSign[]): boolean {
  const key = (s: SkillSign): string => JSON.stringify([s.kind, 'value' in s ? s.value : null, s.everyAnswer]);
  return a.length === b.length && a.every((s, i) => key(s) === key(b[i] as SkillSign));
}
