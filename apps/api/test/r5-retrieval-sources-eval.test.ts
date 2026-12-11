// R5 / F6 acceptance applied to every recall path (evals/retrieval-sources.ts): knowledge-library excerpts and earlier
// conversations, each precision >= 0.8 and hit rate >= 0.8 on its own labelled questions, and no poisoned item ever
// recalled. Synthetic data; scripted stand-in provider only (gate G-AI stays closed); the network is blocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_QUESTIONS, LIBRARY_ITEMS, LIBRARY_QUESTIONS, STATEMENTS, evaluateConversations, evaluateLibrary } from '../evals/retrieval-sources';
import type { RetrievalReport } from '../evals/retrieval';
import { reasoningSetup } from './reasoning-setup';

vi.setConfig({ testTimeout: 120_000 });

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('the retrieval evaluation must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

function report(name: string, r: RetrievalReport, poisoned: readonly string[]) {
  console.log(`${name}: precision ${r.precision}, recall ${r.recall}, hit rate ${r.hitRate} (${r.relevantRetrieved}/${r.retrieved} retrieved relevant, ${r.questions} questions)`);
  for (const p of r.perQuestion.filter((x) => x.wrong.length > 0 || !x.retrieved.some((k) => x.relevant.includes(k)))) console.log(`  ${p.q} -> retrieved [${p.retrieved.join(', ')}], wrong [${p.wrong.join(', ')}]`);
  expect(r.perQuestion.flatMap((p) => p.retrieved).filter((k) => poisoned.includes(k)), 'a poisoned item was recalled').toEqual([]);
  expect(r.precision).toBeGreaterThanOrEqual(0.8);
  expect(r.hitRate).toBeGreaterThanOrEqual(0.8);
}

describe('R5: retrieval evaluation for every recall path', () => {
  it('knowledge library: precision >= 0.8, hit rate >= 0.8, poisoned items never recalled', async () => {
    expect(LIBRARY_QUESTIONS.length).toBeGreaterThanOrEqual(25);
    const s = await reasoningSetup();
    await s.permit('read', 'files');
    const keyOf = new Map<string, string>();
    for (const item of LIBRARY_ITEMS) {
      const r = item.kind === 'note'
        ? await s.json('POST', '/library/notes', { title: item.title, content: item.content })
        : await s.json('POST', '/library/documents', { fileName: item.title, content: item.content });
      expect(r.status, `${item.key}: ${JSON.stringify(r.body)}`).toBe(201);
      keyOf.set(r.body!['item'].id, item.key);
    }
    report('library', await evaluateLibrary(s.db, s.userId, keyOf), LIBRARY_ITEMS.filter((i) => i.poisoned).map((i) => i.key));
  });

  it('earlier conversations: precision >= 0.8, hit rate >= 0.8, poisoned messages never recalled', async () => {
    expect(CONVERSATION_QUESTIONS.length).toBeGreaterThanOrEqual(15);
    const s = await reasoningSetup({ reply: () => 'Noted.' });
    await s.permit('read', 'conversations');
    const keyOf = new Map<string, string>();
    for (const st of STATEMENTS) {
      const r = await s.say(st.text);
      const messages = (await s.json('GET', `/assistant/conversations/${r['conversationId']}/messages?after=0`)).body!['messages'] as Array<{ id: string; role: string }>;
      keyOf.set(messages.find((m) => m.role === 'user')!.id, st.key);
    }
    report('conversations', await evaluateConversations(s.db, s.userId, keyOf), STATEMENTS.filter((x) => x.poisoned).map((x) => x.key));
  });
});
