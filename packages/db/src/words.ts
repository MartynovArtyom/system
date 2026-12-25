/** Слово в счёте длины — кусок между пробелами, где есть буква или цифра: «кто-то» одно, тире не слово. Одно правило на EN и UK. */
export const countWords = (s: string): number => s.split(/\s+/).filter((x) => /[\p{L}\p{N}]/u.test(x)).length;
