import { sql } from 'kysely';
import type { DbDialect } from '../connect.ts';
import { bigintCol } from '../dialect.ts';
import type { MigrationDb } from './index.ts';

/**
 * The viewer tokens MCP runtimes refused because the viewer had not connected their outside
 * account yet (design 2026-12-29, §8.1), kept encrypted for the 10 minutes a connect link lasts,
 * so whichever replica the viewer comes back to can finish that link's flow with the very token
 * that started it. One row per person, server and flow; a few at most. Left out of backups.
 */
export async function up(db: MigrationDb, dialect: DbDialect): Promise<void> {
  const table = db.schema.createTable('mcp_pending_connects');
  await (dialect === 'sqlite' ? table.modifyEnd(sql`strict`) : table)
    .addColumn('user_id', 'text', (c) => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('server', 'text', (c) => c.notNull())
    .addColumn('flow', 'text', (c) => c.notNull())
    .addColumn('config', 'text', (c) => c.notNull())
    .addColumn('sealed_token', 'text', (c) => c.notNull())
    .addColumn('expires_at', bigintCol({ dialect }), (c) => c.notNull())
    .addPrimaryKeyConstraint('mcp_pending_connects_pkey', ['user_id', 'server', 'flow'])
    .execute();
  await db.schema
    .createIndex('mcp_pending_connects_expires_idx')
    .on('mcp_pending_connects')
    .column('expires_at')
    .execute();
}
