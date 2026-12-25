// Адреса типов и подтипов (карточка 5.10; Т16.36, Т16.48; решение #272 7949241062). Список читает любой вошедший, подтип
// добавляет и переименовывает Мастер. Удаления нет: подтип хранят вещи.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FILE_TYPES, THING_KINDS, type Subtype, type SubtypeResult, type ThingTypes } from '@system/db';
import type { WhoAmI } from './auth.js';
import { HttpError, readJson, seamThrown, sendJson } from './http.js';

export const TYPES_API = '/api/types';
export const SUBTYPES_API = '/api/system/types/document/subtypes';
const ONE_RE = new RegExp(`^${SUBTYPES_API}/([0-9A-Za-z-]{1,64})$`);

export const isTypesPath = (path: string): boolean => path === TYPES_API || path === SUBTYPES_API || path.startsWith(`${SUBTYPES_API}/`);

export interface TypeRoutesOptions {
  readonly whoAmI: WhoAmI;
  readonly types?: ThingTypes | undefined;
}

export type TypeRoutes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

const subtypeJson = (s: Subtype) => ({ code: s.code, names: s.names, builtin: s.builtin });

const STATUS = { forbidden: 403, 'not-found': 404, 'name-taken': 409, 'too-many': 409, 'bad-name': 400 } as const;

function value(r: SubtypeResult): Subtype {
  if (r.ok) return r.value;
  throw new HttpError(STATUS[r.error], { error: r.error, ...(r.error === 'bad-name' ? { field: r.field } : {}) });
}

function allow(method: string, allowed: string): void {
  if (method !== allowed) throw new HttpError(405, { error: 'method' }, { Allow: allowed });
}

export function createTypeRoutes(options: TypeRoutesOptions): TypeRoutes {
  return async (req, res, path, method) => {
    const user = await options.whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    const actor = { id: user.id, email: user.email ?? user.id };
    const types = (): ThingTypes => {
      if (!options.types) throw new HttpError(503, { error: 'unavailable' });
      return options.types;
    };
    const names = async (): Promise<Record<string, unknown>> => {
      const v = (await readJson(req))['names'];
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, { error: 'bad-request', field: 'names' });
      return v as Record<string, unknown>;
    };
    try {
      if (path === TYPES_API) {
        allow(method, 'GET');
        const subtypes = (await types().subtypes()).map(subtypeJson);
        const codes = [...new Set<string>([...FILE_TYPES, ...THING_KINDS])];
        sendJson(res, 200, { items: codes.map((code) => ({ code, subtypes: code === 'document' ? subtypes : [] })) });
        return;
      }
      if (path === SUBTYPES_API) {
        allow(method, 'POST');
        sendJson(res, 201, subtypeJson(value(await types().add(actor, await names()))));
        return;
      }
      const one = ONE_RE.exec(path);
      if (!one) throw new HttpError(404, { error: 'not-found' });
      allow(method, 'PATCH');
      sendJson(res, 200, subtypeJson(value(await types().rename(actor, one[1] ?? '', await names()))));
    } catch (err) {
      seamThrown(err);
    }
  };
}
