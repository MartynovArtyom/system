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
  /**
   * Вход по паролю: 20 попыток в минуту на пару «адрес + почта» — защита от подбора пароля к одной учётке.
   * Считается по паре, а не по адресу: вся компания за одним адресом не должна упираться в 20 входов в минуту.
   */
  signIn: { max: 20, windowMs: 60_000 },
  /** Общий потолок попыток входа любого вида (пароль, поставщик, код из приложения) с одного адреса: 120 в минуту. */
  signInPerIp: { max: 120, windowMs: 60_000 },
  /** Код из приложения и вход через поставщика: 20 попыток в минуту с одного адреса (карточка 1.8, как было). */
  signInCode: { max: 20, windowMs: 60_000 },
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
  /** Ввод кода личного: 5 попыток в минуту на всю установку (карточка 2.4, #133 п. 8). Для тестов не ослабляется. */
  personalKeyOpen: { max: 5, windowMs: 60_000 },
  /** Обращения к поставщикам моделей (проверка ключа, список моделей): 20 в минуту на человека (карточка 3.2, #184). */
  modelProvider: { max: 20, windowMs: 60_000 },
  /**
   * Выдача своего подключения по почте: 30 в час на владельца (карточка 3.10, правка тимлида #220 7926540690). Ответ
   * говорит, есть ли человек с такой почтой в установке, — предел против перебора почт.
   */
  llmShare: { max: 30, windowMs: 60 * 60_000 },
  /** Новые агенты: 10 в час на человека — инструментом create_agent в чате и адресом POST /api/agents (карточка 3.14). */
  agentCreate: { max: 10, windowMs: 60 * 60_000 },
  /** Уведомления и отметка «прочитано»: 600 в минуту на человека (карточка 4.1, предел исполнителя). */
  notifications: { max: 600, windowMs: 60_000 },
} as const satisfies Record<string, RateRule>;

/** Предел числа ключей в учёте одного ограничителя. */
export const MAX_KEYS = 10_000;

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
      if (this.hits.size >= MAX_KEYS) this.prune(t);
      this.hits.delete(key);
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

  /** Сколько ключей сейчас в учёте (для тестов). */
  get size(): number {
    return this.hits.size;
  }

  /**
   * Убрать истёкшие; если ключей всё ещё не меньше MAX_KEYS (ключ входа несёт почту от клиента), убрать самые старые,
   * чтобы перебор разных почт не раздувал память сервера.
   */
  private prune(t: number): void {
    for (const [key, entry] of this.hits) if (t >= entry.resetAt) this.hits.delete(key);
    for (const key of this.hits.keys()) {
      if (this.hits.size < MAX_KEYS) break;
      this.hits.delete(key);
    }
  }
}
