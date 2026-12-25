// Отдельный процесс, который достаёт текст из файла человека (карточка 5.6, договор #268 7947819782, п. 4). Разбор
// чужого файла — самое опасное место, поэтому процесс запускает text-extractor.ts: пустое окружение, запрет записи,
// сети и запуска программ, свои пределы памяти и времени. Байты — из stdin, ответ — в stdout, на диск ничего.
// Из кода Системы здесь ничего не берётся: файл один, чтобы процессу хватало чтения самого себя и pdfjs.
import { inflateRawSync } from 'node:zlib';

/** Разбор не выходит за это: распаковано из одного файла, байты. */
const MAX_UNPACKED = 100 * 1024 * 1024;
/** Код выхода «текста не достать»: битый файл, пароль, превышен предел распаковки. */
const NO_TEXT = 3;
/** Архив или другой файл, в котором документа нет. */
const NOT_DOCUMENT = 4;
/** Старый .doc, .xls или .ppt. */
const OLD_FORMAT = 5;

/** Так текст ложится в базу (saveText): иначе места листов в оглавлении разошлись бы с сохранённым текстом. */
const settled = (s: string): string => s.replaceAll('\0', ' ').replaceAll('\u00ad', '').toWellFormed().normalize('NFC');

/** Копилка текста: дальше предела не растёт. */
class Text {
  private readonly parts: string[] = [];
  private length = 0;
  private tail = '';
  truncated = false;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  /** false — места больше нет, разбор можно прекращать. */
  add(raw: string): boolean {
    if (this.truncated) return false;
    const s = settled(raw);
    this.tail = s === '' ? this.tail : (s.at(-1) as string);
    if (this.length + s.length > this.max) {
      this.parts.push(s.slice(0, this.max - this.length));
      this.length = this.max;
      this.truncated = true;
      return false;
    }
    this.parts.push(s);
    this.length += s.length;
    return true;
  }
  /** Строка целиком или никак: половина строки таблицы сдвинула бы столбцы. */
  line(raw: string): boolean {
    const s = settled(raw);
    if (!this.truncated && s.length > this.room) this.truncated = true;
    return this.add(s);
  }
  /** Пустая строка перед следующей частью; в начале текста — ничего. */
  get gap(): string {
    return this.length === 0 ? '' : this.tail === '\n' ? '\n' : '\n\n';
  }
  /** Дальше не читать: предел вышел раньше, чем кончился файл. */
  stop(): void {
    this.truncated = true;
  }
  get size(): number {
    return this.length;
  }
  get room(): number {
    return this.max - this.length;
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

/** Выражения по имени признака: на листе их миллионы, собирать каждый раз заново долго. */
const ATTRIBUTES = new Map<string, RegExp>();

const attribute = (tag: string, name: string): string | null => {
  let re = ATTRIBUTES.get(name);
  if (re === undefined) {
    re = new RegExp(`(?:^|[\\s:])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    ATTRIBUTES.set(name, re);
  }
  const m = re.exec(tag);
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
      // Под паролем: часть в оглавлении есть, а прочесть её нельзя.
      this.entries.set(name, { method: (flags & 1) === 0 ? method : -1, packed, at: b.readUInt32LE(at + 42) });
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

/** Место в тексте сетки: столбец с нуля, буквы как в Excel. */
function columnName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** «B12» — столбец и строка с нуля и с единицы; не адрес — null. */
function address(ref: string | null): { col: number; row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref ?? '');
  if (!m) return null;
  let col = 0;
  for (const c of (m[1] ?? '').toUpperCase()) col = col * 26 + c.charCodeAt(0) - 64;
  return { col: col - 1, row: Number(m[2]) };
}

/** Одна строка без переносов: ячейка, название, примечание. */
const oneLine = (s: string): string => settled(s).replace(/\s+/g, ' ').trim();
const cellText = (s: string): string => oneLine(s).replaceAll('|', '\\|');

/** «5, 7–9»: номера подряд — промежутком; длинный список обрывается. */
function spans(list: readonly number[], name: (n: number) => string): string {
  const out: string[] = [];
  for (let i = 0; i < list.length; ) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === (list[j] as number) + 1) j += 1;
    if (out.length >= 50) return `${out.join(', ')}, …`;
    out.push(i === j ? name(list[i] as number) : `${name(list[i] as number)}–${name(list[j] as number)}`);
    i = j + 1;
  }
  return out.join(', ');
}

// Служебные слова текста («Contents», «hidden sheet», «Merged cells»…) читалка при показе переводит по их точному виду: менять —
// только вместе с ней (карточка 5.22, #333 7986792993).

/** Шапка повторяется через столько строк: модель читает большой текст кусками. */
const HEAD_EVERY = 100;
/** Лист шире — совсем пустые столбцы выпадают: иначе одна далёкая ячейка даёт тысячи пустых в каждой строке. */
const WIDE = 50;
/** Первая строка длиннее с шапкой не повторяется. */
const HEAD_ROW_MAX = 1000;

/** Таблица, пока она читается: только непустые ячейки. */
class Grid {
  readonly rows: { readonly n: number; readonly cells: { readonly col: number; readonly text: string; readonly words: boolean }[] }[] = [];
  readonly merged: string[] = [];
  readonly hiddenRows: number[] = [];
  readonly hiddenCols: number[] = [];
  readonly notes: string[] = [];
  /** Прочитано не всё: предел текста. */
  cut = false;
  private left: number;
  private maxCol = -1;
  private maxRow = 0;

  constructor(max: number) {
    this.left = max;
  }

  /** false — больше не поместится. words — слова, а не число или дата: по ним узнаётся строка названий. */
  put(row: number, col: number, raw: string, words = true): boolean {
    const text = cellText(raw);
    if (text === '') return true;
    if (this.left < text.length) {
      this.cut = true;
      return false;
    }
    this.left -= text.length;
    let last = this.rows.at(-1);
    if (last === undefined || last.n !== row) {
      last = { n: row, cells: [] };
      this.rows.push(last);
    }
    last.cells.push({ col, text, words });
    this.reach(row, col);
    return true;
  }

  /** Лист занимает не меньше этого места, даже если прочитано начало. */
  reach(row: number, col: number): void {
    this.maxCol = Math.max(this.maxCol, col);
    this.maxRow = Math.max(this.maxRow, row);
  }

  get range(): string {
    return this.maxCol < 0 ? 'empty' : `A1:${columnName(this.maxCol)}${this.maxRow}`;
  }

  get empty(): boolean {
    return this.rows.length === 0 && this.notes.length === 0;
  }

  /** false — не поместилось. */
  write(out: Text): boolean {
    const about = [
      this.merged.length > 0 ? `Merged cells: ${this.merged.slice(0, 50).join(', ')}${this.merged.length > 50 ? ', …' : ''}` : '',
      this.hiddenRows.length > 0 ? `Hidden rows: ${spans(this.hiddenRows, String)}` : '',
      this.hiddenCols.length > 0 ? `Hidden columns: ${spans(this.hiddenCols, columnName)}` : '',
    ].filter((s) => s !== '');
    for (const line of about) if (!out.line(`\n${line}\n`)) return false;
    const used = [...new Set(this.rows.flatMap((r) => r.cells.map((c) => c.col)))].sort((a, b) => a - b);
    const widest = (used.at(-1) ?? -1) + 1;
    const cols = widest > WIDE ? used : Array.from({ length: widest }, (_, i) => i);
    const place = new Map(cols.map((c, i) => [c, i]));
    const line = (first: string, cells: readonly string[]): string => `|${[first, ...cells].map((c) => (c === '' ? ' |' : ` ${c} |`)).join('')}\n`;
    const head = `\n${line('', cols.map(columnName))}|${'---|'.repeat(cols.length + 1)}\n`;
    let names = '';
    for (const [i, r] of this.rows.entries()) {
      const cells = new Array<string>(cols.length).fill('');
      for (const c of r.cells) cells[place.get(c.col) as number] = c.text;
      const row = line(String(r.n), cells);
      if (i === 0 && r.cells.length > 1 && r.cells.every((c) => c.words) && row.length <= HEAD_ROW_MAX) names = row;
      if (i % HEAD_EVERY === 0 && !out.line(i === 0 ? head : head + names)) return false;
      if (!out.line(row)) return false;
    }
    for (const [i, n] of this.notes.entries()) if (!out.line(`${i === 0 ? '\n' : ''}- ${n}\n`)) return false;
    if (this.cut) out.stop();
    return !this.cut;
  }
}

/** Листы книги: заголовок и таблица каждого, а если листов несколько — впереди оглавление с местом каждого. */
function writeSheets(sheets: readonly { readonly name: string; readonly hidden: boolean; readonly read: (max: number) => Grid; readonly size: () => string }[], out: Text): boolean {
  const MAX_LISTED = 1000;
  const label = (s: { readonly name: string; readonly hidden: boolean }): string => `${cellText(s.name).slice(0, 200)}${s.hidden ? ' (hidden sheet)' : ''}`;
  const listed = sheets.length > 1 ? sheets.slice(0, MAX_LISTED) : [];
  // Место под оглавление занято заранее: оно стоит в начале, а места листов известны только в конце.
  const reserve = listed.length === 0 ? 0 : 200 + listed.reduce((n, s) => n + label(s).length + 90, 0);
  if (reserve >= out.room) return false;
  const body = new Text(out.room - reserve);
  const at: { readonly range: string; readonly from: number | null }[] = [];
  let filled = false;
  for (const s of sheets) {
    if (body.truncated) {
      at.push({ range: s.size(), from: null });
      continue;
    }
    const grid = s.read(body.room);
    filled ||= !grid.empty;
    const title = `## Sheet "${oneLine(s.name).slice(0, 200)}"${s.hidden ? ' (hidden sheet)' : ''}, ${grid.range}\n`;
    const from = body.size === 0 ? 0 : body.size + 1;
    if (!body.line(`${from === 0 ? '' : '\n'}${title}`)) at.push({ range: grid.range, from: null });
    else {
      at.push({ range: grid.range, from });
      grid.write(body);
    }
  }
  if (listed.length > 0) {
    let contents = '';
    // Длина оглавления входит в места листов, а от их цифр зависит длина: два-три прохода, и она устоялась.
    for (let i = 0; i < 10; i += 1) {
      const shift = contents.length;
      contents = `## Contents\n\n| Sheet | Cells | First character |\n|---|---|---|\n${listed
        .map((s, k) => `| ${label(s)} | ${at[k]?.range ?? ''} | ${at[k]?.from == null ? 'not included, the text limit is reached' : String((at[k]?.from ?? 0) + shift)} |\n`)
        .join('')}${sheets.length > listed.length ? `\nSheets in total: ${sheets.length}\n` : ''}\n`;
      if (contents.length === shift) break;
    }
    out.add(contents);
  }
  out.add(body.toString());
  if (body.truncated) out.stop();
  return filled;
}

// ---- XLSX ----

/** Связи части файла: id → вид и часть, на которую указывает. */
function relations(zip: Zip, part: string): Map<string, { readonly type: string; readonly part: string }> {
  const slash = part.lastIndexOf('/');
  const dir = part.slice(0, slash + 1);
  const found = new Map<string, { type: string; part: string }>();
  scan(zip.text(`${dir}_rels/${part.slice(slash + 1)}.rels`), {
    open(name, tag) {
      if (name !== 'relationship' || attribute(tag, 'TargetMode') === 'External') return;
      const target = attribute(tag, 'Target') ?? '';
      const path: string[] = [];
      for (const s of (target.startsWith('/') ? target : dir + target).split('/')) {
        if (s === '..') path.pop();
        else if (s !== '' && s !== '.') path.push(s);
      }
      found.set(attribute(tag, 'Id') ?? '', { type: (attribute(tag, 'Type') ?? '').replace(/^.*\//, '').toLowerCase(), part: path.join('/') });
    },
  });
  return found;
}

type NumberKind = 'date' | 'moment' | 'time' | 'elapsed' | 'percent' | null;

/** Чем показано число: по коду формата Excel. Слова в кавычках, цвета и условия в скобках к делу не относятся. */
function numberKind(id: number, code: string | undefined): NumberKind {
  if (code === undefined) {
    if (id === 9 || id === 10) return 'percent';
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 34 || id === 35 || id === 36 || (id >= 50 && id <= 58)) return 'date';
    if ((id >= 18 && id <= 21) || id === 32 || id === 33 || id === 45 || id === 47) return 'time';
    return id === 22 ? 'moment' : id === 46 ? 'elapsed' : null;
  }
  const c = (code.replace(/"[^"]*"|\\.|[_*]./g, '').split(';')[0] ?? '').toLowerCase();
  if (/\[(?:h+|m+|s+)\]/.test(c)) return 'elapsed';
  const bare = c.replace(/\[[^\]]*\]/g, '');
  if (bare.includes('general')) return null;
  const time = /[hs]/.test(bare);
  const date = /[yd]/.test(bare) || (!time && bare.includes('m'));
  if (date || time) return date && time ? 'moment' : date ? 'date' : 'time';
  return bare.includes('%') ? 'percent' : null;
}

/** Двоичный хвост убран: в файле 0.30000000000000004, в Excel 0.3. */
const plainNumber = (n: number): string => String(Number(n.toPrecision(15)));
const two = (n: number): string => String(n).padStart(2, '0');
const clock = (s: number): string => `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}${s % 60 === 0 ? '' : `:${two(s % 60)}`}`;

function shownNumber(raw: string, kind: NumberKind, from1904: boolean): string {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) return raw;
  if (kind === 'percent') return `${plainNumber(n * 100)}%`;
  // Дальше 9999 года и раньше нуля даты нет: Excel показывает решётки, число честнее.
  if (kind === null || n < 0 || n >= 2_958_466) return raw.length > 16 || /e/i.test(raw) ? plainNumber(n) : raw;
  const seconds = Math.round(n * 86_400);
  if (kind === 'elapsed') return clock(seconds);
  if (kind === 'time') return clock(seconds % 86_400);
  // Excel считает 29.02.1900, которого не было: до него отсчёт на день позже.
  const days = Math.floor(seconds / 86_400) + (from1904 ? 1462 : 0);
  const day = new Date(Date.UTC(1899, 11, days < 60 ? 31 : 30) + days * 86_400_000).toISOString().slice(0, 10);
  return kind === 'date' || seconds % 86_400 === 0 ? day : `${day} ${clock(seconds % 86_400)}`;
}

/** Виды чисел по номеру стиля ячейки. */
function cellKinds(xml: string): NumberKind[] {
  const codes = new Map<number, string>();
  const kinds: NumberKind[] = [];
  let inCells = false;
  scan(xml, {
    open(name, tag, empty) {
      if (name === 'numfmt') codes.set(Number(attribute(tag, 'numFmtId')), attribute(tag, 'formatCode') ?? '');
      else if (name === 'cellxfs') inCells = !empty;
      else if (name === 'xf' && inCells) {
        const id = Number(attribute(tag, 'numFmtId') ?? 0);
        kinds.push(numberKind(id, codes.get(id)));
      }
    },
    close(name) {
      if (name === 'cellxfs') inCells = false;
    },
  });
  return kinds;
}

interface Book {
  readonly strings: readonly string[];
  readonly kinds: readonly NumberKind[];
  readonly from1904: boolean;
}

function readSheet(xml: string, book: Book, max: number): Grid {
  const grid = new Grid(max);
  let [row, col] = [0, -1];
  let [type, style, value, formula] = ['', 0, '', null as string | null];
  let reading: 'v' | 't' | 'f' | null = null;
  let hint = false;
  scan(xml, {
    open(name, tag, empty) {
      if (name === 'c') {
        const at = address(attribute(tag, 'r'));
        col = at?.col ?? col + 1;
        [type, style, value, formula] = [attribute(tag, 't') ?? '', Number(attribute(tag, 's') ?? 0), '', null];
      } else if (name === 'v' || name === 't') reading = empty || hint ? null : name;
      else if (name === 'f') {
        formula = '';
        reading = empty ? null : 'f';
      } else if (name === 'row') {
        row = Number(attribute(tag, 'r') ?? row + 1);
        col = -1;
        if (/^(?:1|true)$/.test(attribute(tag, 'hidden') ?? '')) grid.hiddenRows.push(row);
      } else if (name === 'rph') hint = !empty;
      else if (name === 'col' && /^(?:1|true)$/.test(attribute(tag, 'hidden') ?? '')) {
        const [from, to] = [Number(attribute(tag, 'min')), Math.min(16_384, Number(attribute(tag, 'max')))];
        for (let i = from; i <= to; i += 1) grid.hiddenCols.push(i - 1);
      } else if (name === 'mergecell') {
        const ref = attribute(tag, 'ref');
        if (ref !== null) grid.merged.push(ref);
      }
    },
    close(name) {
      if (name === reading) reading = null;
      if (name === 'rph') hint = false;
      if (name !== 'c') return true;
      let text: string;
      let words = true;
      if (type === 's') text = value === '' ? '' : (book.strings[Number(value)] ?? '');
      else if (type === 'b') text = value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : value;
      else if (type === 'd') text = value.replace('T', ' ');
      else if (type === '' || type === 'n') [text, words] = [shownNumber(value, book.kinds[style] ?? null, book.from1904), false];
      else text = value;
      // Посчитанного нет: файл создала программа, а Excel его не открывал.
      if (formula !== null && value === '' && type !== 'str') [text, words] = [`${formula === '' ? 'formula' : `=${formula}`} (not calculated)`, false];
      return grid.put(row, col, text, words);
    },
    text(s) {
      if (reading === 'f') formula = (formula ?? '') + s;
      else if (reading !== null) value += s;
    },
  });
  if (grid.cut) reachDimension(xml, grid);
  return grid;
}

/** Размер листа, записанный в файле: нужен, только если лист прочитан не весь. */
function reachDimension(xml: string, grid: Grid): void {
  const end = address((/<(?:\w+:)?dimension\s[^>]*ref="([^"]*)"/.exec(xml.slice(0, 4096))?.[1] ?? '').split(':').at(-1) ?? null);
  if (end) grid.reach(end.row, end.col);
}

/** Примечания листа: заметки и беседы. У беседы Excel кладёт ещё и запасную заметку, она повтор. */
function sheetNotes(zip: Zip, part: string): string[] {
  const links = [...relations(zip, part).values()];
  const read = (type: string, item: string): [string, string][] => {
    const found: [string, string][] = [];
    for (const l of links.filter((x) => x.type === type)) {
      let [ref, text, inText] = ['', '', false];
      scan(zip.text(l.part), {
        open(name, tag, empty) {
          if (name === item) [ref, text] = [attribute(tag, 'ref') ?? '', ''];
          else if (name === (item === 'comment' ? 't' : 'text')) inText = !empty;
        },
        close(name) {
          if (name === item && oneLine(text) !== '') found.push([ref, oneLine(text)]);
          else if (name === 't' || name === 'text') inText = false;
        },
        text(s) {
          if (inText) text += s;
        },
      });
    }
    return found;
  };
  const talks = read('threadedcomment', 'threadedcomment');
  const spoken = new Set(talks.map(([ref]) => ref));
  return [...read('comments', 'comment').filter(([ref]) => !spoken.has(ref)).map(([ref, t]) => `Note to ${ref}: ${t}`), ...talks.map(([ref, t]) => `Comment to ${ref}: ${t}`)];
}

function workbookText(zip: Zip, out: Text): boolean {
  const links = relations(zip, 'xl/workbook.xml');
  const files = zip.names(/^xl\/worksheets\/sheet\d+\.xml$/);
  const sheets: { name: string; hidden: boolean; part: string }[] = [];
  let from1904 = false;
  scan(zip.text('xl/workbook.xml'), {
    open(name, tag) {
      if (name === 'workbookpr') from1904 = /^(?:1|true)$/.test(attribute(tag, 'date1904') ?? '');
      if (name !== 'sheet') return;
      const link = links.get(attribute(tag, 'id') ?? '');
      // Лист-диаграмма ячеек не имеет.
      if (link !== undefined && link.type !== 'worksheet') return;
      sheets.push({ name: attribute(tag, 'name') ?? '', hidden: /hidden/i.test(attribute(tag, 'state') ?? ''), part: link?.part ?? files[sheets.length] ?? '' });
    },
  });
  const book: Book = { strings: sharedStrings(zip.text('xl/sharedStrings.xml')), kinds: cellKinds(zip.text('xl/styles.xml')), from1904 };
  return writeSheets(
    sheets.map((s) => ({
      ...s,
      read: (max) => {
        const grid = readSheet(zip.text(s.part), book, max);
        if (!grid.cut) grid.notes.push(...sheetNotes(zip, s.part));
        return grid;
      },
      size: () => 'not read',
    })),
    out,
  );
}

// ---- DOCX и PPTX ----

interface Level {
  readonly start: number;
  readonly format: string;
  readonly text: string;
}

function roman(n: number): string {
  let [s, left] = ['', n];
  for (const [v, r] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as const) {
    for (; left >= v; left -= v) s += r;
  }
  return s;
}

/** Номер пункта, как его показал бы документ; незнакомый вид — цифрами. */
function ordinal(n: number, format: string): string {
  if (n > 0 && n < 4000 && /roman|^i$/i.test(format)) return format === 'upperRoman' || format === 'I' ? roman(n).toUpperCase() : roman(n);
  if (n > 0 && (/letter/i.test(format) || /^a$/i.test(format))) {
    const s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.min(10, Math.ceil(n / 26)));
    return format === 'upperLetter' || format === 'A' ? s.toUpperCase() : s;
  }
  return String(n);
}

/** Нумерация и стили Word: сами номера в тексте документа не записаны, их считает программа. */
class WordLists {
  private readonly styles = new Map<string, { based: string; level: number | null; num: string | null; depth: number | null }>();
  private readonly nums = new Map<string, { abstract: string; starts: Map<number, number> }>();
  private readonly levels = new Map<string, Map<number, Level>>();
  private readonly counts = new Map<string, number[]>();
  private readonly begun = new Set<string>();

  constructor(styles: string, numbering: string) {
    let s = { based: '', level: null as number | null, num: null as string | null, depth: null as number | null };
    scan(styles, {
      open: (name, tag) => {
        const val = attribute(tag, 'val') ?? '';
        if (name === 'style') {
          s = { based: '', level: null, num: null, depth: null };
          this.styles.set(attribute(tag, 'styleId') ?? '', s);
        } else if (name === 'name') s.level ??= /^title$/i.test(val) ? 1 : /^heading [1-9]$/i.test(val) ? Number(val.at(-1)) : null;
        else if (name === 'basedon') s.based = val;
        else if (name === 'outlinelvl' && Number(val) < 9) s.level = Number(val) + 1;
        else if (name === 'numid') s.num = val;
        else if (name === 'ilvl') s.depth = Number(val);
      },
    });
    let [abstract, num, at] = ['', '', 0];
    let level: { start: number; format: string; text: string } = { start: 1, format: 'bullet', text: '' };
    scan(numbering, {
      open: (name, tag) => {
        const val = attribute(tag, 'val') ?? '';
        if (name === 'abstractnum') {
          [abstract, num] = [attribute(tag, 'abstractNumId') ?? '', ''];
          this.levels.set(abstract, new Map());
        } else if (name === 'num') {
          num = attribute(tag, 'numId') ?? '';
          this.nums.set(num, { abstract: '', starts: new Map() });
        } else if (name === 'abstractnumid') {
          const n = this.nums.get(num);
          if (n) n.abstract = val;
        } else if (name === 'lvloverride') at = Number(attribute(tag, 'ilvl'));
        else if (name === 'startoverride') this.nums.get(num)?.starts.set(at, Number(val));
        else if (name === 'lvl') {
          level = { start: 1, format: 'decimal', text: '' };
          if (num === '') this.levels.get(abstract)?.set(Number(attribute(tag, 'ilvl')), level);
        } else if (name === 'start') level.start = Number(val);
        else if (name === 'numfmt') level.format = val;
        else if (name === 'lvltext') level.text = val;
      },
    });
  }

  private inherited<T>(style: string, take: (s: { level: number | null; num: string | null; depth: number | null }) => T | null): T | null {
    // Стили могут ссылаться друг на друга по кругу.
    for (let [id, i] = [style, 0]; i < 20; i += 1) {
      const s = this.styles.get(id);
      if (s === undefined) return null;
      const v = take(s);
      if (v !== null) return v;
      id = s.based;
    }
    return null;
  }

  heading(style: string): number | null {
    return this.inherited(style, (s) => s.level);
  }

  /** Метка пункта с отступом или пусто, если абзац не в списке. */
  label(style: string, ownNum: string | null, ownDepth: number | null): string {
    const id = ownNum ?? this.inherited(style, (s) => s.num);
    if (id === null || id === '0') return '';
    const depth = Math.min(8, Math.max(0, ownDepth ?? this.inherited(style, (s) => s.depth) ?? 0));
    const num = this.nums.get(id);
    const levels = this.levels.get(num?.abstract ?? '');
    const indent = '  '.repeat(depth);
    const level = levels?.get(depth);
    if (num === undefined || levels === undefined || level === undefined || level.format === 'bullet') return `${indent}- `;
    const counts = this.counts.get(num.abstract) ?? [];
    this.counts.set(num.abstract, counts);
    if (!this.begun.has(id)) {
      this.begun.add(id);
      for (const [d, n] of num.starts) counts[d] = n - 1;
    }
    counts[depth] = (counts[depth] ?? level.start - 1) + 1;
    // Новый пункт начинает нумерацию вложенных заново.
    counts.length = depth + 1;
    if (level.format === 'none') return indent;
    const shown = level.text.replace(/%([1-9])/g, (_, d: string) => {
      const l = levels.get(Number(d) - 1);
      return ordinal(counts[Number(d) - 1] ?? l?.start ?? 1, l?.format ?? 'decimal');
    });
    return `${indent}${shown} `;
  }
}

interface Merge {
  readonly col: number;
  readonly row: number;
  readonly lastCol: number;
  lastRow: number;
}

/** Абзацы и таблицы Word и PowerPoint по порядку. Слова — только в <t>; запасная копия надписи и убранное правками не берутся. */
function flowText(xml: string, out: Text, tables: { n: number }, lists?: WordLists): boolean {
  interface Paragraph {
    style: string;
    num: string | null;
    depth: number | null;
    level: number | null;
    text: string;
  }
  const blank = (): Paragraph => ({ style: '', num: null, depth: null, level: null, text: '' });
  const open: Paragraph[] = [];
  let p = blank();
  let [skip, inText, hidden, wasHidden, room, filled, listed] = [0, false, false, false, true, false, false];
  let deep = 0;
  let table: { grid: Grid; row: number; col: number; span: number; down: 'restart' | 'continue' | null; merges: Merge[]; words: string[] } | null = null;
  const fields: boolean[] = [];
  const SKIPPED = new Set(['fallback', 'movefrom', 'pprchange', 'rprchange']);
  /** Знак сноски или примечания — не скрытые слова. */
  const mark = (s: string): void => {
    p.text += `${wasHidden ? ']' : ''}${s}`;
    wasHidden = false;
  };
  const flush = (): void => {
    mark('');
    const text = p.text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
    if (text === '') return;
    if (table !== null) {
      table.words.push(text);
      return;
    }
    filled = true;
    const level = p.level ?? lists?.heading(p.style) ?? null;
    const label = lists?.label(p.style, p.num, p.depth) ?? '';
    const inList = label !== '' && level === null;
    // В Markdown абзацы делит пустая строка, пункты списка идут подряд.
    room = out.add(`${inList && listed ? '\n' : out.gap}${level !== null ? `${'#'.repeat(Math.min(6, level))} ` : ''}${label}${text}`);
    listed = inList;
  };
  scan(xml, {
    open(name, tag, empty) {
      // Номер слайда — не слова: PowerPoint кладёт его и в заметки.
      if (name === 'fld' && !empty) {
        fields.push(attribute(tag, 'type') === 'slidenum');
        if (fields.at(-1)) skip += 1;
      }
      if (SKIPPED.has(name)) {
        if (!empty) skip += 1;
        return true;
      }
      if (skip > 0) return true;
      const val = (): string => attribute(tag, 'val') ?? '';
      switch (name) {
        case 'p':
          if (empty) break;
          open.push(p);
          p = blank();
          break;
        case 'pstyle': p.style = val(); break;
        case 'numid': p.num = val(); break;
        case 'ilvl': p.depth = Number(val()); break;
        case 'outlinelvl': if (Number(val()) < 9) p.level = Number(val()) + 1; break;
        case 'r': hidden = false; break;
        case 'vanish': hidden = !/^(?:0|false|off)$/.test(val()); break;
        case 't': inText = !empty; break;
        case 'tab': case 'br': case 'cr': p.text += name === 'tab' ? ' ' : '\n'; break;
        case 'footnotereference': mark(`[^${attribute(tag, 'id')}]`); break;
        case 'endnotereference': mark(`[^e${attribute(tag, 'id')}]`); break;
        case 'commentreference': mark(`[comment ${attribute(tag, 'id')}]`); break;
        case 'tbl':
          if (empty) break;
          deep += 1;
          if (deep === 1) table = { grid: new Grid(out.room), row: 0, col: 0, span: 1, down: null, merges: [], words: [] };
          break;
        case 'tr':
          if (table !== null && deep === 1) [table.row, table.col] = [table.row + 1, 0];
          break;
        case 'gridbefore': if (table !== null && deep === 1) table.col += Number(val()) || 0; break;
        // PowerPoint: объединение записано у левой верхней ячейки, накрытые стоят на своих местах пустыми.
        case 'tc': {
          const [wide, tall] = [Number(attribute(tag, 'gridSpan') ?? 1), Number(attribute(tag, 'rowSpan') ?? 1)];
          if (table !== null && deep === 1 && (wide > 1 || tall > 1)) table.merges.push({ col: table.col, row: table.row, lastCol: table.col + wide - 1, lastRow: table.row + tall - 1 });
          break;
        }
        case 'vmerge': if (table !== null && deep === 1) table.down = val() === 'restart' ? 'restart' : 'continue'; break;
        case 'gridspan': if (table !== null && deep === 1) table.span = Math.min(1000, Number(val()) || 1); break;
      }
      return room;
    },
    close(name) {
      if (SKIPPED.has(name)) {
        skip = Math.max(0, skip - 1);
        return true;
      }
      if (name === 'fld' && fields.pop()) skip = Math.max(0, skip - 1);
      if (skip > 0) return true;
      if (name === 't') inText = false;
      else if (name === 'r') hidden = false;
      else if (name === 'p') {
        flush();
        p = open.pop() ?? blank();
      } else if (name === 'tc' && table !== null && deep === 1) {
        room = table.grid.put(table.row, table.col, table.words.join(' '));
        const { row, col, span, down, merges } = table;
        const above = down === 'continue' ? merges.findLast((m) => m.col === col && m.lastRow === row - 1) : undefined;
        if (above) above.lastRow = row;
        else if (span > 1 || down === 'restart') merges.push({ col, row, lastCol: col + span - 1, lastRow: row });
        [table.col, table.span, table.down, table.words] = [col + span, 1, null, []];
      } else if (name === 'tbl' && deep > 0) {
        deep -= 1;
        if (deep === 0 && table !== null) {
          const { grid } = table;
          grid.merged.push(...table.merges.filter((m) => m.col !== m.lastCol || m.row !== m.lastRow).map((m) => `${columnName(m.col)}${m.row}:${columnName(m.lastCol)}${m.lastRow}`));
          table = null;
          if (!grid.empty) {
            [filled, listed] = [true, false];
            tables.n += 1;
            room = out.line(`${out.gap}Table ${tables.n}, ${grid.range}\n`) && grid.write(out);
          }
        }
      }
      // Таблица не поместилась вся: пишется то, что прочитано.
      if (!room && table !== null) {
        const { grid } = table;
        table = null;
        filled = true;
        tables.n += 1;
        if (out.line(`${out.gap}Table ${tables.n}\n`)) grid.write(out);
        else out.stop();
      }
      return room;
    },
    text(s) {
      if (!inText || skip > 0) return;
      if (hidden !== wasHidden) p.text += hidden ? '[hidden text: ' : ']';
      wasHidden = hidden;
      p.text += s;
    },
  });
  if (room) flush();
  return filled;
}

/** Отдельная часть под своим заголовком; пустая не пишется. */
function section(title: string, out: Text, write: (body: Text) => boolean): boolean {
  if (out.truncated) return false;
  const body = new Text(Math.max(0, out.room - title.length - 4));
  if (!write(body)) return false;
  out.add(`${out.gap}${title}${/^\n/.test(body.toString()) || title.endsWith('\n') ? '' : ' '}${body.toString()}`);
  if (body.truncated) out.stop();
  return true;
}

function wordText(zip: Zip, documents: readonly string[], out: Text): boolean {
  const lists = new WordLists(zip.text('word/styles.xml'), zip.text('word/numbering.xml'));
  const tables = { n: 0 };
  let filled = false;
  for (const d of documents) if (!out.truncated && flowText(zip.text(d), out, tables, lists)) filled = true;
  // Каждая запись сноски и примечания — под тем же знаком, что стоит в тексте.
  for (const [part, item, label, title] of [
    ['word/footnotes.xml', 'footnote', (id: string) => `[^${id}]:`, '## Footnotes'],
    ['word/endnotes.xml', 'endnote', (id: string) => `[^e${id}]:`, '## Endnotes'],
    ['word/comments.xml', 'comment', (id: string) => `Comment ${id}:`, '## Comments'],
  ] as const) {
    const xml = zip.text(part);
    const items: { id: string; from: number; to: number }[] = [];
    const re = new RegExp(`<(/?)(?:\\w+:)?${item}(?=[\\s>])([^>]*)>`, 'g');
    for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
      if (m[1] === '/') {
        const last = items.at(-1);
        if (last) last.to = m.index;
      } else if (!(m[2] ?? '').endsWith('/')) items.push({ id: attribute(m[2] ?? '', 'id') ?? '', from: re.lastIndex, to: re.lastIndex });
    }
    let first = true;
    for (const i of items) {
      section(`${first ? `${title}\n\n` : ''}${label(i.id)}`, out, (body) => {
        const got = flowText(xml.slice(i.from, i.to), body, tables, lists);
        if (got) [first, filled] = [false, true];
        return got;
      });
    }
  }
  const seen = new Set<string>();
  for (const [re, title] of [[/^word\/header\d*\.xml$/, '## Page header\n\n'], [/^word\/footer\d*\.xml$/, '## Page footer\n\n']] as const) {
    for (const part of zip.names(re)) {
      section(title, out, (body) => {
        // У чётных, нечётных и первой страницы колонтитул обычно один и тот же.
        const got = flowText(zip.text(part), body, tables, lists) && !seen.has(title + body.toString());
        seen.add(title + body.toString());
        filled ||= got;
        return got;
      });
    }
  }
  return filled;
}

function slidesText(zip: Zip, out: Text): boolean {
  const links = relations(zip, 'ppt/presentation.xml');
  const order: string[] = [];
  scan(zip.text('ppt/presentation.xml'), {
    open(name, tag) {
      const part = name === 'sldid' ? links.get(/[\s]\w+:id\s*=\s*"([^"]*)"/.exec(tag)?.[1] ?? '')?.part : undefined;
      if (part !== undefined) order.push(part);
    },
  });
  const slides = order.length > 0 ? order : zip.names(/^ppt\/slides\/slide\d+\.xml$/);
  const tables = { n: 0 };
  let filled = false;
  for (const [i, part] of slides.entries()) {
    if (out.truncated) break;
    const xml = zip.text(part);
    const hidden = /<(?:\w+:)?sld\s[^>]*\bshow="(?:0|false)"/.test(xml.slice(0, 4096));
    out.add(`${out.gap}## Slide ${i + 1}${hidden ? ' (hidden slide)' : ''}`);
    if (flowText(xml, out, tables)) filled = true;
    for (const l of relations(zip, part).values()) {
      const title = l.type === 'notesslide' ? `Speaker notes to slide ${i + 1}:` : l.type === 'comments' ? `Comments to slide ${i + 1}:` : null;
      if (title === null) continue;
      // В старых примечаниях слова лежат в <text>, в новых — в <t>, как на слайде.
      const words = zip.text(l.part).replace(/<(\/?)(\w+:)?text(?=[\s>])/g, '<$1$2t');
      if (section(title, out, (body) => flowText(words, body, tables))) filled = true;
    }
  }
  return filled;
}

// ---- OpenDocument ----

interface OpenLevel {
  readonly format: string;
  readonly before: string;
  readonly after: string;
  readonly start: number;
}

/** «PT13H45M00S» — «13:45». */
function duration(s: string): string {
  const m = /^PT(\d+)H(\d+)M(\d+)/.exec(s);
  return m ? clock(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) : s;
}

function openText(xml: string, common: string, kind: 'text' | 'spreadsheet' | 'presentation', out: Text): boolean {
  const body = xml.search(/<office:body[\s>]/);
  if (body < 0) return false;
  const hiddenStyles = new Set<string>();
  const hiddenWords = new Set<string>();
  const titles = new Set(['Title']);
  const lists = new Map<string, Map<number, OpenLevel>>();
  let [style, list] = ['', new Map<number, OpenLevel>()];
  // Сначала общие стили, потом свои стили документа: вторые ссылаются на первые.
  for (const styles of [common, xml.slice(0, body)]) scan(styles, {
    open(name, tag) {
      if (name === 'style') {
        style = attribute(tag, 'name') ?? '';
        const parent = attribute(tag, 'parent-style-name') ?? '';
        if (titles.has(parent)) titles.add(style);
        if (hiddenWords.has(parent)) hiddenWords.add(style);
      } else if (name === 'text-properties' && attribute(tag, 'display') === 'none') hiddenWords.add(style);
      else if ((name === 'table-properties' && attribute(tag, 'display') === 'false') || (name === 'drawing-page-properties' && attribute(tag, 'visibility') === 'hidden')) hiddenStyles.add(style);
      else if (name === 'list-style') {
        list = new Map();
        lists.set(attribute(tag, 'name') ?? '', list);
      } else if (name === 'list-level-style-number') {
        list.set(Number(attribute(tag, 'level')), {
          format: attribute(tag, 'num-format') ?? '',
          before: attribute(tag, 'num-prefix') ?? '',
          after: attribute(tag, 'num-suffix') ?? '',
          start: Number(attribute(tag, 'start-value') ?? 1),
        });
      }
    },
  });

  interface Table {
    readonly name: string;
    readonly hidden: boolean;
    readonly grid: Grid;
    row: number;
    col: number;
    rows: number;
    colAt: number;
    cell: { times: number; value: string | null; words: boolean; text: string[]; note: string[] | null; formula: boolean } | null;
    rowCells: { col: number; text: string; words: boolean }[];
  }
  const sheets: Table[] = [];
  const tables = { n: 0 };
  let table: Table | null = null;
  let [deep, skip, room, filled, listed, slide, inNotes] = [0, 0, true, false, false, 0, false];
  // Общий предел на все таблицы: каждая берёт то, что осталось.
  let left = out.room;
  const nest: { style: string; count: number }[] = [];
  /** На чём кончился прежний список этого вида: следующий может его продолжать. */
  const ended = new Map<string, number>();
  let label = '';
  let level = 0;
  const texts: string[] = [];
  let note: 'annotation' | 'note' | null = null;
  // Номер страницы — не слова: в файле лежит заготовка «<number>».
  const SKIPPED = new Set(['tracked-changes', 'page-number', 'page-count', 'creator', 'date', 'note-citation', 'forms', 'date-string', 'creator-initials']);

  const paragraph = (raw: string): void => {
    const text = raw.replace(/\[hidden text: \s*\]/g, '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
    if (text === '') return;
    if (table?.cell) {
      (table.cell.note ?? table.cell.text).push(text);
      return;
    }
    // Ячейка, которой нет в строке таблицы, и примечание в тексте: примечание вставляется в свой абзац.
    if (note !== null && texts.length > 0) {
      texts[texts.length - 1] += `[${note === 'note' ? 'footnote' : 'comment'}: ${text}] `;
      return;
    }
    if (kind === 'spreadsheet') return;
    filled = true;
    const inList = label !== '' && level === 0;
    room = out.add(`${inList && listed ? '\n' : out.gap}${level > 0 ? `${'#'.repeat(Math.min(6, level))} ` : ''}${label}${text}`);
    [listed, label] = [inList, ''];
  };

  const spanned: boolean[] = [];
  const hide = (style: string | null, on: boolean): boolean => {
    const yes = style !== null && hiddenWords.has(style) && texts.length > 0;
    if (yes) texts[texts.length - 1] += on ? '[hidden text: ' : ']';
    return yes;
  };
  const read = (part: string): void => scan(part, {
    open(name, tag, empty) {
      if (SKIPPED.has(name)) {
        if (!empty) skip += 1;
        return true;
      }
      if (skip > 0) return true;
      const times = (attr: string): number => Math.max(1, Number(attribute(tag, attr) ?? 1) || 1);
      switch (name) {
        case 'p': case 'h':
          if (empty) break;
          texts.push('');
          spanned.push(hide(attribute(tag, 'style-name'), true));
          if (note === null) level = name === 'h' ? Number(attribute(tag, 'outline-level') ?? 1) : titles.has(attribute(tag, 'style-name') ?? '') ? 1 : 0;
          break;
        case 'span': if (!empty) spanned.push(hide(attribute(tag, 'style-name'), true)); break;
        case 's': case 'tab': if (texts.length > 0) texts[texts.length - 1] += ' '; break;
        case 'line-break': if (texts.length > 0) texts[texts.length - 1] += '\n'; break;
        case 'annotation': case 'note':
          if (empty) break;
          note = name;
          if (table?.cell && name === 'annotation') table.cell.note = [];
          break;
        case 'list': {
          if (empty) break;
          const own = attribute(tag, 'style-name') ?? nest.at(-1)?.style ?? '';
          const goesOn = attribute(tag, 'continue-numbering') === 'true' || attribute(tag, 'continue-list') !== null;
          nest.push({ style: own, count: goesOn ? (ended.get(`${own} ${nest.length}`) ?? 0) : 0 });
          break;
        }
        case 'list-item': {
          const top = nest.at(-1);
          if (top === undefined || empty) break;
          top.count += 1;
          const l = lists.get(top.style)?.get(nest.length);
          label = `${'  '.repeat(nest.length - 1)}${l === undefined || l.format === '' ? '-' : `${l.before}${ordinal(l.start + top.count - 1, l.format)}${l.after}`} `;
          break;
        }
        case 'page':
          if (kind !== 'presentation' || empty) break;
          slide += 1;
          listed = false;
          room = out.add(`${out.gap}## Slide ${slide}${hiddenStyles.has(attribute(tag, 'style-name') ?? '') ? ' (hidden slide)' : ''}`);
          break;
        case 'notes': inNotes = !empty; break;
        case 'table':
          if (empty) break;
          deep += 1;
          if (deep > 1) break;
          table = { name: attribute(tag, 'name') ?? '', hidden: hiddenStyles.has(attribute(tag, 'style-name') ?? ''), grid: new Grid(left), row: 0, col: 0, rows: 1, colAt: 0, cell: null, rowCells: [] };
          break;
        case 'table-column':
          if (table === null || deep > 1) break;
          if (/collapse|filter/.test(attribute(tag, 'visibility') ?? '')) {
            for (let i = 0; i < Math.min(16_384, times('number-columns-repeated')); i += 1) table.grid.hiddenCols.push(table.colAt + i);
          }
          table.colAt += times('number-columns-repeated');
          break;
        case 'table-row':
          if (table === null || deep > 1) break;
          [table.row, table.col, table.rowCells] = [table.row + 1, 0, []];
          table.rows = times('number-rows-repeated');
          if (/collapse|filter/.test(attribute(tag, 'visibility') ?? '')) {
            for (let i = 0; i < Math.min(10_000, table.rows); i += 1) table.grid.hiddenRows.push(table.row + i);
          }
          break;
        case 'covered-table-cell':
          if (table !== null && deep === 1) {
            if (empty) table.col += times('number-columns-repeated');
            // Под объединением может лежать своё содержимое; видно только верхнее.
            else skip += 1;
          }
          break;
        case 'table-cell': {
          if (table === null || deep > 1) break;
          const type = attribute(tag, 'value-type') ?? '';
          const value = attribute(tag, 'value');
          const formula = attribute(tag, 'formula') !== null;
          const [c, r] = [times('number-columns-spanned'), times('number-rows-spanned')];
          if (c > 1 || r > 1) table.grid.merged.push(`${columnName(table.col)}${table.row}:${columnName(table.col + c - 1)}${table.row + r - 1}`);
          table.cell = {
            times: times('number-columns-repeated'),
            value:
              type === 'percentage' && value !== null ? `${plainNumber(Number(value) * 100)}%`
              : type === 'date' ? (attribute(tag, 'date-value') ?? '').replace('T', ' ').replace(/ 00:00:00.*$/, '').replace(/(\d\d:\d\d):00.*$/, '$1')
              : type === 'time' ? duration(attribute(tag, 'time-value') ?? '')
              : type === 'boolean' ? (attribute(tag, 'boolean-value') ?? '').toUpperCase()
              : type === 'float' || type === 'currency' ? value
              : null,
            words: type === '' || type === 'string',
            text: [],
            note: null,
            formula: formula && type === '',
          };
          if (empty) endCell(table);
          break;
        }
      }
      return room;
    },
    close(name) {
      if (SKIPPED.has(name) || (name === 'covered-table-cell' && skip > 0)) {
        skip = Math.max(0, skip - 1);
        if (name === 'covered-table-cell' && table !== null) table.col += 1;
        return true;
      }
      if (skip > 0) return true;
      if (name === 'span' || name === 'p' || name === 'h') {
        if (spanned.pop() === true && texts.length > 0) texts[texts.length - 1] += ']';
      }
      if (name === 'p' || name === 'h') {
        const s = texts.pop() ?? '';
        paragraph(inNotes && oneLine(s) !== '' && table === null ? `Speaker notes to slide ${slide}: ${s}` : s);
      } else if (name === 'annotation' || name === 'note') {
        const t = table;
        if (name === 'annotation' && t?.cell?.note) {
          if (t.cell.note.length > 0) t.grid.notes.push(`Note to ${columnName(t.col)}${t.row}: ${oneLine(t.cell.note.join(' '))}`);
          t.cell.note = null;
        }
        note = null;
      } else if (name === 'list') {
        const top = nest.pop();
        if (top) ended.set(`${top.style} ${nest.length}`, top.count);
      }
      else if (name === 'notes') inNotes = false;
      else if (name === 'table-cell' && table !== null && deep === 1) endCell(table);
      else if (name === 'table-row' && table !== null && deep === 1) {
        // Пустые строки до конца листа записаны одной с миллионом повторов.
        for (let i = 0; i < table.rows && table.rowCells.length > 0 && room; i += 1) {
          for (const c of table.rowCells) {
            room = table.grid.put(table.row + i, c.col, c.text, c.words);
            if (!room) break;
          }
        }
        table.row += table.rows - 1;
      } else if (name === 'table' && deep > 0) {
        deep -= 1;
        if (deep === 0) endTable();
      }
      if (!room) endTable();
      return room;
    },
    text(s) {
      if (skip === 0 && texts.length > 0) texts[texts.length - 1] += s.replace(/\s+/g, ' ');
    },
  });

  read(xml.slice(body));
  if (kind === 'text') {
    const seen = new Set<string>();
    const re = /<style:(header|footer)(?:-left|-first)?(?:\s[^>]*)?>([\s\S]*?)<\/style:\1(?:-left|-first)?>/g;
    for (let m = re.exec(common); m !== null && !out.truncated; m = re.exec(common)) {
      const words = m[2] ?? '';
      // У левых, правых и первой страницы колонтитул обычно один и тот же.
      if (seen.has(words) || !/>[^<]*\S[^<]*</.test(words)) continue;
      seen.add(words);
      out.add(`${out.gap}## Page ${m[1]}`);
      [listed, level, label] = [false, 0, ''];
      read(words);
    }
  }

  function endCell(t: Table): void {
    const c = t.cell;
    t.cell = null;
    if (c === null) return;
    const text = c.value ?? (c.formula && c.text.length === 0 ? 'formula (not calculated)' : c.text.join(' '));
    // Повтор пустой ячейки тянется до края листа, повтор значения — столько, сколько написано.
    if (oneLine(text) !== '') for (let i = 0; i < Math.min(c.times, 16_384); i += 1) t.rowCells.push({ col: t.col + i, text, words: c.words });
    t.col += c.times;
  }
  function endTable(): void {
    const t = table;
    table = null;
    if (t === null) return;
    if (kind === 'spreadsheet') {
      sheets.push(t);
      left -= t.grid.rows.reduce((n, r) => n + r.cells.reduce((k, c) => k + c.text.length, 0), 0);
      return;
    }
    if (t.grid.empty) return;
    [filled, listed] = [true, false];
    tables.n += 1;
    room = out.line(`${out.gap}Table ${tables.n}, ${t.grid.range}\n`) && t.grid.write(out) && room;
  }
  if (kind !== 'spreadsheet') return filled;
  return writeSheets(sheets.map((s) => ({ name: s.name, hidden: s.hidden, read: () => s.grid, size: () => s.grid.range })), out);
}

/** Число — код выхода: не офисный документ или в нём нет ни слова (одни картинки). */
function officeText(b: Buffer, max: number): { readonly text: Text; readonly table: boolean } | number {
  const zip = new Zip(b);
  const out = new Text(max);
  const documents = zip.names(/^word\/document\d*\.xml$/);
  let filled: boolean;
  let table = false;
  if (documents.length > 0) filled = wordText(zip, documents, out);
  else if (zip.names(/^ppt\/slides\/slide\d+\.xml$/).length > 0) filled = slidesText(zip, out);
  else if (zip.names(/^xl\/workbook\.xml$/).length > 0) {
    table = true;
    filled = workbookText(zip, out);
  } else {
    const kind = /^application\/vnd\.oasis\.opendocument\.(text|spreadsheet|presentation)/.exec(zip.text('mimetype'))?.[1];
    if (kind === undefined) return NOT_DOCUMENT;
    table = kind === 'spreadsheet';
    filled = openText(zip.text('content.xml'), zip.text('styles.xml'), kind as 'text' | 'spreadsheet' | 'presentation', out);
  }
  return filled ? { text: out, table } : NO_TEXT;
}

// ---- Старые .doc, .xls и .ppt ----

/**
 * Что лежит в обёртке OLE — по названиям её частей. Старые .doc, .xls и .ppt; новый файл под паролем (EncryptedPackage) —
 * документ, но не прочесть; остальное — письма, установщики — не документ.
 */
function oldOffice(b: Buffer): number {
  if (b.length < 512 || b.readUInt32BE(0) !== 0xd0cf11e0) return NOT_DOCUMENT;
  const size = 1 << Math.min(12, Math.max(9, b.readUInt16LE(30)));
  const sector = (n: number): number => (n + 1) * size;
  let at = b.readUInt32LE(48);
  // Цепочка оглавления; повреждённая может ходить по кругу.
  for (let i = 0; i < 1000; i += 1) {
    const from = sector(at);
    if (from + size > b.length) return NO_TEXT;
    for (let e = from; e < from + size; e += 128) {
      const name = b.toString('utf16le', e, e + Math.max(0, Math.min(64, b.readUInt16LE(e + 64)) - 2));
      if (name === 'WordDocument' || name === 'Workbook' || name === 'Book' || name === 'PowerPoint Document') return OLD_FORMAT;
      if (name === 'EncryptedPackage') return NO_TEXT;
    }
    const table = Math.floor(at / (size / 4));
    // Дальше 109 кусков таблицы цепочек — файлы больше 6 МБ с оглавлением в конце: названия документа стоят в начале.
    if (table >= 109) return NOT_DOCUMENT;
    const next = sector(b.readUInt32LE(76 + table * 4)) + (at % (size / 4)) * 4;
    if (next + 4 > b.length) return NOT_DOCUMENT;
    at = b.readUInt32LE(next);
  }
  return NOT_DOCUMENT;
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
  // Обёртка старых документов: байты узнаны сервером, здесь решается, документ ли это.
  if (mime === 'application/octet-stream') {
    process.exit(oldOffice(bytes));
  }
  let out = new Text(max);
  let text: string;
  let table = false;
  if (mime === 'application/zip') {
    const office = officeText(bytes, max);
    if (typeof office === 'number') process.exit(office);
    [out, table] = [office.text, office.table];
    text = out.toString();
  } else if (mime === 'text/plain') {
    out.add(new TextDecoder('utf-8').decode(bytes));
    text = out.toString();
  } else {
    if (mime === 'text/html' || mime === 'image/svg+xml') markupText(new TextDecoder('utf-8').decode(bytes), out);
    else if (mime === 'application/pdf') await pdfText(bytes, pdfModule, out);
    else process.exit(NO_TEXT);
    // Отступы разметки поиску не нужны.
    text = out
      .toString()
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ ?\n[ \n]*/g, '\n')
      .trim();
  }
  process.stdout.write(JSON.stringify({ text, truncated: out.truncated, table }), () => process.exit(0));
}

const [, , mime = '', max = '0', pdfModule = ''] = process.argv;
main(mime, Number(max), pdfModule).catch(() => process.exit(NO_TEXT));
