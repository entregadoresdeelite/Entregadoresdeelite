-- Entregadores de Elite — schema real (SQLite, node:sqlite). Fonte: src/db.js
CREATE TABLE IF NOT EXISTS config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cnpj TEXT,
  address TEXT,
  lat REAL, lng REAL,
  score REAL NOT NULL DEFAULT 850,
  billing_cycle TEXT NOT NULL DEFAULT 'semanal',
  late_payments INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin','cliente','operador')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','aprovado','bloqueado')),
  company_id TEXT REFERENCES companies(id),
  vehicle TEXT CHECK (vehicle IN ('moto','bike','v8','scooter_eletrico')),
  plate TEXT UNIQUE,
  cpf TEXT UNIQUE,
  phone TEXT UNIQUE,
  score REAL NOT NULL DEFAULT 700,
  online INTEGER NOT NULL DEFAULT 0,
  lat REAL, lng REAL,
  paused_until TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  pause_stage INTEGER NOT NULL DEFAULT 0,
  refuse_streak INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  company_id TEXT NOT NULL REFERENCES companies(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  operator_id TEXT REFERENCES users(id),
  category TEXT NOT NULL CHECK (category IN ('premium','loja')),
  urgent INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'procurando',
  pickup_address TEXT NOT NULL, pickup_lat REAL, pickup_lng REAL,
  dropoff_address TEXT NOT NULL, dropoff_lat REAL, dropoff_lng REAL,
  stops TEXT NOT NULL DEFAULT '[]',
  km REAL NOT NULL,
  obs TEXT,
  price_cents INTEGER NOT NULL,
  operator_cents INTEGER NOT NULL,
  app_cents INTEGER NOT NULL,
  wait_cents INTEGER NOT NULL DEFAULT 0,
  wait_operator_cents INTEGER NOT NULL DEFAULT 0,
  wait_app_cents INTEGER NOT NULL DEFAULT 0,
  deadline_at TEXT,
  dispatch_round INTEGER NOT NULL DEFAULT 1,
  dispatch_band_idx INTEGER NOT NULL DEFAULT 0,
  dispatch_phase TEXT NOT NULL DEFAULT 'individual',
  dispatch_cursor INTEGER NOT NULL DEFAULT 0,
  invoice_id TEXT,
  created_at TEXT NOT NULL,
  accepted_at TEXT, arrived_pickup_at TEXT, picked_up_at TEXT,
  arrived_customer_at TEXT, delivered_at TEXT, cancelled_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  operator_id TEXT NOT NULL REFERENCES users(id),
  band TEXT NOT NULL,
  round INTEGER NOT NULL,
  phase TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativa',
  offered_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  responded_at TEXT
);
CREATE TABLE IF NOT EXISTS proofs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  operator_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('foto','assinatura')),
  receiver_name TEXT,
  receiver_document TEXT,
  file_hash TEXT,
  file_size INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ratings (
  id TEXT PRIMARY KEY,
  mission_id TEXT REFERENCES missions(id),
  dedicated_id TEXT,
  rater_id TEXT NOT NULL REFERENCES users(id),
  target_type TEXT NOT NULL CHECK (target_type IN ('operador','empresa')),
  target_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  reasons TEXT NOT NULL,
  comment TEXT,
  visible_at TEXT NOT NULL,
  seen_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, rater_id)
);
CREATE TABLE IF NOT EXISTS score_moves (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('operador','empresa')),
  subject_id TEXT NOT NULL,
  delta REAL NOT NULL,
  balance_after REAL NOT NULL,
  reason TEXT NOT NULL,
  mission_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dedicated (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  operator_id TEXT REFERENCES users(id),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aberta',
  price_cents INTEGER NOT NULL,
  operator_cents INTEGER NOT NULL,
  dispatch_band_idx INTEGER NOT NULL DEFAULT 0,
  band_started_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS support_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  mission_id TEXT,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','fechada')),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  purge_after TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES support_threads(id),
  mission_id TEXT REFERENCES missions(id),
  sender_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'texto' CHECK (kind IN ('texto','audio','foto','localizacao')),
  body TEXT,
  attachment_hash TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  interest_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','paga','atrasada')),
  due_at TEXT NOT NULL,
  paid_at TEXT,
  late_days_applied INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_moves (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  mission_id TEXT,
  dedicated_id TEXT,
  amount_cents INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payout_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL REFERENCES users(id),
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','pago')),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS tracking_tokens (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS occurrences (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('operador','empresa')),
  subject_id TEXT NOT NULL,
  reporter_id TEXT REFERENCES users(id),
  description TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- Registro organizado de TUDO (eventos com horário e motivo) — dossiê e base pra IA depois.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  actor_id TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  reason TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
CREATE INDEX IF NOT EXISTS idx_missions_company ON missions(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_missions_operator ON missions(operator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_offers_operator ON offers(operator_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_mission ON offers(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_events_entity ON events(entity_type, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, created_at);
CREATE INDEX IF NOT EXISTS idx_score_moves_subject ON score_moves(subject_type, subject_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_user ON wallet_moves(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_mission ON messages(mission_id, created_at);

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','aprovado','recusado')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_password_resets_status ON password_reset_requests(status, created_at DESC);
