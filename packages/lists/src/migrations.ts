import { packageSchema } from "@poppet/store";

export const listsSchema = packageSchema("lists_migrations", {
  "1_lists": [
    `CREATE TABLE lists (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, archived_at INTEGER)`,
    `INSERT INTO lists (id,name) VALUES (1,'Inbox')`,
    `CREATE TABLE list_items (
      id INTEGER PRIMARY KEY, list_id INTEGER NOT NULL REFERENCES lists(id),
      title TEXT NOT NULL, notes TEXT, due TEXT, priority TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', version INTEGER NOT NULL DEFAULT 1,
      completed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    "CREATE INDEX list_items_list ON list_items(list_id,id)",
  ],
  "2_reminders": [
    `CREATE TABLE list_reminders (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES list_items(id),
      at INTEGER NOT NULL, destination TEXT, delivery_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL DEFAULT 'pending'
    ) STRICT`,
    "CREATE INDEX reminders_by_item ON list_reminders(item_id,id)",
    "CREATE INDEX reminders_due ON list_reminders(state,at)",
    `CREATE TRIGGER cancel_item_reminders AFTER UPDATE OF status ON list_items
    WHEN NEW.status != 'open' BEGIN
      UPDATE list_reminders SET state='cancelled' WHERE item_id=NEW.id AND state IN ('pending','queued');
    END`,
    `CREATE TRIGGER cancel_archived_reminders AFTER UPDATE OF archived_at ON lists
    WHEN NEW.archived_at IS NOT NULL BEGIN
      UPDATE list_reminders SET state='cancelled' WHERE state IN ('pending','queued')
        AND item_id IN (SELECT id FROM list_items WHERE list_id=NEW.id);
    END`,
  ],
  "3_follow_ups": [
    "ALTER TABLE list_items ADD COLUMN waiting_for TEXT",
    "ALTER TABLE list_reminders ADD COLUMN item_version INTEGER",
    "DROP TRIGGER cancel_item_reminders",
    `CREATE TRIGGER cancel_item_reminders AFTER UPDATE OF status ON list_items
    WHEN NEW.status IN ('done','cancelled') BEGIN
      UPDATE list_reminders SET state='cancelled' WHERE item_id=NEW.id AND state IN ('pending','queued');
    END`,
  ],
});
