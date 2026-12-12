import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseVerdict } from './review-verdict.mjs';

test('«принято» — успех, «вернуть» — провал', () => {
  assert.equal(parseVerdict('{"verdict":"принято","comment":"ок"}').ok, true);
  assert.equal(parseVerdict('{"verdict":"вернуть","comment":"исправь x"}').ok, false);
});

test('нет вердикта, пусто, мусор — не «принято»', () => {
  for (const raw of ['', '{}', 'не json', '{"verdict":"approved"}', '{"verdict":"Принято"}']) {
    assert.equal(parseVerdict(raw).ok, false, raw);
  }
});
