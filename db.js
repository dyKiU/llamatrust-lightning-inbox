const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'inboxes.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS inboxes (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    invoice TEXT,
    payment_hash TEXT,
    paid INTEGER DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inbox_id TEXT NOT NULL,
    from_address TEXT,
    subject TEXT,
    body TEXT,
    received_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (inbox_id) REFERENCES inboxes(id)
  );
`);

module.exports = db;
