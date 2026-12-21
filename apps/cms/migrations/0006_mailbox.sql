-- Campaign scheduling and the mailbox of the newsletter address (infolettre@). The Worker also creates these on first
-- use (src/content/newsletter.ts, src/content/inbox.ts), since Workers Builds deploys without applying migrations.

CREATE TABLE IF NOT EXISTS newsletter_campaign_jobs (
    campaign_id INTEGER PRIMARY KEY REFERENCES newsletter_campaigns (id) ON DELETE CASCADE,
    scheduled_at TEXT,
    lock_until TEXT);

CREATE INDEX IF NOT EXISTS newsletter_campaign_jobs_due ON newsletter_campaign_jobs (scheduled_at);

CREATE TABLE IF NOT EXISTS mail_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL DEFAULT '',
    contact_email TEXT NOT NULL COLLATE NOCASE,
    contact_name TEXT NOT NULL DEFAULT '',
    folder TEXT NOT NULL DEFAULT 'inbox' CHECK (folder IN ('inbox', 'archive', 'trash')),
    starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
    last_message_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));

CREATE INDEX IF NOT EXISTS mail_threads_folder ON mail_threads (folder, last_message_at);

CREATE INDEX IF NOT EXISTS mail_threads_contact ON mail_threads (contact_email, last_message_at);

CREATE TABLE IF NOT EXISTS mail_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    status TEXT NOT NULL CHECK (status IN ('received', 'scheduled', 'sending', 'sent', 'failed')),
    message_id TEXT,
    in_reply_to TEXT,
    refs TEXT NOT NULL DEFAULT '',
    from_email TEXT NOT NULL,
    from_name TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    to_email TEXT NOT NULL,
    to_name TEXT NOT NULL DEFAULT '',
    cc TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    text_body TEXT NOT NULL DEFAULT '',
    html_body TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    raw_key TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    send_at TEXT,
    sent_at TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));

CREATE INDEX IF NOT EXISTS mail_messages_thread ON mail_messages (thread_id, created_at);

CREATE INDEX IF NOT EXISTS mail_messages_message_id ON mail_messages (message_id);

CREATE INDEX IF NOT EXISTS mail_messages_due ON mail_messages (status, send_at);

CREATE TABLE IF NOT EXISTS mail_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_id TEXT,
    inline INTEGER NOT NULL DEFAULT 0 CHECK (inline IN (0, 1)),
    r2_key TEXT NOT NULL UNIQUE);

CREATE INDEX IF NOT EXISTS mail_attachments_message ON mail_attachments (message_id);
