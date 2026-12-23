// Извлечение текста (карточка 5.6, договор #268 7947819782, п. 4): настоящий отдельный процесс, каждый формат, битые
// файлы, пределы. Процесс берёт исходник extract-child.ts — тот же код, что в сборке.
import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createExtractor, EXTRACT_LIMITS, type Extracted } from './text-extractor.js';

const extract = createExtractor();
const MAX = 1_000_000;
async function* one(b: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < b.length; i += 65_536) yield b.subarray(i, i + 65_536);
}
const textOf = (mime: string, b: Uint8Array | string, max = MAX): Promise<Extracted | null> => extract(mime, one(typeof b === 'string' ? Buffer.from(b) : b), max);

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

describe('извлечение текста', () => {
  it('простой текст — как есть, лишнее сверх предела отрезано', async () => {
    expect(await textOf('text/plain', 'Рядок 1\n  "a","b"')).toEqual({ text: 'Рядок 1\n  "a","b"', truncated: false });
    expect(await textOf('text/plain', 'абвгд', 3)).toEqual({ text: 'абв', truncated: true });
    expect(await textOf('text/plain', ' \n ')).toBeNull();
  });

  it('HTML: без меток, скриптов, стилей и комментариев; знаки разобраны; незакрытое не мешает', async () => {
    const r = await textOf('text/html', '<html><head><style>.secret{}</style></head><body><!-- скрыто --><h1>До&shy;говір</h1><p>5 < 6 &amp; <b>жир</b>ний&#8217;</p><script>var x="<p>код</p>"</script><a href="a>b">посилання</a><p');
    expect(r?.text).toBe("Договір\n5 < 6 & жирний’\nпосилання");
  });

  it('DOCX: абзацы, сноски, без кода полей, удалённого и запасной надписи', async () => {
    const r = await textOf(
      'application/zip',
      zip({
        'word/document.xml': W(
          '<w:p><w:r><w:t>Дого</w:t></w:r><w:r><w:t xml:space="preserve">вір &lt;1&gt; </w:t><w:tab/><w:t>край</w:t></w:r></w:p><w:p><w:instrText>PAGEREF</w:instrText><w:delText>удалено</w:delText><w:t>Другий</w:t></w:p>' +
            '<mc:AlternateContent><mc:Choice><w:t>Напис</w:t></mc:Choice><mc:Fallback><w:t>Напис</w:t></mc:Fallback></mc:AlternateContent>',
        ),
        'word/footnotes.xml': W('<w:p><w:t>Сноска</w:t></w:p>'),
      }),
    );
    expect(r?.text).toBe('Договір <1> край\nДругий\nНаписСноска');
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
    expect(r?.text).toBe('Кошторис & план\nОренда 1250.5\nСтаття тут');
  });

  it('PPTX: слайды по порядку номеров и заметки', async () => {
    const s = (t: string): string => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
    const r = await textOf('application/zip', zip({ 'ppt/slides/slide10.xml': s('десятий'), 'ppt/slides/slide2.xml': s('другий'), 'ppt/notesSlides/notesSlide1.xml': s('нотатка') }));
    expect(r?.text).toBe('другий\nдесятий\nнотатка');
  });

  it('ODT и ODS: текст тела документа', async () => {
    const xml = '<office:document-content><office:automatic-styles><style:x>стиль</style:x></office:automatic-styles><office:body><text:h>Назва</text:h><text:p>один<text:s/>два<text:line-break/>три</text:p></office:body></office:document-content>';
    for (const kind of ['text', 'spreadsheet', 'presentation']) {
      const r = await textOf('application/zip', zip({ mimetype: `application/vnd.oasis.opendocument.${kind}`, 'content.xml': xml }, { store: true }));
      expect(r?.text).toBe('Назва\nодин два\nтри');
    }
  });

  it('PDF: текст всех страниц; предел останавливает на странице; без текста — null', async () => {
    expect((await textOf('application/pdf', pdf(['Invoice payment', 'Second page'])))?.text).toBe('Invoice payment\nSecond page');
    expect(await textOf('application/pdf', pdf(['Invoice payment', 'Second page']), 18)).toEqual({ text: 'Invoice payment\nSe', truncated: true });
    expect(await textOf('application/pdf', pdf(['']))).toBeNull();
  });

  it('битый файл, пароль, просто архив, картинка — null, а не ошибка', async () => {
    const doc = zip({ 'word/document.xml': W('<w:t>x</w:t>') });
    const bad: [string, Buffer][] = [
      ['application/zip', doc.subarray(0, doc.length - 30)],
      ['application/zip', randomBytes(5000)],
      ['application/zip', zip({ 'word/document.xml': W('<w:t>x</w:t>') }, { flags: 1 })],
      ['application/zip', zip({ 'фото.txt': 'не документ' })],
      ['application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(3000)])],
      ['application/pdf', pdf(['x'], '/Encrypt<</Filter/Standard/V 1/R 2/O(00000000000000000000000000000000)/U(00000000000000000000000000000000)/P -4>>/ID[(a)(a)]')],
      ['image/png', Buffer.from('x')],
    ];
    for (const [mime, b] of bad) expect(await textOf(mime, b)).toBeNull();
  });

  it('ZIP-бомба и долгая разметка: останавливаются на пределе', async () => {
    const start = Date.now();
    expect(await textOf('application/zip', zip({ 'word/document.xml': Buffer.alloc(300 * 1024 * 1024, 0x20) }))).toBeNull();
    // Много открытых скобок и кавычек без конца: разбор не возвращается назад.
    expect(await textOf('text/html', `<p>${'<a "'.repeat(500_000)}`)).toBeNull();
    expect((await textOf('text/html', `<p>${'< '.repeat(500_000)}`))?.truncated).toBe(true);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 30_000);

  it('срок и память: процесс убит, ответ null; остановка сервера — исключение, файл разберётся потом', async () => {
    const never = async function* (): AsyncGenerator<Uint8Array> {
      yield Buffer.from('x');
      await new Promise((r) => setTimeout(r, 1500));
      yield Buffer.from('y');
    };
    expect(await createExtractor({ ...EXTRACT_LIMITS, ms: 500 })('text/plain', never(), MAX)).toBeNull();
    expect(await createExtractor({ ...EXTRACT_LIMITS, rss: 1024 })('text/plain', never(), MAX)).toBeNull();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    await expect(extract('text/plain', never(), MAX, stop.signal)).rejects.toThrow();
  });

  it('процесс не запустился — исключение, а не «текста нет»', async () => {
    await expect(createExtractor(EXTRACT_LIMITS, '/нет/такого.js')('text/plain', one(Buffer.from('x')), MAX)).rejects.toThrow('не запустился');
  });
});
