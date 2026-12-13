import { describe, expect, it } from 'vitest';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import { MIGRATIONS_DIR } from './helpers';

const EXPECTED_TABLES = [
  'action_approvals', 'action_executions', 'action_requests', 'actions', 'ai_usage', 'attachments', 'audit_chain_head', 'audit_logs', 'auth_throttle', 'content_key_hierarchy', 'content_key_server_copies', 'content_key_versions', 'conversations', 'emergency_switches', 'encryption_backfill_progress', 'encryption_commitment', 'encryption_state', 'exchange_requests', 'family_members', 'family_sessions', 'goal_reviews', 'instruction_revisions', 'integration_connections', 'integration_mock_credentials', 'integration_records', 'library_items', 'library_versions', 'life_entities', 'life_entity_versions', 'life_links', 'memories', 'memory_versions',
  'messages', 'notification_preferences', 'notifications', 'operator_sandbox_items', 'owner_binding', 'owner_permissions', 'owner_reminder_versions', 'owner_reminders', 'permissions', 'personality_settings', 'proactive_events', 'proactive_runs', 'projects', 'recovery_batches', 'recovery_codes', 'reminder_deliveries',
  'sessions', 'tasks', 'trusted_devices', 'user_preferences', 'users',
];
const MIGRATION_FILES = ['0001_initial.sql', '0002_assistant_instructions.sql', '0003_ai_usage.sql', '0004_auth_core.sql', '0005_sessions.sql', '0006_session_absolute_cap.sql', '0007_session_lineage.sql', '0008_devices_recovery.sql', '0009_ownership.sql', '0010_audit_chain.sql', '0011_permissions_actions.sql', '0012_emergency_switches.sql', '0013_conversation_sync.sql', '0014_memory_vault.sql', '0015_life_graph.sql', '0016_integrations_notifications.sql', '0017_digital_operator.sql', '0018_content_keys.sql', '0019_recovery_key_generation.sql', '0020_encrypted_storage_foundation.sql', '0021_dual_write_enforcement.sql', '0022_keyed_hash_enforcement.sql', '0023_keyed_identity_stage_a.sql', '0024_purge_ready_rebuild.sql', '0025_committed_keyed_request_hash.sql', '0026_family_sharing.sql', '0027_family_accounts.sql', '0028_knowledge_library.sql', '0029_integration_health.sql', '0030_library_original_files.sql', '0031_goal_reviews.sql', '0032_library_images.sql', '0033_proactive.sql', '0034_owner_reminders.sql', '0035_owner_reminder_erasure.sql'];

describe('migrations', () => {
  it('create every table and are idempotent', async () => {
    const db = SqliteDatabase.open(':memory:');
    const first = migrateSqlite(db, MIGRATIONS_DIR);
    expect(first.applied).toEqual(MIGRATION_FILES);
    const second = migrateSqlite(db, MIGRATIONS_DIR);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(MIGRATION_FILES);

    const rows = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    expect(rows.map((r) => r.name)).toEqual(EXPECTED_TABLES);
  });
});

describe('SqliteDatabase', () => {
  async function fresh() {
    const db = SqliteDatabase.open(':memory:');
    migrateSqlite(db, MIGRATIONS_DIR);
    return db;
  }

  it('answers ping and parameterised queries', async () => {
    const db = await fresh();
    await expect(db.ping()).resolves.toBeUndefined();
    const { changes } = await db.run(
      'INSERT INTO users (id, email, display_name, password_hash) VALUES (?, ?, ?, ?)',
      ['u1', 'a@b.test', 'A', 'h'],
    );
    expect(changes).toBe(1);
    expect(await db.first<{ email: string }>('SELECT email FROM users WHERE id = ?', ['u1'])).toEqual(
      expect.objectContaining({ email: 'a@b.test' }),
    );
    expect(await db.first('SELECT * FROM users WHERE id = ?', ['missing'])).toBeNull();
  });

  it('enforces foreign keys', async () => {
    const db = await fresh();
    await expect(db.run("INSERT INTO conversations (id, user_id) VALUES ('c', 'nope')")).rejects.toThrow(/FOREIGN KEY/i);
    // F2.4: a message naming no owner (or a conversation that is not its owner's) is refused before the key check.
    await expect(
      db.run("INSERT INTO messages (id, conversation_id, role, content) VALUES ('m', 'nope', 'user', 'hi')"),
    ).rejects.toThrow(/owner_mismatch/);
  });

  it('rolls back a failed batch entirely', async () => {
    const db = await fresh();
    await expect(
      db.batch([
        { sql: 'INSERT INTO users (id, email, display_name, password_hash) VALUES (?, ?, ?, ?)', params: ['u1', 'a@b.test', 'A', 'h'] },
        { sql: 'INSERT INTO users (id, email, display_name, password_hash) VALUES (?, ?, ?, ?)', params: ['u2', 'a@b.test', 'B', 'h'] },
      ]),
    ).rejects.toThrow(/UNIQUE/i);
    expect(await db.all('SELECT id FROM users')).toHaveLength(0);
  });
});
