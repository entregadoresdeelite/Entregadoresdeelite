// Utilidades puras: erros, ids, tempo, validação. Sem estado, sem banco.
import { randomUUID, randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const badRequest = (m) => new ApiError(400, 'bad_request', m);
export const unauthorized = (m = 'Não autenticado') => new ApiError(401, 'unauthorized', m);
export const forbidden = (m = 'Sem permissão') => new ApiError(403, 'forbidden', m);
export const notFound = (m = 'Não encontrado') => new ApiError(404, 'not_found', m);
export const conflict = (m) => new ApiError(409, 'conflict', m);

export const newId = () => randomUUID();
export const iso = (d) => new Date(d).toISOString();
export const parseDate = (v, field) => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest(`Campo ${field} inválido (data)`);
  return d;
};
export const addSeconds = (d, s) => new Date(new Date(d).getTime() + s * 1000);
export const addMinutes = (d, m) => addSeconds(d, m * 60);
export const addDays = (d, days) => addSeconds(d, days * 86400);

export function requireFields(body, fields) {
  for (const f of fields) {
    if (body?.[f] === undefined || body?.[f] === null || body?.[f] === '') {
      throw badRequest(`Campo obrigatório: ${f}`);
    }
  }
}
export function oneOf(value, allowed, field) {
  if (!allowed.includes(value)) throw badRequest(`Campo ${field} deve ser um de: ${allowed.join(', ')}`);
  return value;
}
export function num(value, field, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw badRequest(`Campo ${field} inválido`);
  return n;
}
export const round2 = (n) => Math.round(n * 100) / 100;
export const clampScore = (n) => Math.min(1000, Math.max(0, round2(n)));

// Senha: scrypt com sal aleatório (biblioteca padrão do Node, sem dependência).
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
export function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split(':');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// Token de sessão / rastreio: valor longo aleatório; no banco guarda só o hash.
export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// Senha temporária legível (sem caracteres que confundem: 0/O, 1/l/I).
export function temporaryPassword(length = 10) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  return [...randomBytes(length)].map((b) => alphabet[b % alphabet.length]).join('');
}

// Distância em km entre dois pontos (haversine) — desempate da escadinha.
export function distanceKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Próxima segunda-feira 00:00 (horário local do servidor) — visibilidade da avaliação cega.
export function nextMondayMidnight(from) {
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  const add = ((8 - d.getDay()) % 7) || 7;
  d.setDate(d.getDate() + add);
  return d;
}
