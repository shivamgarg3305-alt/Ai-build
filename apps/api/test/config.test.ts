import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/env';
import { ConfigError } from '../src/errors';
import { DEVICE_SECRET, AUDIT_SECRET, SECRET, THROTTLE_SECRET } from './helpers';

// Every non-test environment needs explicit throttle keys (F2.1), exactly like a real development .env.
const KEYS = { SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}` };

describe('loadConfig', () => {
  it('applies secure defaults', () => {
    const config = loadConfig(KEYS);
    expect(config).toMatchObject({
      env: 'development',
      host: '127.0.0.1',
      port: 8787,
      appOrigin: 'http://localhost:5173',
      webDistDir: undefined,
      session: { absoluteMs: 30 * 24 * 3_600_000, idleMs: 7 * 24 * 3_600_000, reauthMs: 10 * 60_000, touchIntervalMs: 60_000 },
    });
  });

  it('parses overrides; CORS no longer exists (F2.2 one-origin), so CORS_ORIGINS has no effect', () => {
    const config = loadConfig({ ...KEYS, API_PORT: '9000', CORS_ORIGINS: 'https://a.test, https://b.test' });
    expect(config.port).toBe(9000);
    expect(JSON.stringify(config)).not.toContain('a.test');
  });

  it('caps the absolute session lifetime at 30 days (shorter is allowed)', () => {
    expect(loadConfig({ ...KEYS, SESSION_TTL_HOURS: '24' }).session.absoluteMs).toBe(24 * 3_600_000);
    expect(loadConfig({ ...KEYS, SESSION_TTL_HOURS: '720' }).session.absoluteMs).toBe(720 * 3_600_000);
    expect(() => loadConfig({ ...KEYS, SESSION_TTL_HOURS: '721' })).toThrow(/SESSION_TTL_HOURS/);
    expect(() => loadConfig({ ...KEYS, SESSION_TTL_HOURS: '2160' })).toThrow(/SESSION_TTL_HOURS/);
  });

  it('validates APP_ORIGIN: an exact origin, https in production, required in production', () => {
    const prod = { ...KEYS, NODE_ENV: 'production' };
    expect(() => loadConfig(prod)).toThrow(/APP_ORIGIN: required in production/);
    expect(loadConfig({ ...prod, APP_ORIGIN: 'https://pappu.example.test' }).appOrigin).toBe('https://pappu.example.test');
    expect(() => loadConfig({ ...prod, APP_ORIGIN: 'http://localhost:8787' })).toThrow(/APP_ORIGIN: must be https/);
    expect(() => loadConfig({ ...prod, APP_ORIGIN: 'http://pappu.example.test' })).toThrow(/APP_ORIGIN/);
    for (const bad of ['https://pappu.example.test/', 'https://pappu.example.test/app', 'https://pappu.example.test?x=1', '*', 'null', 'pappu.example.test']) {
      expect(() => loadConfig({ ...prod, APP_ORIGIN: bad }), bad).toThrow(/APP_ORIGIN/);
    }
    // Outside production, plain http is accepted only for a loopback host.
    expect(loadConfig({ ...KEYS, APP_ORIGIN: 'http://localhost:8787' }).appOrigin).toBe('http://localhost:8787');
    expect(loadConfig({ ...KEYS, APP_ORIGIN: 'http://127.0.0.1:4173' }).appOrigin).toBe('http://127.0.0.1:4173');
    expect(() => loadConfig({ ...KEYS, APP_ORIGIN: 'http://pappu.example.test' })).toThrow(/APP_ORIGIN/);
  });

  it('ignores non-string values such as platform bindings', () => {
    expect(() => loadConfig({ ...KEYS, DB: { prepare() {} } })).not.toThrow();
  });

  it('requires SESSION_SECRET', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/SESSION_SECRET/);
  });

  it('never echoes secret values in errors', () => {
    try {
      loadConfig({ SESSION_SECRET: 'abc123' });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('SESSION_SECRET');
      expect((error as Error).message).not.toContain('abc123');
    }
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ ...KEYS, API_PORT: '70000' })).toThrow(/API_PORT/);
  });
});
