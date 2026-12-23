// Отдельный процесс, который достаёт текст из файла человека (карточка 5.6, договор #268 7947819782, п. 4). Разбор
// чужого файла — самое опасное место, поэтому процесс запускает text-extractor.ts: пустое окружение, запрет записи,
// сети и запуска программ, свои пределы памяти и времени. Байты — из stdin, ответ — в stdout, на диск ничего.
// Из кода Системы здесь ничего не берётся: файл один, чтобы процессу хватало чтения самого себя и pdfjs.
import { inflateRawSync } from 'node:zlib';

/** Разбор не выходит за это: распаковано из одного файла, байты. */
const MAX_UNPACKED = 100 * 1024 * 1024;
/** Код выхода «текста не достать»: битый файл, пароль, превышен предел распаковки. */
const NO_TEXT = 3;

/** Копилка текста: дальше предела не растёт. */
class Text {
  private readonly parts: string[] = [];
  private length = 0;
  truncated = false;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  /** false — места больше нет, разбор можно прекращать. */
  add(s: string): boolean {
    if (this.truncated) return false;
    if (this.length + s.length > this.max) {
      this.parts.push(s.slice(0, this.max - this.length));
      this.truncated = true;
      return false;
    }
    this.parts.push(s);
    this.length += s.length;
    return true;
  }
  toString(): string {
    return this.parts.join('');
  }
}

const ENTITIES: Readonly<Record<string, string>> = {
  shy: '', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…', copy: '©',
};

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (all, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return ENTITIES[name] ?? all;
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? '', 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
  });
}

interface Markup {
  /** name — без приставки пространства имён, строчными; tag — всё между скобками. false — дальше не читать. */
  open?(name: string, tag: string, empty: boolean): unknown;
  close?(name: string): unknown;
  text?(s: string): unknown;
}

