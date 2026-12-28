// Проверка и возврат ответа без чата (6.49): тем же пользуется процесс. Как это идёт в чате — chats.test.ts.
import type { ModelRequest } from './chats.js';
import { describe, expect, it } from 'vitest';
import { REDO_MAX, reviewAnswer, type AnswerCheck, type FinishedAnswer } from './redo.js';
import { unmetSigns, type Sign } from './signs.js';

const SKILL = '11111111-1111-4111-8111-111111111111';
const signs: Sign[] = [{ kind: 'list' }, { kind: 'table' }];
const bySigns: AnswerCheck<FinishedAnswer> = (a) => unmetSigns(a, signs).map(({ sign, tell }) => ({ rule: 'skill', skillId: SKILL, version: 2, sign, tell }));
const request = { messages: [{ role: 'person', parts: [{ type: 'text', text: 'сделай' }] }] } as unknown as ModelRequest;

function review(text: string, extra: Partial<Parameters<typeof reviewAnswer<FinishedAnswer>>[0]> = {}) {
  let asked = 0;
  const mayRedo = async (): Promise<boolean> => (asked++, true);
  return reviewAnswer<FinishedAnswer>({ answer: { text, calls: [] }, checks: [bySigns], request, tools: undefined, redone: 0, cutByLength: false, mayRedo, ...extra }).then((r) => ({ ...r, asked }));
}
const NO_TABLE = [{ rule: 'skill', skillId: SKILL, version: 2, sign: 1 }];

describe('проверка законченного ответа', () => {
  it('всё выполнено — принят, о деньгах не спрошено', async () => {
    expect(await review('- раз\n\n|а|\n|-|\n|1|')).toEqual({ verdict: 'accepted', asked: 0 });
  });

  it('не выполнено — тот же запрос с черновиком и словами Системы; записаны номера, а не слова', async () => {
    const tools = [{ name: 'read_file' }] as unknown as ModelRequest['tools'];
    const r = await review('- раз', { tools });
    expect(r).toMatchObject({ verdict: 'again', rules: NO_TABLE, asked: 1, request: { tools } });
    const sent = r.verdict === 'again' ? r.request.messages : [];
    expect(sent.map((m) => m.role)).toEqual(['person', 'agent', 'person']);
    expect(JSON.stringify(sent[2])).toContain('must contain a table');
    expect(request.messages).toHaveLength(1);
    const empty = await review('');
    expect(empty.verdict === 'again' && empty.request.messages.map((m) => m.role)).toEqual(['person', 'person']);
  });

  it('переделок больше нет, оборван по длине или платить нельзя — не принят', async () => {
    expect(await review('- раз', { redone: REDO_MAX })).toEqual({ verdict: 'not-accepted', rules: NO_TABLE, asked: 0 });
    expect(await review('- раз', { cutByLength: true })).toEqual({ verdict: 'not-accepted', rules: NO_TABLE, asked: 0 });
    expect(await review('- раз', { mayRedo: async () => false })).toMatchObject({ verdict: 'not-accepted', rules: NO_TABLE });
  });
});
