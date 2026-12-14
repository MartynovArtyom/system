// Ограничение частоты попыток входа и ввода запасного кода (решение тимлида в 1.3).
// Учёт в памяти сервера, окно фиксированной длины: перезапуск сервера счётчики обнуляет.

export interface RateRule {
  /** Сколько попыток можно за окно. */
  readonly max: number;
  /** Длина окна, мс. */
  readonly windowMs: number;
}

/** Числа взяты разработчиком (в ТЗ их нет) и названы тимлиду в #31. */
export const RULES = {
  /** Вход: 20 попыток в минуту с одного адреса. */
  signIn: { max: 20, windowMs: 60_000 },
  /** Запасной код и новый пароль по нему: 5 попыток в минуту с одного адреса… */
  recoverPerIp: { max: 5, windowMs: 60_000 },
  /** …и 10 в час на всю Систему (код у Мастера один, перебор с многих адресов тоже упирается). */
  recoverGlobal: { max: 10, windowMs: 60 * 60_000 },
  /**
   * Ссылки приглашений (проверка и принятие): 120 в минуту с одного адреса. Код несёт 256 бит случайности,
   * перебор невозможен; предел только против нагрузки на базу (карточка 1.4).
   */
  inviteLink: { max: 120, windowMs: 60_000 },
  /** Приглашения: 30 в час от одного приглашающего (письма уходят с почты компании; карточка 1.4). */
  invite: { max: 30, windowMs: 60 * 60_000 },
} as const satisfies Record<string, RateRule>;

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly rule: RateRule,
    private readonly now: () => number = Date.now,
  ) {}

  /** Засчитать попытку. true — можно; false — предел исчерпан, попытка не засчитана. */
  take(key: string): boolean {
    const t = this.now();
    const entry = this.hits.get(key);
    if (entry === undefined || t >= entry.resetAt) {
      if (this.hits.size > 10_000) this.prune(t);
      this.hits.set(key, { count: 1, resetAt: t + this.rule.windowMs });
      return true;
    }
    if (entry.count >= this.rule.max) return false;
    entry.count++;
    return true;
  }

  /** Через сколько секунд снова можно (для заголовка Retry-After). */
  retryAfterSeconds(key: string): number {
    const entry = this.hits.get(key);
    return entry === undefined ? 0 : Math.max(1, Math.ceil((entry.resetAt - this.now()) / 1000));
  }

  private prune(t: number): void {
    for (const [key, entry] of this.hits) if (t >= entry.resetAt) this.hits.delete(key);
  }
}
