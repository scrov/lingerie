-- Infolettre (newsletter): subscribers, campaigns and per-recipient send status (admin › Infolettre).
-- IF NOT EXISTS everywhere: the Worker also creates these tables on first use (src/content/newsletter.ts),
-- because Workers Builds deploys without applying migrations.

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT    NOT NULL UNIQUE COLLATE NOCASE CHECK (length(email) BETWEEN 3 AND 254),
  name        TEXT    NOT NULL DEFAULT '' CHECK (length(name) <= 200),
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'subscribed', 'unsubscribed', 'bounced')),
  source      TEXT    NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'admin', 'import')),
  token       TEXT    NOT NULL UNIQUE,
  consent_at  TEXT,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS newsletter_subscribers_status ON newsletter_subscribers (status);

CREATE TABLE IF NOT EXISTS newsletter_campaigns (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subject     TEXT    NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  body        TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent')),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sent_at     TEXT
);

CREATE TABLE IF NOT EXISTS newsletter_deliveries (
  campaign_id   INTEGER NOT NULL REFERENCES newsletter_campaigns (id) ON DELETE CASCADE,
  subscriber_id INTEGER NOT NULL REFERENCES newsletter_subscribers (id) ON DELETE CASCADE,
  status        TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  error         TEXT,
  sent_at       TEXT,
  PRIMARY KEY (campaign_id, subscriber_id)
);
CREATE INDEX IF NOT EXISTS newsletter_deliveries_queue ON newsletter_deliveries (campaign_id, status);
