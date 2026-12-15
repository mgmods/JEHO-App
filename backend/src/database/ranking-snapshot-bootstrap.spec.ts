import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureRankingSnapshotStorage } from './ranking-snapshot-bootstrap';

function fakeRunner(indexDefinition: string) {
  const statements: string[] = [];
  return {
    statements,
    runner: {
      query: async (sql: string) => {
        statements.push(sql);
        if (sql.includes('to_regclass')) return [{ table_exists: true }];
        if (sql.includes('AS index_ready')) {
          return [{
            index_ready: true,
            index_name_exists: true,
            index_definition: indexDefinition,
          }];
        }
        return [];
      },
    } as any,
  };
}

test('ranking bootstrap does not trust a valid unique index with the wrong conflict-key definition', async () => {
  const fake = fakeRunner(
    'CREATE UNIQUE INDEX uq_ranking_snapshot_scope_target ON jeho_own.ranking_snapshots USING btree (id)',
  );
  await ensureRankingSnapshotStorage(fake.runner);
  assert.equal(
    fake.statements.some((sql) => /CREATE UNIQUE INDEX/i.test(sql)),
    false,
    'startup must not try to replace an unexpected reserved index',
  );
  assert.equal(
    fake.statements.some((sql) => /DROP INDEX/i.test(sql)),
    false,
    'startup must leave the existing index untouched for explicit repair',
  );
});

test('ranking bootstrap accepts only the exact expected unique conflict-key index', async () => {
  const fake = fakeRunner(
    'CREATE UNIQUE INDEX uq_ranking_snapshot_scope_target ON jeho_own.ranking_snapshots USING btree (period, category, "periodKey", "targetId")',
  );
  await ensureRankingSnapshotStorage(fake.runner);
  assert.equal(
    fake.statements.some((sql) => /CREATE UNIQUE INDEX/i.test(sql)),
    false,
  );
});
