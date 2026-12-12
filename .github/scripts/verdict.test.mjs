import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseVerdict, toolsFromExecution } from './review-verdict.mjs';

test('«принято» — успех, «вернуть» — провал', () => {
  assert.equal(parseVerdict('{"verdict":"принято","comment":"ок"}').ok, true);
  assert.equal(parseVerdict('{"verdict":"вернуть","comment":"исправь x"}').ok, false);
});

test('нет вердикта, пусто, мусор — не «принято»', () => {
  for (const raw of ['', '{}', 'не json', '{"verdict":"approved"}', '{"verdict":"Принято"}']) {
    assert.equal(parseVerdict(raw).ok, false, raw);
  }
});

test('список инструментов из init-сообщения', () => {
  const exec = JSON.stringify([{ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [] }, { type: 'result' }]);
  assert.deepEqual(toolsFromExecution(exec), { tools: ['StructuredOutput'], mcp: [] });
  const withMcp = JSON.stringify([{ type: 'system', subtype: 'init', tools: ['mcp__github_comment__update'], mcp_servers: [{ name: 'github_comment', status: 'connected' }] }]);
  assert.deepEqual(toolsFromExecution(withMcp), { tools: ['mcp__github_comment__update'], mcp: ['github_comment'] });
  assert.equal(toolsFromExecution('[]'), null);
});
