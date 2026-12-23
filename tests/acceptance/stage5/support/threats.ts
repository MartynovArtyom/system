// Заготовки для проверки загружаемых файлов (5.8, #265). Вредного здесь нет: EICAR — безвредная строка, которую по
// договорённости ловят все антивирусы (в репозитории целой строки нет, она собирается из частей), «программа» — один
// заголовок без кода, «макрос» — пустая часть документа с нужным именем.
import { docx } from './documents';

/** Стандартная проверочная строка EICAR, 68 байт. */
export const eicar = (): Buffer => Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}', '$EICAR-', 'STANDARD-ANTI', 'VIRUS-TEST-', 'FILE!$H+H*'].join(''), 'latin1');

/** Заголовок программы Windows (MZ и PE) без единой команды. */
export function disguisedProgram(): Buffer {
  const b = Buffer.alloc(1024);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c); // где искать заголовок PE
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(0x14c, 0x84); // i386
  b.writeUInt16LE(0xe0, 0x94); // размер необязательного заголовка
  b.writeUInt16LE(0x102, 0x96); // исполняемый, 32 бита
  b.writeUInt16LE(0x10b, 0x98); // PE32
  return b;
}

const WORD_MACRO = 'application/vnd.ms-word.document.macroEnabled.main+xml';

/** Документ Word без макросов. */
export const cleanDocx = (): Buffer => docx('Договор');
/** Документ Word с хранилищем макросов (word/vbaProject.bin) под обычным именем .docx. */
export const macroDocx = (): Buffer => docx('Договор', WORD_MACRO, [['word/vbaProject.bin', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array<number>(504).fill(0)])]]);
