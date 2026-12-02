index chat_followups_receipt: CREATE INDEX chat_followups_receipt ON chat_followups(kind, owner_id, thread_id, send_id)
index conversation_people_person: CREATE INDEX conversation_people_person ON conversation_people(person, role, at)
index conversation_people_starter: CREATE UNIQUE INDEX conversation_people_starter ON conversation_people(thread_id) WHERE role = 'starter'
index messages_cards_at: CREATE INDEX messages_cards_at ON messages(kind, at) WHERE kind IN ('secret', 'signin', 'connector')
index messages_failed_at: CREATE INDEX messages_failed_at ON messages(at) WHERE kind = 'activity' AND instr(json, '"ok":false') > 0
index messages_thread: CREATE INDEX messages_thread ON messages(thread_id)
index messages_thread_at: CREATE INDEX messages_thread_at ON messages(thread_id, at)
index messages_work_at: CREATE INDEX messages_work_at ON messages(kind, at) WHERE kind IN ('activity', 'digest', 'options')
index notification_log_at: CREATE INDEX notification_log_at ON notification_log(at)
index sqlite_autoindex_chat_followups_1: 
index sqlite_autoindex_command_receipts_1: 
index sqlite_autoindex_conversation_people_1: 
index sqlite_autoindex_memory_files_1: 
index sqlite_autoindex_messages_1: 
index sqlite_autoindex_notification_log_1: 
index sqlite_autoindex_privacy_meta_1: 
index sqlite_autoindex_thread_state_1: 
table chat_followups: CREATE TABLE chat_followups (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      send_id TEXT,
      status TEXT NOT NULL,
      payload TEXT NOT NULL
    )
table command_receipts: CREATE TABLE command_receipts (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      at INTEGER NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    )
table conversation_people: CREATE TABLE conversation_people (
    thread_id  TEXT    NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 128),
    person     TEXT    NOT NULL CHECK (person GLOB 'p_*' AND length(person) = 24),
    role       TEXT    NOT NULL CHECK (role IN ('starter', 'reader')),
    at         INTEGER NOT NULL,
    shared_at  INTEGER,
    added_by   TEXT,
    PRIMARY KEY (thread_id, person),
    CHECK (role = 'starter' OR shared_at IS NULL),
    CHECK (role = 'reader' OR added_by IS NULL)
  )
table memory_files: CREATE TABLE memory_files (
      bot_id TEXT NOT NULL,
      path TEXT NOT NULL,
      text TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      bytes INTEGER NOT NULL, search_text TEXT,
      PRIMARY KEY (bot_id, path)
    )
table memory_fts: CREATE VIRTUAL TABLE memory_fts USING fts5(
      text, content='memory_search', content_rowid='rid', tokenize='unicode61'
    )
table memory_fts_config: CREATE TABLE 'memory_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID
table memory_fts_data: CREATE TABLE 'memory_fts_data'(id INTEGER PRIMARY KEY, block BLOB)
table memory_fts_docsize: CREATE TABLE 'memory_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)
table memory_fts_idx: CREATE TABLE 'memory_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID
table messages: CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL, search_text TEXT,
      PRIMARY KEY (thread_id, id)
    )
table messages_fts: CREATE VIRTUAL TABLE messages_fts USING fts5(
      text, content='messages_search', content_rowid='rid', tokenize='unicode61'
    )
table messages_fts_config: CREATE TABLE 'messages_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID
table messages_fts_data: CREATE TABLE 'messages_fts_data'(id INTEGER PRIMARY KEY, block BLOB)
table messages_fts_docsize: CREATE TABLE 'messages_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)
table messages_fts_idx: CREATE TABLE 'messages_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID
table notification_log: CREATE TABLE notification_log (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      group_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      avatar_url TEXT,
      read INTEGER NOT NULL DEFAULT 0
    , for_person TEXT, read_by TEXT)
table privacy_meta: CREATE TABLE privacy_meta (
    key TEXT PRIMARY KEY CHECK (key IN ('starters_imported')),
    at  INTEGER NOT NULL
  )
table thread_state: CREATE TABLE thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    )
trigger memory_fts_ad: CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory_files BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.search_text, old.text));
    END
trigger memory_fts_ai: CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory_files BEGIN
      INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, coalesce(new.search_text, new.text));
    END
trigger memory_fts_au: CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory_files BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.search_text, old.text));
      INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, coalesce(new.search_text, new.text));
    END
trigger messages_fts_ad: CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.search_text, old.text));
    END
trigger messages_fts_ai: CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, coalesce(new.search_text, new.text));
    END
trigger messages_fts_au: CREATE TRIGGER messages_fts_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.search_text, old.text));
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, coalesce(new.search_text, new.text));
    END
view memory_search: CREATE VIEW memory_search AS SELECT rowid AS rid, coalesce(search_text, text) AS text FROM memory_files
view messages_search: CREATE VIEW messages_search AS SELECT rowid AS rid, coalesce(search_text, text) AS text FROM messages
