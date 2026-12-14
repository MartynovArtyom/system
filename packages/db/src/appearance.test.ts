import { describe, expect, it } from 'vitest';
import { appearanceChange } from './appearance.js';

const logo = (version: string) => ({ type: 'image/png', bytes: Buffer.from([1]), version });

describe('что изменилось в оформлении (журнал, 2.2)', () => {
  it('первое сохранение: было — ничего', () => {
    expect(appearanceChange(undefined, { language: 'uk', primary: null, logo: null })).toEqual({ 'meeting-language': { before: null, after: 'uk' } });
  });
  it('только изменённые поля', () => {
    const prev = { language: 'en', primary: '#111111', logo: logo('a') };
    expect(appearanceChange(prev, { ...prev })).toEqual({});
    expect(appearanceChange(prev, { ...prev, primary: '#222222' })).toEqual({ 'brand-color': { before: '#111111', after: '#222222' } });
  });
  it('логотип: задан, заменён, убран — без самого файла', () => {
    const base = { language: 'en', primary: null };
    expect(appearanceChange({ ...base, logo: null }, { ...base, logo: logo('a') })).toEqual({ logo: { before: 'none', after: 'set' } });
    expect(appearanceChange({ ...base, logo: logo('a') }, { ...base, logo: logo('b') })).toEqual({ logo: { before: 'set', after: 'replaced' } });
    expect(appearanceChange({ ...base, logo: logo('a') }, { ...base, logo: logo('a') })).toEqual({});
    expect(appearanceChange({ ...base, logo: logo('a') }, { ...base, logo: null })).toEqual({ logo: { before: 'set', after: 'none' } });
  });
});
