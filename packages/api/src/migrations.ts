import { packageSchema } from "@poppet/store";

export const webSchema = packageSchema("web_chat_migrations", {
  "1_submissions": [
    `CREATE TABLE web_chat_submissions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    ) STRICT`,
    "CREATE INDEX web_chat_session ON web_chat_submissions(session_id)",
  ],
  "2_session_removal": [
    `CREATE TRIGGER detach_web_chat_sessions BEFORE DELETE ON sessions
    BEGIN
      DELETE FROM web_chat_submissions WHERE session_id = OLD.id;
    END`,
  ],
  "3_api_tokens": [
    `CREATE TABLE api_tokens (
      name TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT`,
  ],
  "4_api_uploads": [
    `CREATE TABLE api_uploads (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      body BLOB,
      created_at INTEGER NOT NULL,
      submission_id TEXT
    ) STRICT`,
    "CREATE INDEX api_uploads_submission ON api_uploads(submission_id)",
    "CREATE INDEX api_uploads_created ON api_uploads(created_at)",
    `CREATE TRIGGER remove_api_uploads AFTER DELETE ON web_chat_submissions
    BEGIN
      DELETE FROM api_uploads WHERE submission_id = OLD.id;
    END`,
  ],
});
