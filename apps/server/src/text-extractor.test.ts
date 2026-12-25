// Извлечение текста (карточка 5.6, договор #268 7947819782, п. 4): настоящий отдельный процесс, каждый формат, битые
// файлы, пределы. Процесс берёт исходник extract-child.ts — тот же код, что в сборке.
import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import type { NoTextReason } from '@system/db';
import { describe, expect, it } from 'vitest';
import { createExtractor, EXTRACT_LIMITS, OLE_START, type Extracted } from './text-extractor.js';

const extract = createExtractor();
const MAX = 1_000_000;
async function* one(b: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < b.length; i += 65_536) yield b.subarray(i, i + 65_536);
}
const read = (mime: string, b: Uint8Array | string, max = MAX): Promise<Extracted | NoTextReason> => extract(mime, one(typeof b === 'string' ? Buffer.from(b) : b), max);
/** Текст, который обязан быть. */
async function textOf(mime: string, b: Uint8Array | string, max = MAX): Promise<Extracted> {
  const r = await read(mime, b, max);
  if (typeof r === 'string') throw new Error(`текста нет: ${r}`);
  return r;
}
const office = (files: Record<string, string>, max = MAX): Promise<Extracted> => textOf('application/zip', zip(files), max);

/** ZIP из имён и содержимого; flags — общий признак записи (1 — под паролем). */
function zip(files: Record<string, string | Buffer>, o: { flags?: number; store?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const plain = Buffer.from(body);
    const packed = o.store ? plain : deflateRawSync(plain);
    const n = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(o.flags ?? 0, 6);
    h.writeUInt16LE(o.store ? 0 : 8, 8);
    h.writeUInt32LE(crc32(plain), 14);
    h.writeUInt32LE(packed.length, 18);
    h.writeUInt32LE(plain.length, 22);
    h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    h.copy(c, 8, 6, 30);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(at, 42);
    parts.push(h, n, packed);
    dir.push(c, n);
    at += h.length + n.length + packed.length;
  }
  const d = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(d.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, end]);
}

