/** Имя модели, вписанное руками (Т02.47): правило сервера — от 1 до 200 видимых знаков латиницы. */
export const MODEL_NAME_MAX = 200;

/** Имя без пробелов по краям; не годится — null. */
export function modelName(raw: string): string | null {
  const name = raw.trim();
  return name.length <= MODEL_NAME_MAX && /^[\x21-\x7e]+$/.test(name) ? name : null;
}