/** Один проход по XML или HTML слева направо, без возвратов: время растёт вместе с размером. */
function scan(src: string, on: Markup, html = false): void {
  let at = 0;
  const lower = html ? src.toLowerCase() : '';
  const say = (s: string): boolean => s === '' || on.text?.(decodeEntities(s)) !== false;
  while (at < src.length) {
    const lt = src.indexOf('<', at);
    if (lt < 0) {
      say(src.slice(at));
      return;
    }
    if (!say(src.slice(at, lt))) return;
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (on.text?.(src.slice(lt + 9, end < 0 ? undefined : end)) === false || end < 0) return;
      at = end + 3;
      continue;
    }
    const next = src[lt + 1] ?? '';
    if (!/[A-Za-z_/!?]/.test(next)) {
      if (!say('<')) return;
      at = lt + 1;
      continue;
    }
    // Конец метки — «>» вне кавычек.
    let end = lt + 1;
    let quote = '';
    for (; end < src.length; end += 1) {
      const c = src[end];
      if (quote !== '') {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    const tag = src.slice(lt + 1, end);
    at = end + 1;
    if (next === '!' || next === '?') continue;
    const name = (/^\/?([^\s/>]+)/.exec(tag)?.[1] ?? '').replace(/^.*:/, '').toLowerCase();
    if (next === '/') {
      if (on.close?.(name) === false) return;
      continue;
    }
    if (on.open?.(name, tag, tag.endsWith('/')) === false) return;
    if (html && (name === 'script' || name === 'style')) {
      const stop = lower.indexOf(`</${name}`, at);
      if (stop < 0) return;
      at = stop;
    }
  }
}

const attribute = (tag: string, name: string): string | null => {
  const m = new RegExp(`(?:^|[\\s:])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? '') : null;
};

const INLINE = new Set(['a', 'b', 'i', 'u', 'em', 'strong', 'span', 'small', 'sub', 'sup', 'code', 'mark', 'font', 'tspan', 'abbr', 's', 'wbr']);

/** Видимый текст HTML и SVG: без меток, скриптов и стилей. */
function markupText(src: string, out: Text): void {
  const gap = (name: string): boolean => INLINE.has(name) || out.add('\n');
  scan(src, { open: gap, close: gap, text: (s) => out.add(s) }, true);
}

// ---- ZIP: офисные файлы ----

/** Читатель ZIP по оглавлению в конце файла. Пароль и ZIP64 не поддержаны: такого текста не достаём. */
class Zip {
  private readonly entries = new Map<string, { method: number; packed: number; at: number }>();
  private left = MAX_UNPACKED;

  private readonly b: Buffer;

  constructor(b: Buffer) {
    this.b = b;
    let end = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65_535); i -= 1) {
      if (b.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error('zip: нет оглавления');
    let at = b.readUInt32LE(end + 16);
    const count = b.readUInt16LE(end + 10);
    for (let i = 0; i < count; i += 1) {
      if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('zip: оглавление повреждено');
      const [flags, method] = [b.readUInt16LE(at + 8), b.readUInt16LE(at + 10)];
      const [packed, nameLen] = [b.readUInt32LE(at + 20), b.readUInt16LE(at + 28)];
      const name = b.toString('utf8', at + 46, at + 46 + nameLen);
      if ((flags & 1) === 0) this.entries.set(name, { method, packed, at: b.readUInt32LE(at + 42) });
      at += 46 + nameLen + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
    }
  }

  names(re: RegExp): string[] {
    const n = (s: string): number => Number(/(\d+)\.xml$/.exec(s)?.[1] ?? 0);
    return [...this.entries.keys()].filter((x) => re.test(x)).sort((x, y) => n(x) - n(y));
  }

  text(name: string): string {
    const e = this.entries.get(name);
    if (!e) return '';
    if (this.b.readUInt32LE(e.at) !== 0x04034b50) throw new Error('zip: запись повреждена');
    const from = e.at + 30 + this.b.readUInt16LE(e.at + 26) + this.b.readUInt16LE(e.at + 28);
    const packed = this.b.subarray(from, from + e.packed);
    if (packed.length !== e.packed) throw new Error('zip: запись обрезана');
    let plain: Buffer;
    if (e.method === 0) plain = packed;
    else if (e.method === 8) plain = inflateRawSync(packed, { maxOutputLength: Math.max(1, this.left) });
    else throw new Error('zip: незнакомое сжатие');
    this.left -= plain.length;
    if (this.left < 0) throw new Error('zip: слишком большой');
    const utf16 = plain[0] === 0xff && plain[1] === 0xfe;
    return new TextDecoder(utf16 ? 'utf-16le' : 'utf-8').decode(plain);
  }
}

/** Абзацы DOCX и PPTX: текст — только в <t>; запасная копия надписи (Fallback) повторяет основную. */
function paragraphs(xml: string, out: Text): boolean {
  let inText = false;
  let fallback = 0;
  let room = true;
  scan(xml, {
    open(name, _tag, empty) {
      if (name === 'fallback' && !empty) fallback += 1;
      if (fallback > 0) return true;
      if (name === 't' && !empty) inText = true;
      else if (name === 'tab' || name === 'br' || name === 'cr') room = out.add(name === 'tab' ? ' ' : '\n');
      return room;
    },
    close(name) {
      if (name === 'fallback' && fallback > 0) fallback -= 1;
      if (name === 't') inText = false;
      else if (fallback === 0 && (name === 'p' || name === 'tc')) room = out.add('\n');
      return room;
    },
    text(s) {
      if (inText && fallback === 0) room = out.add(s);
      return room;
    },
  });
  return room;
}

/** Общие строки XLSX: по одной на <si>; подсказки чтения (<rPh>) не берутся. */
function sharedStrings(xml: string): string[] {
  const list: string[] = [];
  let cur = '';
  let inText = false;
  let hint = false;
  scan(xml, {
    open(name, _tag, empty) {
      if (name === 'si') {
        cur = '';
        if (empty) list.push('');
      } else if (name === 'rph') hint = !empty;
      else if (name === 't') inText = !empty && !hint;
    },
    close(name) {
      if (name === 'si') list.push(cur);
      else if (name === 'rph') hint = false;
      else if (name === 't') inText = false;
    },
    text(s) {
      if (inText) cur += s;
    },
  });
  return list;
}

function sheet(xml: string, strings: readonly string[], out: Text): boolean {
  let type = '';
  let reading: 'v' | 't' | null = null;
  let value = '';
  let room = true;
  scan(xml, {
    open(name, tag, empty) {
      if (name === 'c') type = attribute(tag, 't') ?? '';
      else if ((name === 'v' || name === 't') && !empty) {
        reading = name;
        value = '';
      }
    },
    close(name) {
      if (name === reading) {
        reading = null;
        const s = type === 's' ? (strings[Number(value)] ?? '') : value;
        if (s !== '') room = out.add(`${s} `);
      } else if (name === 'row') room = out.add('\n');
      return room;
    },
    text(s) {
      if (reading !== null) value += s;
    },
  });
  return room;
}

function officeText(b: Buffer, out: Text): boolean {
  const zip = new Zip(b);
  const each = (re: RegExp, read: (xml: string) => boolean): boolean => {
    const names = zip.names(re);
    for (const n of names) if (!read(zip.text(n))) break;
    return names.length > 0;
  };
  if (each(/^word\/document\d*\.xml$/, (x) => paragraphs(x, out))) {
    each(/^word\/(?:footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/, (x) => paragraphs(x, out));
    return true;
  }
  if (each(/^ppt\/slides\/slide\d+\.xml$/, (x) => paragraphs(x, out))) {
    each(/^ppt\/notesSlides\/notesSlide\d+\.xml$/, (x) => paragraphs(x, out));
    return true;
  }
  if (zip.names(/^xl\/workbook\.xml$/).length > 0) {
    scan(zip.text('xl/workbook.xml'), {
      open: (name, tag) => (name === 'sheet' ? out.add(`${attribute(tag, 'name') ?? ''}\n`) : true),
    });
    const strings = sharedStrings(zip.text('xl/sharedStrings.xml'));
    each(/^xl\/worksheets\/sheet\d+\.xml$/, (x) => sheet(x, strings, out));
    return true;
  }
  if (/^application\/vnd\.oasis\.opendocument\.(?:text|spreadsheet|presentation)/.test(zip.text('mimetype'))) {
    const xml = zip.text('content.xml');
    const body = xml.search(/<office:body[\s>]/);
    if (body < 0) return false;
    scan(xml.slice(body), {
      open: (name) => (name === 's' || name === 'tab' ? out.add(' ') : name === 'line-break' ? out.add('\n') : true),
      close: (name) => (name === 'p' || name === 'h' ? out.add('\n') : true),
      text: (s) => out.add(s),
    });
    return true;
  }
  return false;
}

// ---- PDF ----

async function pdfText(b: Buffer, pdfModule: string, out: Text): Promise<void> {
  const pdf = (await import(pdfModule)) as typeof import('pdfjs-dist');
  const doc = await pdf.getDocument({
    data: new Uint8Array(b),
    // Таблицы знаков для азиатских шрифтов — файлы самого пакета.
    cMapUrl: decodeURIComponent(new URL('../../cmaps/', pdfModule).pathname),
    cMapPacked: true,
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    stopAtErrors: false,
  }).promise;
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    for (const i of content.items) {
      if ('str' in i && !out.add(i.hasEOL ? `${i.str}\n` : i.str)) return;
    }
    if (!out.add('\n')) return;
    page.cleanup();
  }
}

async function main(mime: string, max: number, pdfModule: string): Promise<void> {
  // Первый байт — «процесс поднялся»: без него сбой запуска не принять за файл без текста.
  process.stdout.write('R');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const bytes = Buffer.concat(chunks);
  chunks.length = 0;
  const out = new Text(max);
  let text: string;
  if (mime === 'text/plain') {
    out.add(new TextDecoder('utf-8').decode(bytes));
    text = out.toString();
  } else {
    if (mime === 'text/html' || mime === 'image/svg+xml') markupText(new TextDecoder('utf-8').decode(bytes), out);
    else if (mime === 'application/zip') {
      if (!officeText(bytes, out)) process.exit(NO_TEXT);
    } else if (mime === 'application/pdf') await pdfText(bytes, pdfModule, out);
    else process.exit(NO_TEXT);
    // Отступы разметки поиску не нужны.
    text = out
      .toString()
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ ?\n[ \n]*/g, '\n')
      .trim();
  }
  process.stdout.write(JSON.stringify({ text, truncated: out.truncated }), () => process.exit(0));
}

const [, , mime = '', max = '0', pdfModule = ''] = process.argv;
main(mime, Number(max), pdfModule).catch(() => process.exit(NO_TEXT));
