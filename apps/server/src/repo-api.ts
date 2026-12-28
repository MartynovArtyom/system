// Запросы к GitHub от имени Системы (карточка 7.1, #633; условия проверяющего безопасности Б5, Б6, Д2). Адрес задан в коде,
// переадресации не выполняются: ключ уходит только сюда. Текст ответа GitHub в ошибку и в журнал сервера не идёт.
import { isIPv4, isIPv6 } from 'node:net';

const GITHUB_API = 'https://api.github.com';
const TIMEOUT_MS = 15_000;
/** Больше этого ответ API не читается: файлы и архив идут другим путём. */
const MAX_ANSWER = 8 * 1024 * 1024;

export type RepoErrorReason = 'bad-key' | 'forbidden' | 'not-found' | 'moved' | 'conflict' | 'invalid' | 'limited' | 'unreachable';

export class RepoError extends Error {
  constructor(
    readonly reason: RepoErrorReason,
    /** Код ответа GitHub; 0 — ответа нет. */
    readonly status: number,
  ) {
    super(`репозиторий: ${reason} (${status})`);
  }
}

export interface RepoAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

export interface RepoApi {
  /** Путь — от адреса репозитория: '' — он сам, '/pulls' — его запросы на слияние. Части пути экранирует тот, кто зовёт (seg). */
  request(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<RepoAnswer>;
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
}

export interface RepoServer {
  readonly baseUrl: string;
  /** Адрес учебный (REPO_API_URL), а не GitHub: экран говорит это прямо. */
  readonly training: boolean;
  readonly fetch: typeof fetch;
}

/** Часть адреса от модели или человека: косая черта и точки пути из неё не выйдут. */
export const seg = (part: string): string => {
  if (part === '' || part === '.' || part === '..') throw new RepoError('invalid', 0);
  return encodeURIComponent(part);
};

const privateV4 = (host: string): boolean => {
  const [a = 0, b = 0] = host.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

/**
 * Адрес заглушки для тестов. Только числовой адрес частной сети: имя могло бы увести ключ наружу. Негодный — сервер не
 * стартует. Не задан — GitHub.
 */
export function repoServerFromEnv(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): RepoServer {
  const raw = env['REPO_API_URL']?.trim() ?? '';
  if (raw === '') return { baseUrl: GITHUB_API, training: false, fetch: fetcher };
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    // ниже — общий отказ
  }
  const host = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
  const inside = (isIPv4(host) && privateV4(host)) || (isIPv6(host) && (host === '::1' || /^f[cd][0-9a-f]{2}:/i.test(host)));
  // Числовой адрес — как написан: сокращения вроде 127.1 URL разворачивает сам, их не принимаем.
  const written = new RegExp(`^https?://\\[?${host.replace(/[.]/g, '\\.')}\\]?(?::\\d{1,5})?/?$`, 'i').test(raw);
  if (url === null || !inside || !written) throw new Error('REPO_API_URL: годится только числовой адрес частной сети, без пути, имени и пароля');
  return { baseUrl: url.origin, training: true, fetch: fetcher };
}

async function readAnswer(res: Response): Promise<unknown> {
  if (!res.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER) throw new RepoError('invalid', res.status);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Предел обращений GitHub отвечает тем же 403, что и отказ в праве. */
const limited = (res: Response): boolean => res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));

function reasonOf(res: Response): RepoErrorReason {
  if (limited(res)) return 'limited';
  if (res.status === 401) return 'bad-key';
  if (res.status === 403) return 'forbidden';
  if (res.status === 404 || res.status === 410) return 'not-found';
  if (res.status >= 300 && res.status < 400) return 'moved';
  if (res.status === 409) return 'conflict';
  return res.status >= 500 ? 'unreachable' : 'invalid';
}

export function createRepoApi(server: RepoServer, repo: { readonly owner: string; readonly name: string; readonly token: string }): RepoApi {
  const root = `${server.baseUrl}/repos/${seg(repo.owner)}/${seg(repo.name)}`;

  const request: RepoApi['request'] = async (method, path, body) => {
    let res: Response;
    let answer: unknown;
    try {
      res = await server.fetch(root + path, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'system',
          Authorization: `Bearer ${repo.token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      answer = await readAnswer(res);
    } catch (err) {
      if (err instanceof RepoError) throw err;
      // Подробности сети — без адреса и заголовков.
      throw new RepoError('unreachable', 0);
    }
    if (!res.ok) throw new RepoError(reasonOf(res), res.status);
    return { status: res.status, headers: res.headers, body: answer };
  };

  return {
    request,
    get: async (path) => (await request('GET', path)).body,
    post: async (path, body) => (await request('POST', path, body)).body,
  };
}
