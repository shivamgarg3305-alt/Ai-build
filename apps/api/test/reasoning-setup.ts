// Shared setup for the reasoning and library tests: an app with a scripted stand-in provider (no AI provider is
// enabled), optional encrypted storage, and helpers to grant permissions, send messages and read what the model saw.
import { expect } from 'vitest';
import type { AiGenerateRequest } from '../src/ai/types';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { AI_ACTIVE_ENV, client, createTestApp, fakeProvider, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-10T09:00:00.000Z');

export async function reasoningSetup(options: { encrypt?: boolean; reply?: (r: AiGenerateRequest) => string } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const secret = toBase64Url(randomKeyBytes());
  const fake = fakeProvider(options.reply ? (r) => ({ text: options.reply!(r), model: 'stand-in', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' }) : undefined);
  const app = createTestApp({ env: { ...AI_ACTIVE_ENV, ...(options.encrypt ? { CONTENT_WRAP_KEYS: `w1:${secret}` } : {}) }, provider: fake.provider, overrides: { now: () => (clock.advance(1000), clock.now()) } });
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  if (options.encrypt) {
    const auditKeys = app.services.config.auditKeys;
    const keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [await importServerWrappingKey('w1', secret)] }, generateRecoveryKey());
    const bctx = { db: app.db, auditKeys, userId, now: clock.now() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    expect((await verifyBackfill(bctx, keys)).ok).toBe(true);
  }
  const permit = async (capability: string, resource: string) => expect((await json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const say = async (message: string, conversationId?: string) => {
    const r = await json('POST', '/assistant/respond', { message, ...(conversationId ? { conversationId } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body!;
  };
  /** The instruction text (all layers) the stand-in provider received for its last request. */
  const lastInstruction = () => fake.requests.at(-1)!.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  return { ...app, clock, json, permit, say, lastInstruction, fake, userId };
}

