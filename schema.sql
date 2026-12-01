-- DemoFlow Schema for Neon PostgreSQL
-- Run this once in your Neon SQL editor

-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── USERS ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email        TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name    TEXT,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ── ORGANIZATIONS ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS organizations (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   TEXT NOT NULL,
  slug                   TEXT UNIQUE NOT NULL,
  plan                   TEXT NOT NULL DEFAULT 'trial' CHECK (plan IN ('trial','starter','pro','enterprise','inactive')),
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  stripe_status          TEXT,
  trial_ends_at          TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '14 days'),
  seats                  INT DEFAULT 3,
  created_at             TIMESTAMPTZ DEFAULT NOW()
);

-- ── MEMBERSHIPS (user → org) ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memberships (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, org_id)
);

-- ── BOARDS ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS boards (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by       UUID NOT NULL REFERENCES users(id),
  title            TEXT NOT NULL,
  demo_package     TEXT,
  prospect_org     TEXT,
  prospect_color   TEXT DEFAULT '#6C63FF',
  video_ids        INT[] DEFAULT '{}',
  share_token      TEXT UNIQUE NOT NULL DEFAULT encode(gen_random_bytes(16), 'hex'),
  views            INT DEFAULT 0,
  status           TEXT DEFAULT 'active',
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  last_activity_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── RECIPIENTS ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS recipients (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id           UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  email              TEXT NOT NULL,
  role               TEXT,
  confirmed_identity BOOLEAN DEFAULT FALSE,
  last_seen_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ DEFAULT NOW()
);

-- ── VIDEO EVENTS ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS video_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id     UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  recipient_id UUID REFERENCES recipients(id) ON DELETE SET NULL,
  video_id     INT NOT NULL,
  event_type   TEXT NOT NULL CHECK (event_type IN ('play','pause','complete','seek','replay')),
  pct_watched  INT DEFAULT 0,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ── INTERESTS ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS interests (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id UUID NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
  topic        TEXT NOT NULL,
  signal       TEXT DEFAULT 'green' CHECK (signal IN ('green','yellow','red')),
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(recipient_id, topic)
);

-- ── SHARES (viral) ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS shares (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id              UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  shared_by_recipient_id UUID REFERENCES recipients(id) ON DELETE SET NULL,
  shared_to_email       TEXT,
  created_at            TIMESTAMPTZ DEFAULT NOW()
);

-- ── INDEXES ────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_boards_org_id ON boards(org_id);
CREATE INDEX IF NOT EXISTS idx_boards_share_token ON boards(share_token);
CREATE INDEX IF NOT EXISTS idx_boards_last_activity ON boards(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_recipients_board_id ON recipients(board_id);
CREATE INDEX IF NOT EXISTS idx_recipients_email ON recipients(email);
CREATE INDEX IF NOT EXISTS idx_video_events_board_id ON video_events(board_id);
CREATE INDEX IF NOT EXISTS idx_video_events_recipient_id ON video_events(recipient_id);
CREATE INDEX IF NOT EXISTS idx_memberships_user_id ON memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org_id ON memberships(org_id);

-- ── DEAL ROOMS ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS deal_rooms (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by      UUID NOT NULL REFERENCES users(id),
  board_id        UUID REFERENCES boards(id) ON DELETE SET NULL,
  title           TEXT NOT NULL,
  prospect_org    TEXT NOT NULL,
  champion_name   TEXT,
  champion_email  TEXT,
  champion_role   TEXT,
  deal_value      TEXT,
  close_date      DATE,
  share_token     TEXT UNIQUE NOT NULL DEFAULT encode(gen_random_bytes(16), 'hex'),
  accent_color    TEXT DEFAULT '#2563EB',
  status          TEXT DEFAULT 'active' CHECK (status IN ('active','won','lost')),
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ── SOCIAL PROOF LIBRARY ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS social_proof (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('case_study','testimonial','stat','review')),
  title       TEXT NOT NULL,
  content     TEXT,
  company     TEXT,
  author_name TEXT,
  author_role TEXT,
  metric      TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ── ROOM PROOF (many-to-many rooms ↔ proof) ────────────────────────────────
CREATE TABLE IF NOT EXISTS room_proof (
  id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id  UUID NOT NULL REFERENCES deal_rooms(id) ON DELETE CASCADE,
  proof_id UUID NOT NULL REFERENCES social_proof(id) ON DELETE CASCADE,
  sort_order INT DEFAULT 0,
  UNIQUE(room_id, proof_id)
);

-- ── BUSINESS CASE ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS business_case (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id              UUID NOT NULL UNIQUE REFERENCES deal_rooms(id) ON DELETE CASCADE,
  team_size            INT,
  demos_per_month      INT,
  current_close_rate   NUMERIC,
  target_close_rate    NUMERIC,
  avg_deal_value       NUMERIC,
  time_per_demo_hours  NUMERIC,
  hourly_rate          NUMERIC DEFAULT 75,
  notes                TEXT,
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);

-- ── MUTUAL ACTION PLAN ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS action_plan_items (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id      UUID NOT NULL REFERENCES deal_rooms(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  owner        TEXT DEFAULT 'rep' CHECK (owner IN ('rep','champion','both')),
  due_date     DATE,
  completed    BOOLEAN DEFAULT FALSE,
  completed_at TIMESTAMPTZ,
  sort_order   INT DEFAULT 0,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ── ROOM STAKEHOLDERS ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS room_stakeholders (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id     UUID NOT NULL REFERENCES deal_rooms(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  email       TEXT,
  role        TEXT,
  status      TEXT DEFAULT 'pending' CHECK (status IN ('pending','viewed','approved','concerned')),
  last_seen_at TIMESTAMPTZ,
  notes       TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ── ROOM VIEWS ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS room_views (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id       UUID NOT NULL REFERENCES deal_rooms(id) ON DELETE CASCADE,
  viewer_email  TEXT,
  viewer_name   TEXT,
  section       TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deal_rooms_org_id ON deal_rooms(org_id);
CREATE INDEX IF NOT EXISTS idx_deal_rooms_share_token ON deal_rooms(share_token);
CREATE INDEX IF NOT EXISTS idx_action_plan_room_id ON action_plan_items(room_id);
CREATE INDEX IF NOT EXISTS idx_room_stakeholders_room_id ON room_stakeholders(room_id);
CREATE INDEX IF NOT EXISTS idx_social_proof_org_id ON social_proof(org_id);

-- ── BOARD SUMMARY VIEW ─────────────────────────────────────────────────────
CREATE OR REPLACE VIEW board_summary AS
SELECT
  b.*,
  COUNT(DISTINCT r.id)::INT          AS recipient_count,
  COUNT(DISTINCT s.id)::INT          AS share_count,
  MAX(r.last_seen_at)                AS last_seen_at
FROM boards b
LEFT JOIN recipients r ON r.board_id = b.id
LEFT JOIN shares s     ON s.board_id = b.id
GROUP BY b.id;
