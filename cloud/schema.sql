CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    start_at INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS by_date ON events(start_at);
CREATE INDEX IF NOT EXISTS pending_reminders ON events(start_at)
    WHERE sent_at IS NULL AND email <> '';

CREATE TABLE IF NOT EXISTS preferences (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
