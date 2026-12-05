export const sessionRemoval: ReadonlyArray<string> = [
  `CREATE TRIGGER remove_store_runs BEFORE DELETE ON runs
  BEGIN
    DELETE FROM session_search WHERE rowid IN (SELECT id FROM messages WHERE run_id = OLD.id);
    DELETE FROM approvals WHERE run_id = OLD.id;
    DELETE FROM tool_calls WHERE run_id = OLD.id;
    DELETE FROM messages WHERE run_id = OLD.id;
  END`,

  `CREATE TRIGGER remove_store_sessions BEFORE DELETE ON sessions
  BEGIN
    DELETE FROM runs WHERE session_id = OLD.id;
    DELETE FROM session_search WHERE rowid IN (SELECT id FROM messages WHERE session_id = OLD.id);
    DELETE FROM messages WHERE session_id = OLD.id;
    DELETE FROM attachments WHERE session_id = OLD.id;
  END`,
];
