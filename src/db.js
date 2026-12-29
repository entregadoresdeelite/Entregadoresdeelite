// Banco: SQLite embutido do Node (node:sqlite) — zero dependências, arquivo único,
// WAL ligado. É a escolha mais simples e robusta pra hospedar depois (VPS/Railway/Fly
// com volume). Se um dia o volume exigir, as tabelas migram pra PostgreSQL sem mudar
// as regras: todo acesso passa por este módulo.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_CONFIG = {
  // Preços (centavos) — IDEIA.md / regras do Edu
  premiumBaseCents: 2500, premiumIncludedKm: 5, premiumPerKmCents: 300, premiumOperatorPct: 70,
  lojaBaseCents: 1500, lojaIncludedKm: 3, lojaPerKmCents: 250, lojaOperatorPct: 60, operatorMinCents: 800,
  stopFeeCents: 600,
  // Espera: tolerância e taxa
  pickupToleranceMin: 2, customerToleranceMin: 5, waitPerMinCents: 100, waitOperatorPct: 70,
  // Oferta / escadinha / pausa "Fora de operação"
  offerSeconds: 10, dedicatedRoundMinutes: 10,
  pauseAfterRefusals: 5, pauseMinutesStage1: 10, pauseMinutesStage2: 15,
  // Faturamento: cliente débito segunda 12:00 (configurável), juros 10%/dia compostos
  billingDueWeekday: 1, billingDueHour: 12, lateInterestPctPerDay: 10,
  trackingValidHoursAfterDelivery: 1,
};

const SCHEMA = `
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
CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','aprovado','recusado')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_password_resets_status ON password_reset_requests(status, created_at DESC);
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
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // Migração de bancos criados antes da redefinição de senha (v1.83).
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('must_change_password')) {
    db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  }
  const row = db.prepare('SELECT data FROM config WHERE id = 1').get();
  if (!row) {
    db.prepare('INSERT INTO config (id, data) VALUES (1, ?)').run(JSON.stringify(DEFAULT_CONFIG));
  }
  return db;
}

export function getConfig(db) {
  const row = db.prepare('SELECT data FROM config WHERE id = 1').get();
  return { ...DEFAULT_CONFIG, ...JSON.parse(row.data) };
}
export function setConfig(db, patch) {
  const next = { ...getConfig(db), ...patch };
  db.prepare('UPDATE config SET data = ? WHERE id = 1').run(JSON.stringify(next));
  return next;
}

// Transação simples: ou grava tudo, ou nada (dinheiro/score nunca ficam pela metade).
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
