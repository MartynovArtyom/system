// Байты личного файла на диске (карточка 5.2; ADR Р6; договор #250 7944301976, п. 4).
// Конверт: случайный ключ на файл (его закрывает ключ личного автора, шов files.ts), байты — кусками по 1 МБ
// AES-256-GCM. В nonce входят номер куска и признак последнего, в AAD — id файла: переставить, подменить куском
// другого файла или обрезать нельзя незаметно. Ключ одноразовый (один файл — один ключ), поэтому nonce не повторяется.
import { createCipheriv, createDecipheriv } from 'node:crypto';

export const CHUNK = 1024 * 1024;
const TAG = 16;

/** Размер на диске по размеру файла. */
export function sealedSize(plainBytes: number): number {
  return plainBytes + TAG * Math.max(1, Math.ceil(plainBytes / CHUNK));
}

function nonce(index: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  n.writeUInt32BE(index, 4);
  n.writeUInt32BE(last ? 1 : 0, 8);
  return n;
}

/** Нарезать поток на куски ровно по size (последний — остаток, не пустой, если поток не пуст). */
async function* slices(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<{ chunk: Buffer; last: boolean }> {
  let parts: Buffer[] = [];
  let have = 0;
  for await (const piece of source) {
    let rest = Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
    while (rest.length > 0) {
      // Полный кусок отдаётся, только когда известно, что за ним что-то есть: иначе он последний.
      if (have === size) {
        yield { chunk: Buffer.concat(parts, have), last: false };
        parts = [];
        have = 0;
      }
      const take = rest.subarray(0, size - have);
      parts.push(take);
      have += take.length;
      rest = rest.subarray(take.length);
    }
  }
  yield { chunk: Buffer.concat(parts, have), last: true };
}

export async function* sealBytes(source: AsyncIterable<Uint8Array>, key: Buffer, fileId: string): AsyncGenerator<Buffer> {
  let index = 0;
  for await (const { chunk, last } of slices(source, CHUNK)) {
    const c = createCipheriv('aes-256-gcm', key, nonce(index, last));
    c.setAAD(Buffer.from(fileId, 'utf8'));
    yield Buffer.concat([c.update(chunk), c.final(), c.getAuthTag()]);
    index += 1;
  }
}

/** Расшифровать; кусок отдаётся только проверенным. Подмена, перестановка, обрез — ошибка на первом неверном куске. */
export async function* openBytes(source: AsyncIterable<Uint8Array>, key: Buffer, fileId: string): AsyncGenerator<Buffer> {
  let index = 0;
  for await (const { chunk, last } of slices(source, CHUNK + TAG)) {
    if (chunk.length < TAG) throw new Error('файл: шифротекст обрезан');
    const d = createDecipheriv('aes-256-gcm', key, nonce(index, last), { authTagLength: TAG });
    d.setAAD(Buffer.from(fileId, 'utf8'));
    d.setAuthTag(chunk.subarray(chunk.length - TAG));
    const plain = Buffer.concat([d.update(chunk.subarray(0, chunk.length - TAG)), d.final()]);
    if (plain.length > 0) yield plain;
    index += 1;
  }
}
