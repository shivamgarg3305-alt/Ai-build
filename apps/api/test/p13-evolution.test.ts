// Principle 13 (docs/EVOLUTION.md): preferences and beliefs over time. Synthetic records only; read-only view.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, evolutionSchema, type Evolution } from '@assistant/shared';
import { createMemory } from '../src/memory/vault';
import { PASSWORD } from './helpers';
import { reasoningSetup } from './reasoning-setup';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('the evolution view must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);

async function world() {
  const s = await reasoningSetup();
  const view = async (): Promise<Evolution> => {
    const r = await s.json('GET', '/evolution');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return evolutionSchema.parse(r.body);
  };
  const owner = { kind: 'owner_stated', confidence: 'high' };
  // A memory preference corrected later (owner-confirmed both times).
  const tea = await s.json('POST', '/memories', { category: 'preference', content: 'I take tea with sugar', subject: 'tea', attribute: 'sugar', eventTime: { value: '2019', precision: 'year' }, evidence: owner });
  ok(tea);
  // A contradicting live memory about the same subject and attribute.
  const tea2 = await s.json('POST', '/memories', { category: 'preference', content: 'I take tea without sugar', subject: 'tea', attribute: 'sugar', evidence: owner });
  ok(tea2);
  // A single owner-confirmed preference (one record only).
  const music = await s.json('POST', '/memories', { category: 'preference', content: 'I enjoy Hindustani classical music', evidence: owner });
  ok(music);
  // An AI interpretation recorded as such, later corrected by the owner.
  const walk = await s.json('POST', '/memories', { category: 'preference', content: 'Seems to prefer evening walks', evidence: { kind: 'ai_interpretation', confidence: 'low', basis: [music.body!['memory'].id] } });
  ok(walk);
  // A life preference that changed over time, with a correction of the earlier state.
  const city = await s.json('POST', '/life/entities', { type: 'preference', title: 'Prefers living in a big city', effectiveTime: { value: '2015', precision: 'year' }, evidence: owner });
  ok(city);
  // A belief recorded once.
  const belief = await s.json('POST', '/life/entities', { type: 'belief', title: 'Believes in learning a little every day', effectiveTime: { value: '2020-03', precision: 'month' }, evidence: owner });
  ok(belief);
  // A fact memory and a decision: never part of this view.
  ok(await s.json('POST', '/memories', { category: 'fact', content: 'My blood type is O positive', evidence: owner }));
  ok(await s.json('POST', '/life/entities', { type: 'decision', title: 'Decided to move to Pune', evidence: owner }));
  return { s, view, ids: { tea: tea.body!['memory'].id, tea2: tea2.body!['memory'].id, music: music.body!['memory'].id, walk: walk.body!['memory'].id, city: city.body!['entity'].id, belief: belief.body!['entity'].id } };
}

describe('Principle 13: chronology, provenance and support', () => {
  it('lists only preference and belief records, oldest first, each version with its own dates, evidence and source', async () => {
    const { view, ids } = await world();
    const v = await view();
    expect(v.notice).toMatch(/does not infer personality traits, does not diagnose, label or profile you/);
    expect(v.records.map((r) => r.key)).toEqual([`life:${ids.city}`, `memory:${ids.tea}`, `life:${ids.belief}`, `memory:${ids.tea2}`, `memory:${ids.music}`, `memory:${ids.walk}`]);
    expect(JSON.stringify(v)).not.toMatch(/blood type|Decided to move/);
    const tea = v.records.find((r) => r.id === ids.tea)!;
    expect(tea).toMatchObject({ source: 'memory', kind: 'preference', label: 'tea: sugar', status: 'active', unconfirmed: false });
    expect(tea.history).toEqual([expect.objectContaining({ version: 1, value: 'I take tea with sugar', support: 'owner_confirmed', effectiveTime: { value: '2019', precision: 'year' }, evidence: expect.objectContaining({ kind: 'owner_stated', confidence: 'high' }), current: true })]);
    expect(v.records.find((r) => r.id === ids.belief)).toMatchObject({ kind: 'belief', note: 'One record only: it says what was recorded, not a lasting pattern.', comparison: null });
  });

  it('a contradiction is listed on both sides and never resolved', async () => {
    const { view, ids } = await world();
    const v = await view();
    expect(v.records.find((r) => r.id === ids.tea)!.contradictions).toEqual([{ key: `memory:${ids.tea2}`, value: 'I take tea without sugar' }]);
    expect(v.records.find((r) => r.id === ids.tea2)!.contradictions).toEqual([{ key: `memory:${ids.tea}`, value: 'I take tea with sugar' }]);
    expect(v.records.find((r) => r.id === ids.tea)!.history[0]!.value).toBe('I take tea with sugar');
  });
});

describe('Principle 13: earlier and current side by side only when evidence supports it', () => {
  it('a corrected memory: both versions kept; compared as a corrected record, without deciding why it changed', async () => {
    const { s, view, ids } = await world();
    ok(await s.json('POST', `/memories/${ids.music}/corrections`, { content: 'I enjoy Hindustani and Carnatic classical music', reason: 'Synthetic: I listen to both now' }));
    const r = (await view()).records.find((x) => x.id === ids.music)!;
    expect(r.history.map((h) => [h.version, h.value, h.current])).toEqual([[1, 'I enjoy Hindustani classical music', false], [2, 'I enjoy Hindustani and Carnatic classical music', true]]);
    expect(r.comparison).toMatchObject({ kind: 'corrected_record', earlier: { version: 1 }, current: { version: 2, reason: 'Synthetic: I listen to both now' } });
    expect(r.note).toMatch(/may be a change of preference or the fix of an earlier mistake; EVIE does not decide which/);
  });

  it('an AI interpretation is labelled and never compared, even after the owner corrects it', async () => {
    const { s, view, ids } = await world();
    let r = (await view()).records.find((x) => x.id === ids.walk)!;
    expect(r.history[0]!.support).toBe('ai_interpretation');
    ok(await s.json('POST', `/memories/${ids.walk}/corrections`, { content: 'I prefer morning walks', reason: 'Synthetic: owner correction' }));
    r = (await view()).records.find((x) => x.id === ids.walk)!;
    expect(r.history.map((h) => h.support)).toEqual(['ai_interpretation', 'owner_confirmed']);
    expect(r.comparison).toBeNull();
    expect(r.note).toBe('Not compared: the earlier value is only ai interpretation, not confirmed or documented.');
  });

  it('a life preference that evolved: earlier and current states side by side; a correction is shown as a correction, not a change', async () => {
    const { s, view, ids } = await world();
    ok(await s.json('POST', `/life/entities/${ids.city}/versions`, { change: 'evolved', title: 'Prefers living in a small town', effectiveTime: { value: '2023', precision: 'year' }, note: 'Synthetic: after moving' }));
    // A correction without a time corrects the current state (life graph rule); it is shown as a correction of that state.
    ok(await s.json('POST', `/life/entities/${ids.city}/versions`, { change: 'corrected', title: 'Prefers living in a small coastal town' }));
    const r = (await view()).records.find((x) => x.id === ids.city)!;
    expect(r.history.map((h) => [h.value, h.effectiveTime?.value, h.change, h.correctedBy, h.current])).toEqual([
      ['Prefers living in a big city', '2015', 'created', [], false],
      ['Prefers living in a small coastal town', '2023', 'evolved', [3], true],
    ]);
    expect(r.comparison).toMatchObject({ kind: 'changed_over_time', earlier: { value: 'Prefers living in a big city' }, current: { value: 'Prefers living in a small coastal town' } });
    expect(r.note).toMatch(/describes this preference or belief only, not you as a person/);
    // Disputed: shown as recorded, not settled.
    ok(await s.json('POST', `/life/entities/${ids.city}/status`, { status: 'disputed' }));
    expect((await view()).records.find((x) => x.id === ids.city)!.note).toMatch(/^You marked this record disputed/);
  });
});

describe('Principle 13: existing controls apply; nothing is created', () => {
  it('unconfirmed candidates are labelled; excluded records are flagged; deleted and rejected ones are gone', async () => {
    const { s, view, ids } = await world();
    const cand = await createMemory({ db: s.db, userId: s.userId, auditKeys: s.services.config.auditKeys, now: s.clock.now() }, { category: 'preference', content: 'Synthetic: may prefer window seats', evidence: { kind: 'ai_interpretation', confidence: 'low', source: { type: 'conversation', ref: 'synthetic' }, basis: [ids.music] }, status: 'candidate', change: 'captured' });
    let v = await view();
    expect(v.records.find((r) => r.id === cand.memory.id)).toMatchObject({ unconfirmed: true, comparison: null, note: expect.stringMatching(/^Unconfirmed/) });
    ok(await s.json('PUT', `/memories/${ids.tea2}/retrieval`, { excluded: true }));
    expect((await view()).records.find((r) => r.id === ids.tea2)!.excludedFromRetrieval).toBe(true);
    ok(await s.json('POST', `/memories/${cand.memory.id}/reject`));
    expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.json('DELETE', `/memories/${ids.music}`)).status).toBe(204);
    v = await view();
    expect(v.records.map((r) => r.id)).not.toContain(ids.music);
    expect(v.records.map((r) => r.id)).not.toContain(cand.memory.id);
    expect(JSON.stringify(v)).not.toContain('Hindustani');
  });

  it('reading the view writes nothing; owner only', async () => {
    const { s, view } = await world();
    const counts = async () => JSON.stringify(await Promise.all(['memories', 'memory_versions', 'life_entities', 'life_entity_versions', 'audit_logs'].map((t) => s.db.first(`SELECT COUNT(*) AS n FROM ${t}`))));
    const before = await counts();
    await view();
    await view();
    expect(await counts()).toBe(before);
    expect((await s.app.request('/api/v1/evolution')).status).toBe(401);
    expect((await s.app.request('/api/v1/evolution', { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
  });

  it('produces no trait, label, diagnosis or summary: only records, values and fixed explanations', async () => {
    const { view } = await world();
    const v = await view();
    for (const r of v.records) expect(Object.keys(r).sort()).toEqual(['comparison', 'contradictions', 'excludedFromRetrieval', 'history', 'id', 'key', 'kind', 'label', 'note', 'source', 'status', 'unconfirmed']);
    const generated = v.records.map((r) => r.note).join(' ');
    expect(generated).not.toMatch(/\byou are\b|personality type|introvert|extrovert|disorder|tends to|always|never changes/i);
  });
});
