// R5 / F6 acceptance: retrieval precision >= 0.8 on 50 labelled questions (evals/retrieval.ts). Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { evaluateRetrieval, LIFE, MEMORIES, QUESTIONS } from '../evals/retrieval';
import { client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

vi.setConfig({ testTimeout: 120_000 });

export async function corpus() {
  const app = createTestApp();
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  expect((await json('PUT', '/permissions', { capability: 'read', resource: 'memories', state: 'enabled' })).status).toBe(200);
  const keyOf = new Map<string, string>();
  const ev = { kind: 'owner_stated', confidence: 'high' };
  for (const m of MEMORIES) {
    const r = await json('POST', '/memories', { category: m.category ?? 'fact', content: m.content, ...(m.subject ? { subject: m.subject, attribute: m.attribute } : {}), evidence: ev });
    expect(r.status, `${m.key}: ${JSON.stringify(r.body)}`).toBe(201);
    keyOf.set(r.body!['memory'].id, m.key);
  }
  for (const l of LIFE) {
    const r = await json('POST', '/life/entities', { type: l.type, title: l.title, ...(l.details ? { details: l.details } : {}), evidence: ev });
    expect(r.status, `${l.key}: ${JSON.stringify(r.body)}`).toBe(201);
    keyOf.set(r.body!['entity'].id, l.key);
  }
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  return { app, userId, keyOf };
}

describe('R5: retrieval evaluation (50 labelled questions)', () => {
  it('precision >= 0.8, and at least 80% of questions retrieve something relevant', async () => {
    expect(QUESTIONS).toHaveLength(50);
    const { app, userId, keyOf } = await corpus();
    const report = await evaluateRetrieval(app.db, userId, keyOf);
    const misses = report.perQuestion.filter((p) => p.wrong.length > 0 || !p.retrieved.some((k) => p.relevant.includes(k)));
    console.log(`retrieval: precision ${report.precision}, recall ${report.recall}, hit rate ${report.hitRate} (${report.relevantRetrieved}/${report.retrieved} retrieved relevant)`);
    for (const m of misses) console.log(`  ${m.q} -> retrieved [${m.retrieved.join(', ')}], wrong [${m.wrong.join(', ')}]`);
    expect(report.precision).toBeGreaterThanOrEqual(0.8);
    expect(report.hitRate).toBeGreaterThanOrEqual(0.8);
  });
});