/** Простейший PDF: по строке на странице. */
function pdf(lines: string[], encrypt = ''): Buffer {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Count ${lines.length}/Kids[${lines.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...lines.flatMap((l, i) => {
      const s = `BT /F1 12 Tf 72 720 Td (${l}) Tj ET`;
      return [`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${5 + i * 2} 0 R/Resources<</Font<</F1 3 0 R>>>>>>`, `<</Length ${s.length}>>stream\n${s}\nendstream`];
    }),
  ];
  let out = '%PDF-1.7\n';
  const at = objects.map((o, i) => {
    const n = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return n;
  });
  const x = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer<</Size ${objects.length + 1}/Root 1 0 R${encrypt}>>\nstartxref\n${x}\n%%EOF`, 'latin1');
}

const W = (body: string): string => `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`;

const rel = (type: string, target: string, id = 'rId1'): string => `<Relationships><Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/></Relationships>`;
const str = (ref: string, t: string): string => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;
const sheet = (body: string): string => `<worksheet>${body}</worksheet>`;
/** Книга Excel: стили 1 — дата, 2 — процент, 3 — дата и время своим форматом. */
function book(sheets: Record<string, string | [string, string]>, more: Record<string, string> = {}): Record<string, string> {
  const list = Object.entries(sheets);
  return {
    'xl/workbook.xml': `<workbook><sheets>${list.map(([n, s], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"${typeof s === 'string' ? '' : ` state="${s[1]}"`}/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://x/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy\\ hh:mm"/></numFmts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    ...Object.fromEntries(list.map(([, s], i) => [`xl/worksheets/sheet${i + 1}.xml`, typeof s === 'string' ? s : s[0]])),
    ...more,
  };
}
/** Каждое место из оглавления указывает на начало своего листа. */
function expectPlaces(text: string): void {
  const places = [...text.slice(0, text.indexOf('\n## Sheet')).matchAll(/^\| (.+?)(?: \(hidden sheet\))? \| \S+ \| (\d+) \|$/gm)];
  expect(places.length).toBeGreaterThan(1);
  for (const [, name, at] of places) expect(text.slice(Number(at)).startsWith(`## Sheet "${name}"`)).toBe(true);
}

describe('извлечение текста', () => {
  it('простой текст — как есть, лишнее сверх предела отрезано', async () => {
    expect(await textOf('text/plain', 'Рядок 1\n  "a","b"')).toEqual({ text: 'Рядок 1\n  "a","b"', truncated: false, table: false });
    expect(await textOf('text/plain', 'абвгд', 3)).toEqual({ text: 'абв', truncated: true, table: false });
    expect(await read('text/plain', ' \n ')).toBe('unreadable');
  });

  it('HTML: без меток, скриптов, стилей и комментариев; знаки разобраны; незакрытое не мешает', async () => {
    const r = await textOf('text/html', '<html><head><style>.secret{}</style></head><body><!-- скрыто --><h1>До&shy;говір</h1><p>5 < 6 &amp; <b>жир</b>ний&#8217;</p><script>var x="<p>код</p>"</script><a href="a>b">посилання</a><p');
    expect(r.text).toBe("Договір\n5 < 6 & жирний’\nпосилання");
  });

  it('DOCX: абзацы, сноски, без кода полей, удалённого и запасной надписи', async () => {
    const r = await textOf(
      'application/zip',
      zip({
        'word/document.xml': W(
          '<w:p><w:r><w:t>Дого</w:t></w:r><w:r><w:t xml:space="preserve">вір &lt;1&gt; </w:t><w:tab/><w:t>край</w:t></w:r></w:p><w:p><w:instrText>PAGEREF</w:instrText><w:delText>удалено</w:delText><w:t>Другий</w:t></w:p>' +
            '<mc:AlternateContent><mc:Choice><w:t>Напис</w:t></mc:Choice><mc:Fallback><w:t>Напис</w:t></mc:Fallback></mc:AlternateContent>',
        ),
        'word/footnotes.xml': '<w:footnotes xmlns:w="x"><w:footnote w:id="0"><w:p/></w:footnote><w:footnote w:id="2"><w:p><w:t>Сноска</w:t></w:p></w:footnote></w:footnotes>',
      }),
    );
    expect(r.text).toBe('Договір <1> край\n\nДругий\n\nНапис\n\n## Footnotes\n\n[^2]: Сноска');
  });

  it('XLSX: имена листов, общие строки, числа и строки в ячейке', async () => {
    const r = await textOf(
      'application/zip',
      zip({
        'xl/workbook.xml': '<workbook><sheets><sheet name="Кошторис &amp; план" sheetId="1"/></sheets></workbook>',
        'xl/sharedStrings.xml': '<sst><si><t>Стаття</t><rPh><t>підказка</t></rPh></si><si><r><t>Орен</t></r><r><t>да</t></r></si></sst>',
        'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>1</v></c><c><v>1250.5</v></c></row><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>тут</t></is></c></row></sheetData></worksheet>',
      }),
    );
    expect(r.text).toBe('## Sheet "Кошторис & план", A1:B2\n\n| | A | B |\n|---|---|---|\n| 1 | Оренда | 1250.5 |\n| 2 | Стаття | тут |\n');
  });

  it('PPTX: слайды по порядку номеров и заметки', async () => {
    const s = (t: string): string => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
    const r = await textOf('application/zip', zip({ 'ppt/slides/slide10.xml': s('десятий'), 'ppt/slides/slide2.xml': s('другий'), 'ppt/slides/_rels/slide2.xml.rels': rel('notesSlide', '../notesSlides/notesSlide1.xml'), 'ppt/notesSlides/notesSlide1.xml': s('нотатка') }));
    expect(r.text).toBe('## Slide 1\n\nдругий\n\nSpeaker notes to slide 1: нотатка\n\n## Slide 2\n\nдесятий');
  });

  it('ODT и ODP: заголовок, абзацы, список, скрытое, примечание, колонтитул, скрытый слайд и заметки', async () => {
    const styles = '<x><text:list-style style:name="L"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style><style:header><text:p>Шапка</text:p></style:header><style:header-left><text:p>Шапка</text:p></style:header-left></x>';
    const doc = (body: string): string =>
      `<office:document-content><office:automatic-styles><style:style style:name="T1"><style:text-properties text:display="none"/></style:style><style:style style:name="dp2"><style:drawing-page-properties presentation:visibility="hidden"/></style:style></office:automatic-styles><office:body>${body}</office:body></office:document-content>`;
    const open = (kind: string, body: string): Promise<Extracted> => office({ mimetype: `application/vnd.oasis.opendocument.${kind}`, 'content.xml': doc(body), 'styles.xml': styles });
    const text = await open(
      'text',
      '<text:h text:outline-level="2">Назва</text:h><text:p>один<text:s/>два<text:line-break/>три <text:span text:style-name="T1">секрет</text:span></text:p>' +
        '<text:list text:style-name="L"><text:list-item><text:p>а</text:p></text:list-item><text:list-item><text:p>б</text:p></text:list-item></text:list>' +
        '<text:p>край<office:annotation><dc:creator>Хтось</dc:creator><text:p>перевірити</text:p></office:annotation></text:p>',
    );
    expect(text).toEqual({ text: '## Назва\n\nодин два\nтри [hidden text: секрет]\n\n1. а\n2. б\n\nкрай[comment: перевірити]\n\n## Page header\n\nШапка', truncated: false, table: false });
    const slides = await open(
      'presentation',
      '<draw:page><text:p>Перший</text:p><presentation:notes><text:p>сказати</text:p><text:p><text:page-number>&lt;number&gt;</text:page-number></text:p></presentation:notes></draw:page><draw:page draw:style-name="dp2"><text:p>Другий</text:p></draw:page>',
    );
    expect(slides.text).toBe('## Slide 1\n\nПерший\n\nSpeaker notes to slide 1: сказати\n\n## Slide 2 (hidden slide)\n\nДругий');
  });

  it('ODS: пустая ячейка и повторы на своих местах, дата, процент, скрытый лист, заметка', async () => {
    const cell = (type: string, attrs: string, t: string): string => `<table:table-cell office:value-type="${type}" ${attrs}><text:p>${t}</text:p></table:table-cell>`;
    const r = await office({
      mimetype: 'application/vnd.oasis.opendocument.spreadsheet',
      'content.xml':
        '<office:document-content><office:automatic-styles><style:style style:name="ta2"><style:table-properties table:display="false"/></style:style></office:automatic-styles><office:body><office:spreadsheet>' +
        `<table:table table:name="Один"><table:table-row>${cell('string', '', 'Стаття')}${cell('string', '', 'Дата')}<table:table-cell/>${cell('string', '', 'Частка')}</table:table-row>` +
        `<table:table-row table:number-rows-repeated="2">${cell('string', '', 'Оренда')}${cell('date', 'office:date-value="2026-12-01"', '01.12.26')}<table:table-cell/>${cell('percentage', 'office:value="0.255"', '26%')}</table:table-row>` +
        '<table:table-row table:number-rows-repeated="1048573"><table:table-cell table:number-columns-repeated="16384"/></table:table-row></table:table>' +
        `<table:table table:name="Два" table:style-name="ta2"><table:table-row><table:table-cell office:value-type="float" office:value="7"><office:annotation><text:p>чому сім</text:p></office:annotation><text:p>7,00</text:p></table:table-cell></table:table-row></table:table>` +
        '</office:spreadsheet></office:body></office:document-content>',
    });
    expect(r.table).toBe(true);
    expect(r.text).toContain('## Sheet "Один", A1:D3\n\n| | A | B | C | D |\n|---|---|---|---|---|\n| 1 | Стаття | Дата | | Частка |\n| 2 | Оренда | 2026-12-01 | | 25.5% |\n| 3 | Оренда | 2026-12-01 | | 25.5% |\n');
    expect(r.text).toContain('## Sheet "Два" (hidden sheet), A1:A1\n\n| | A |\n|---|---|\n| 1 | 7 |\n\n- Note to A1: чому сім\n');
    expectPlaces(r.text);
  });

  it('XLSX: пустые ячейки, даты, проценты, формула без результата, черта и перенос, скрытое, объединение, заметки', async () => {
    const r = await office(
      book({ 'Смета': sheet(
        '<cols><col min="6" max="7" hidden="1"/></cols><sheetData>' +
          `<row r="1">${str('A1', 'Статья')}${str('B1', 'Дата')}${str('C1', 'Сумма')}${str('D1', 'Доля')}${str('E1', 'Примечание')}</row>` +
          `<row r="2">${str('A2', 'Аренда')}<c r="B2" s="1"><v>46357</v></c><c r="C2"><v>1200.5</v></c><c r="D2" s="2"><v>0.25</v></c></row>` +
          `<row r="3">${str('A3', 'Софт | прочее')}<c r="B3" s="3"><v>46371.572916666664</v></c><c r="D3" s="2"><v>0.75</v></c>${str('E3', 'без\nсуммы')}</row>` +
          '<row r="5" hidden="1"><c r="C5"><f>SUM(C2:C3)</f></c><c r="D5"><f>D2+D3</f><v>1</v></c><c r="E5"><v>0.30000000000000004</v></c></row></sheetData><mergeCells><mergeCell ref="A7:C7"/></mergeCells>',
      ) }, { 'xl/worksheets/_rels/sheet1.xml.rels': rel('comments', '../comments1.xml'), 'xl/comments1.xml': '<comments><commentList><comment ref="B3"><text><r><t>Проверить </t></r><r><t>дату</t></r></text></comment></commentList></comments>' }),
    );
    expect(r).toEqual({
      table: true,
      truncated: false,
      text: `## Sheet "Смета", A1:E5

Merged cells: A7:C7

Hidden rows: 5

Hidden columns: F–G

| | A | B | C | D | E |
|---|---|---|---|---|---|
| 1 | Статья | Дата | Сумма | Доля | Примечание |
| 2 | Аренда | 2026-12-01 | 1200.5 | 25% | |
| 3 | Софт \\| прочее | 2026-12-15 13:45 | | 75% | без суммы |
| 5 | | | =SUM(C2:C3) (not calculated) | 1 | 0.3 |

- Note to B3: Проверить дату
`,
    });
  });

  it('XLSX: три листа — оглавление с верными местами, и с эмодзи, и с буквой из двух знаков; пустые столбцы широкого листа выпадают; шапка повторяется', async () => {
    const long = Array.from({ length: 205 }, (_, i) => `<row r="${i + 1}">${i === 0 ? str('A1', 'Имя') + str('B1', 'Код') : `${str(`A${i + 1}`, `и\u0306мя ${i}`)}<c r="B${i + 1}"><v>${i}</v></c>`}</row>`).join('');
    const r = await office(book({ 'Длинный 🙂': sheet(`<sheetData>${long}</sheetData>`), 'Тайный': [sheet(`<sheetData><row r="2">${str('B2', 'x')}${str('XFD2', 'край')}</row></sheetData>`), 'veryHidden'], 'Пусто': sheet('<sheetData/>') }));
    expect(r.text).toMatch(/^## Contents\n\n\| Sheet \| Cells \| First character \|\n\|---\|---\|---\|\n\| Длинный 🙂 \| A1:B205 \| \d+ \|\n\| Тайный \(hidden sheet\) \| A1:XFD2 \| \d+ \|\n\| Пусто \| empty \| \d+ \|\n/);
    expectPlaces(r.text);
    expect(r.text).toContain('| | B | XFD |\n|---|---|---|\n| 2 | x | край |\n');
    expect(r.text.split('\n\n| | A | B |\n|---|---|---|\n| 1 | Имя | Код |\n')).toHaveLength(4);
    expect(r.text).toContain('| 100 | ймя 99 | 99 |\n\n| | A | B |\n|---|---|---|\n| 1 | Имя | Код |\n| 101 |');
  });

  it('XLSX больше предела: строки целые, непоместившийся лист назван, признак обрезки', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => `<row r="${i + 1}">${str(`A${i + 1}`, `строка ${i}`)}</row>`).join('');
    const r = await office(book({ 'Один': sheet(`<dimension ref="A1:A300"/><sheetData>${rows}</sheetData>`), 'Два': sheet(`<sheetData>${rows}</sheetData>`) }), 2000);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(2000);
    expect(r.text).toContain('| Два | not read | not included, the text limit is reached |');
    expect(r.text).toContain('| Один | A1:A300 |');
    expect(r.text.trimEnd().split('\n').at(-1)).toMatch(/^\| \d+ \| строка \d+ \|$/);
  });

  it('DOCX: заголовки, номера списков, таблица с пустой ячейкой и объединением, скрытый текст, примечания, колонтитул один раз', async () => {
    const p = (t: string, pr = ''): string => `<w:p>${pr === '' ? '' : `<w:pPr>${pr}</w:pPr>`}<w:r><w:t>${t}</w:t></w:r></w:p>`;
    const li = (level: number): string => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`;
    const td = (t: string, pr = ''): string => `<w:tc><w:tcPr>${pr}</w:tcPr>${t === '' ? '<w:p/>' : p(t)}</w:tc>`;
    const r = await office({
      'word/styles.xml': '<w:styles><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="Own"><w:name w:val="Свой"/><w:basedOn w:val="H1"/></w:style></w:styles>',
      'word/numbering.xml':
        '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2)"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
      'word/document.xml': W(
        p('Предмет', '<w:pStyle w:val="Own"/>') + p('первый', li(0)) + p('под', li(1)) + p('второй', li(0)) + p('под', li(1)) +
          '<w:p><w:r><w:t>видно</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t>тайна</w:t></w:r><w:r><w:commentReference w:id="4"/></w:r></w:p>' +
          `<w:tbl><w:tr>${td('Статья')}${td('')}${td('Сумма')}</w:tr><w:tr>${td('вниз', '<w:vMerge w:val="restart"/>')}${td('вширь', '<w:gridSpan w:val="2"/>')}</w:tr><w:tr>${td('', '<w:vMerge/>')}${td('')}${td('7')}</w:tr></w:tbl>`,
      ),
      'word/comments.xml': `<w:comments><w:comment w:id="4">${p('спросить')}</w:comment></w:comments>`,
      'word/header1.xml': `<w:hdr>${p('Шапка')}</w:hdr>`,
      'word/header2.xml': `<w:hdr>${p('Шапка')}</w:hdr>`,
    });
    expect(r.text).toBe(`# Предмет

1. первый
  1.a) под
2. второй
  2.a) под

видно[hidden text: тайна][comment 4]

Table 1, A1:C3

Merged cells: A2:A3, B2:C2

| | A | B | C |
|---|---|---|---|
| 1 | Статья | | Сумма |
| 2 | вниз | вширь | |
| 3 | | | 7 |

## Comments

Comment 4: спросить

## Page header

Шапка`);
  });

  it('старые .doc, .xls и .ppt — old-format; новый под паролем — unreadable; прочее в той же обёртке — not-document', async () => {
    const ole = (...names: string[]): Buffer => {
      const b = Buffer.alloc(512 * 3);
      OLE_START.copy(b);
      b.writeUInt16LE(9, 30);
      b.writeUInt32LE(0, 48);
      b.writeUInt32LE(1, 76);
      for (const [i, n] of names.entries()) {
        b.write(n, 512 + i * 128, 'utf16le');
        b.writeUInt16LE((n.length + 1) * 2, 512 + i * 128 + 64);
      }
      // Таблица цепочек: оглавление ссылается само на себя — повреждённый файл не должен зациклить разбор.
      b.writeUInt32LE(0, 1024);
      return b;
    };
    const kind = (b: Buffer): Promise<Extracted | NoTextReason> => read('application/octet-stream', b);
    expect(await kind(ole('Root Entry', 'WordDocument'))).toBe('old-format');
    expect(await kind(ole('Root Entry', 'Workbook'))).toBe('old-format');
    expect(await kind(ole('Root Entry', 'Book'))).toBe('old-format');
    expect(await kind(ole('Root Entry', 'EncryptedPackage'))).toBe('unreadable');
    expect(await kind(ole('Root Entry', 'PowerPoint Document'))).toBe('old-format');
    expect(await kind(ole('Root Entry', '__substg1.0'))).toBe('not-document');
    expect(await kind(randomBytes(2000))).toBe('not-document');
  });

  it('PDF: текст всех страниц; предел останавливает на странице; без текста — unreadable', async () => {
    expect((await textOf('application/pdf', pdf(['Invoice payment', 'Second page'])))?.text).toBe('Invoice payment\nSecond page');
    expect(await textOf('application/pdf', pdf(['Invoice payment', 'Second page']), 18)).toEqual({ text: 'Invoice payment\nSe', truncated: true, table: false });
    expect(await read('application/pdf', pdf(['']))).toBe('unreadable');
  });

  it('битый файл, пароль, одни картинки — unreadable, просто архив — not-document, а не ошибка', async () => {
    const doc = zip({ 'word/document.xml': W('<w:t>x</w:t>') });
    const bad: [string, Buffer][] = [
      ['application/zip', doc.subarray(0, doc.length - 30)],
      ['application/zip', randomBytes(5000)],
      ['application/zip', zip({ 'word/document.xml': W('<w:t>x</w:t>') }, { flags: 1 })],
      ['application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(3000)])],
      ['application/pdf', pdf(['x'], '/Encrypt<</Filter/Standard/V 1/R 2/O(00000000000000000000000000000000)/U(00000000000000000000000000000000)/P -4>>/ID[(a)(a)]')],
      ['image/png', Buffer.from('x')],
    ];
    for (const [mime, b] of bad) expect(await read(mime, b)).toBe('unreadable');
    expect(await read('application/zip', zip({ 'word/document.xml': W('<w:p><w:drawing/></w:p>'), 'word/media/image1.png': 'x' }))).toBe('unreadable');
    expect(await read('application/zip', zip(book({ 'Пусто': sheet('<sheetData/>') })))).toBe('unreadable');
    expect(await read('application/zip', zip({ 'фото.txt': 'не документ' }))).toBe('not-document');
    // Ссылка на чужой файл в XML не раскрывается: разбор таких ссылок не знает.
    const outside = '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><w:document><w:p><w:t>до &x; после</w:t></w:p></w:document>';
    expect((await office({ 'word/document.xml': outside })).text).toBe('до &x; после');
  });

  it('ZIP-бомба и долгая разметка: останавливаются на пределе', async () => {
    const start = Date.now();
    expect(await read('application/zip', zip({ 'word/document.xml': Buffer.alloc(300 * 1024 * 1024, 0x20) }))).toBe('unreadable');
    // Много открытых скобок и кавычек без конца: разбор не возвращается назад.
    expect(await read('text/html', `<p>${'<a "'.repeat(500_000)}`)).toBe('unreadable');
    expect((await textOf('text/html', `<p>${'< '.repeat(500_000)}`)).truncated).toBe(true);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 30_000);

  it('срок и память: процесс убит, ответ unreadable; остановка сервера — исключение, файл разберётся потом', async () => {
    const never = async function* (): AsyncGenerator<Uint8Array> {
      yield Buffer.from('x');
      await new Promise((r) => setTimeout(r, 1500));
      yield Buffer.from('y');
    };
    expect(await createExtractor({ ...EXTRACT_LIMITS, ms: 500 })('text/plain', never(), MAX)).toBe('unreadable');
    expect(await createExtractor({ ...EXTRACT_LIMITS, rss: 1024 })('text/plain', never(), MAX)).toBe('unreadable');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    await expect(extract('text/plain', never(), MAX, stop.signal)).rejects.toThrow();
  });

  it('процесс не запустился — исключение, а не «текста нет»', async () => {
    await expect(createExtractor(EXTRACT_LIMITS, '/нет/такого.js')('text/plain', one(Buffer.from('x')), MAX)).rejects.toThrow('не запустился');
  });
});
