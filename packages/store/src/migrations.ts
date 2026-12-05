import { SqliteMigrator } from "@effect/sql-sqlite-bun";
import { Effect, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";

import { StoreError } from "#src/errors";
import { baseline } from "#src/migrations/0001_baseline";
import { sessionActiveRun } from "#src/migrations/0002_session_active_run";
import { attachments } from "#src/migrations/0003_attachments";
import { removeWorkload } from "#src/migrations/0004_remove_workload";
import { toolCallReview } from "#src/migrations/0005_tool_call_review";
import { sessionOrigin } from "#src/migrations/0006_session_origin";
import { approvals } from "#src/migrations/0007_approvals";
import { approvalRules } from "#src/migrations/0008_approval_rules";
import { sessionRemoval } from "#src/migrations/0009_session_removal";
import { decodeRow } from "#src/sql";

export interface PackageSchema {
  readonly table: string;
  readonly version: number;
  readonly loader: Migrator.Loader;
}

export const migrationStatements = (statements: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const statement of statements) {
      yield* sql.unsafe(statement);
    }
  });

export const packageSchema = (
  table: string,
  migrations: Record<string, ReadonlyArray<string>>,
): PackageSchema => {
  const keys = Object.keys(migrations);
  const ids = keys.map((key) => Number(/^(\d+)_.+$/u.exec(key)?.[1])).sort((a, b) => a - b);

  for (const [index, id] of ids.entries()) {
    if (id !== index + 1) {
      throw new Error(
        `${table}: expected migration ${index + 1}. Number migrations consecutively from 1.`,
      );
    }
  }

  return {
    table,
    version: ids.length,
    loader: Migrator.fromRecord(
      Object.fromEntries(
        Object.entries(migrations).map(([key, statements]) => [
          key,
          migrationStatements(statements),
        ]),
      ),
    ),
  };
};

export const storeSchema = packageSchema("effect_sql_migrations", {
  "1_baseline": baseline,
  "2_session_active_run": sessionActiveRun,
  "3_attachments": attachments,
  "4_remove_workload": removeWorkload,
  "5_tool_call_review": toolCallReview,
  "6_session_origin": sessionOrigin,
  "7_approvals": approvals,
  "8_approval_rules": approvalRules,
  "9_session_removal": sessionRemoval,
});

const migrationFailure = (message: string) => new StoreError({ reason: "migration", message });

export const migrate = (schema: PackageSchema) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const ledger = yield* sql`SELECT name FROM sqlite_master WHERE name = ${schema.table}`;

    if (ledger.length > 0) {
      const latest =
        yield* sql`SELECT COUNT(*) AS count, MIN(migration_id) AS first, MAX(migration_id) AS latest FROM ${sql(schema.table)}`.pipe(
          decodeRow(
            Schema.Struct({
              count: Schema.Int,
              first: Schema.NullOr(Schema.Int),
              latest: Schema.NullOr(Schema.Int),
            }),
          ),
        );

      if ((latest?.latest ?? 0) > schema.version) {
        return yield* migrationFailure(
          "The conversation database was created by a newer version of Poppet. Upgrade Poppet to open it.",
        );
      }

      if (latest && latest.count > 0 && (latest.first !== 1 || latest.count !== latest.latest)) {
        return yield* migrationFailure(`${schema.table} contains a gap in its migration IDs.`);
      }
    }

    yield* SqliteMigrator.run({ loader: schema.loader, table: schema.table });
  }).pipe(
    Effect.catchDefect((defect) => Effect.fail(defect)),
    Effect.mapError((error) =>
      error instanceof StoreError
        ? error
        : migrationFailure(
            "Conversation database migration failed. No pending migrations were committed.",
          ),
    ),
  );
