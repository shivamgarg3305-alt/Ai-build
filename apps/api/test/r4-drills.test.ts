// R4 reliability and continuity: the AI provider migration drill (EVIE Main Plan: "AI provider swap with the archive
// intact"). Synthetic data only; stand-in providers only (no real AI provider is contacted, gate G-AI stays closed).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AiGenerateRequest, AiProvider } from '../src/ai/types';
import { exportArchive } from '../src/continuity/archive';
import { AI_ACTIVE_ENV, client, createTestApp, loginOwner, registerOwner } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A stand-in provider adapter. Both register under the configured provider name; they differ in model and behaviour. */
function standIn(model: string, reply: (r: AiGenerateRequest) => string) {
  const requests: AiGenerateRequest[] = [];
  const provider: AiProvider = {
    name: 'gemini',
    async generate(request) {
      requests.push(request);
      return { text: reply(request), model, usage: { inputTokens: 50, outputTokens: 10 }, finishReason: 'stop' };
    },
  };
  return { provider, requests };
}

describe('R4 drill: swapping the AI provider leaves the archive intact', () => {
  it('provider A, then provider B on the same archive, then no provider at all: nothing is lost or changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-r4-provider-'));
    temps.push(dir);
    const dbPath = join(dir, 'evie.db');
    let t = Date.parse('2026-12-10T09:00:00.000Z');
    const now = () => new Date((t += 1000));

    // 1. Provider A.
    const a = standIn('drill-model-a', () => 'Synthetic reply from provider A.');
    const appA = createTestApp({ dbPath, env: AI_ACTIVE_ENV, provider: a.provider, overrides: { now } });
    const ownerA = client(appA.app, await registerOwner(appA.app));
    const first = (await (await ownerA('POST', '/assistant/respond', { message: 'Synthetic: remember the blue door' })).json()) as { conversationId: string; message: { content: string } };
    expect(first.message.content).toBe('Synthetic reply from provider A.');
    expect((await ownerA('POST', '/memories', { category: 'fact', content: 'Synthetic door colour is blue', evidence: { kind: 'owner_stated', confidence: 'high' } })).status).toBe(201);
    const ownerId = (await appA.db.first<{ id: string }>('SELECT id FROM users'))!.id;
    const ctx = (db: typeof appA.db) => ({ db, userId: ownerId, auditKeys: appA.services.config.auditKeys, now: new Date(t) });
    const before = await exportArchive(ctx(appA.db));
    await appA.db.close();

    // 2. Provider B on the same database: a different adapter and model. The archive carries over untouched.
    const b = standIn('drill-model-b', (r) => `Synthetic reply from provider B, having seen ${r.messages.filter((m) => m.role !== 'system').length} turns.`);
    const appB = createTestApp({ dbPath, migrate: false, env: AI_ACTIVE_ENV, provider: b.provider, overrides: { now } });
    const ownerB = client(appB.app, await loginOwner(appB.app));
    const mid = await exportArchive(ctx(appB.db));
    // Identical content: the archive checksum (which covers everything but the export times) is unchanged.
    expect(mid.sha256).toBe(before.sha256);
    expect([mid.memory.memories, mid.life, mid.conversations, mid.preferences].map((x) => JSON.stringify(x === mid.life ? { e: mid.life.entities, l: mid.life.links } : x))).toEqual(
      [before.memory.memories, before.life, before.conversations, before.preferences].map((x) => JSON.stringify(x === before.life ? { e: before.life.entities, l: before.life.links } : x)),
    );
    // B continues the SAME conversation with the history from the archive (A's exchange included in its context).
    const next = (await (await ownerB('POST', '/assistant/respond', { conversationId: first.conversationId, message: 'Synthetic: what colour was the door?' })).json()) as { message: { content: string }; seq: { user: number; reply: number } };
    expect(next.seq).toEqual({ user: 3, reply: 4 });
    expect(b.requests[0]!.messages.some((m) => m.content.includes('Synthetic: remember the blue door'))).toBe(true);
    expect(b.requests[0]!.messages.some((m) => m.content.includes('Synthetic reply from provider A.'))).toBe(true);
    // The usage ledger (counts and the CONFIGURED model name only) recorded both requests; the archive does not depend on it.
    expect((await appB.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM ai_usage WHERE status = 'completed'"))!.n).toBe(2);
    await appB.db.close();

    // 3. No provider at all (AI switched off, or the provider gone): the whole archive is still readable and exportable.
    const appC = createTestApp({ dbPath, migrate: false, overrides: { now } });
    const ownerC = client(appC.app, await loginOwner(appC.app));
    const thread = (await (await ownerC('GET', `/assistant/conversations/${first.conversationId}/messages?after=0`)).json()) as { messages: { content: string }[] };
    expect(thread.messages.map((m) => m.content)).toEqual(['Synthetic: remember the blue door', 'Synthetic reply from provider A.', 'Synthetic: what colour was the door?', next.message.content]);
    expect(((await (await ownerC('GET', '/memories')).json()) as { memories: { content: string }[] }).memories.map((m) => m.content)).toEqual(['Synthetic door colour is blue']);
    const offline = await ownerC('POST', '/assistant/respond', { conversationId: first.conversationId, message: 'Synthetic: anyone there?' });
    expect(offline.status).toBeGreaterThanOrEqual(400); // refused clearly, and nothing stored for it
    expect(((await (await ownerC('GET', `/assistant/conversations/${first.conversationId}/messages?after=0`)).json()) as { messages: unknown[] }).messages).toHaveLength(4);
    const after = await exportArchive(ctx(appC.db));
    expect(after.conversations[0]!.messages).toHaveLength(4);
    expect(after.memory.memories).toEqual(before.memory.memories);
    await appC.db.close();
  });
});
