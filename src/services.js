// Serviços: todas as regras aplicadas no servidor, num lugar só.
// O app pede e mostra; quem decide estado, preço, score e dinheiro é daqui.
import { getConfig, tx } from './db.js';
import {
  ApiError, badRequest, forbidden, notFound, conflict,
  newId, iso, addSeconds, addMinutes, addDays, parseDate,
  hashPassword, verifyPassword, temporaryPassword, newToken, hashToken, sha256,
  clampScore, round2, nextMondayMidnight,
} from './util.js';
import {
  bandOf, bandOrder, sortOperators, INDIVIDUAL_OFFERS_PER_BAND,
  priceMission, waitCharge, starsDelta, refusalDelta, pauseForStage,
  lateInterestCents, priceDedicated,
} from './domain.js';

const ACTIVE_MISSION = ['aceita', 'chegou_retirada', 'retirado', 'chegou_entrega'];
const TRANSITIONS = {
  'arrived-pickup': { from: ['aceita'], to: 'chegou_retirada', stamp: 'arrived_pickup_at' },
  'picked-up': { from: ['chegou_retirada'], to: 'retirado', stamp: 'picked_up_at' },
  'arrived-customer': { from: ['retirado'], to: 'chegou_entrega', stamp: 'arrived_customer_at' },
  delivered: { from: ['chegou_entrega'], to: 'entregue', stamp: 'delivered_at' },
};

export function createServices(db, nowFn = () => new Date()) {
  const now = () => new Date(nowFn());
  const nowIso = () => iso(now());
  const config = () => getConfig(db);

  // ---------- registro organizado de tudo ----------
  function logEvent(type, actorId, entityType, entityId, reason = null, data = null) {
    db.prepare(
      'INSERT INTO events (id, type, actor_id, entity_type, entity_id, reason, data, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(newId(), type, actorId, entityType, entityId, reason, data ? JSON.stringify(data) : null, nowIso());
  }

  // ---------- score (dois lados, demonstrativo linha a linha) ----------
  function applyScore(subjectType, subjectId, delta, reason, missionId = null) {
    if (!delta) return null;
    const table = subjectType === 'operador' ? 'users' : 'companies';
    const row = db.prepare(`SELECT score FROM ${table} WHERE id = ?`).get(subjectId);
    if (!row) return null;
    const balance = clampScore(row.score + delta);
    db.prepare(`UPDATE ${table} SET score = ? WHERE id = ?`).run(balance, subjectId);
    db.prepare(
      'INSERT INTO score_moves (id, subject_type, subject_id, delta, balance_after, reason, mission_id, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(newId(), subjectType, subjectId, round2(delta), balance, reason, missionId, nowIso());
    if (balance < 500 && row.score >= 500) {
      logEvent('score.alerta_admin', null, subjectType, subjectId, 'Score abaixo de 500 — reunião de alinhamento', { balance });
    }
    return balance;
  }

  // ---------- visões públicas (separação de papéis também no dinheiro) ----------
  const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const getCompany = (id) => db.prepare('SELECT * FROM companies WHERE id = ?').get(id);
  const getMission = (id) => db.prepare('SELECT * FROM missions WHERE id = ?').get(id);

  function publicUser(u) {
    if (!u) return null;
    const company = u.company_id ? getCompany(u.company_id) : null;
    return {
      id: u.id, role: u.role, name: u.name, email: u.email, status: u.status,
      vehicle: u.vehicle, plate: u.plate, phone: u.phone,
      score: u.role === 'cliente' && company ? company.score : u.score,
      band: bandOf(u.role === 'cliente' && company ? company.score : u.score),
      online: !!u.online, pausedUntil: u.paused_until,
      mustChangePassword: !!u.must_change_password,
      company: company ? { id: company.id, name: company.name, score: company.score, band: bandOf(company.score) } : null,
      createdAt: u.created_at,
    };
  }

  function missionView(m, viewer) {
    const company = getCompany(m.company_id);
    const operator = m.operator_id ? getUser(m.operator_id) : null;
    const base = {
      id: m.id, code: m.code, category: m.category, urgent: !!m.urgent, status: m.status,
      company: company ? { id: company.id, name: company.name, score: company.score, band: bandOf(company.score) } : null,
      operator: operator ? { id: operator.id, name: operator.name, score: operator.score, band: bandOf(operator.score), vehicle: operator.vehicle,
        // Telefone e posicao do Operador: so o admin ve (painel de controle).
        ...(viewer.role === 'admin' ? { phone: operator.phone, lat: operator.lat, lng: operator.lng } : {}) } : null,
      pickup: { address: m.pickup_address, lat: m.pickup_lat, lng: m.pickup_lng },
      dropoff: { address: m.dropoff_address, lat: m.dropoff_lat, lng: m.dropoff_lng },
      stops: JSON.parse(m.stops), km: m.km, obs: m.obs, deadlineAt: m.deadline_at,
      createdAt: m.created_at, acceptedAt: m.accepted_at, deliveredAt: m.delivered_at,
    };
    // Operador vê só o líquido dele; cliente vê só o total dele; admin vê tudo.
    if (viewer.role === 'operador') {
      base.yourEarningsCents = m.operator_cents + m.wait_operator_cents;
    } else if (viewer.role === 'cliente') {
      base.totalCents = m.price_cents + m.wait_cents;
    } else {
      base.priceCents = m.price_cents; base.operatorCents = m.operator_cents; base.appCents = m.app_cents;
      base.waitCents = m.wait_cents; base.waitOperatorCents = m.wait_operator_cents; base.waitAppCents = m.wait_app_cents;
    }
    return base;
  }

  function assertMissionAccess(m, viewer) {
    if (!m) throw notFound('Missão não encontrada');
    if (viewer.role === 'admin') return;
    if (viewer.role === 'cliente' && m.company_id === viewer.company_id) return;
    if (viewer.role === 'operador' && (m.operator_id === viewer.id ||
      db.prepare("SELECT 1 FROM offers WHERE mission_id = ? AND operator_id = ? AND status = 'ativa'").get(m.id, viewer.id))) return;
    throw forbidden('Missão de outra pessoa');
  }

  // ---------- auth ----------
  function register(body) {
    const { role, name, email, password } = body;
    if (!['cliente', 'operador'].includes(role)) throw badRequest('role deve ser cliente ou operador');
    if (!name || !email || !password) throw badRequest('name, email e password são obrigatórios');
    if (String(password).length < 8) throw badRequest('Senha precisa de pelo menos 8 caracteres');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(String(email).toLowerCase())) {
      throw conflict('E-mail já cadastrado');
    }
    for (const field of ['cpf', 'phone', 'plate']) {
      if (body[field] && db.prepare(`SELECT 1 FROM users WHERE ${field} = ?`).get(body[field])) {
        throw conflict(`Cadastro duplicado: ${field} já existe`);
      }
    }
    return tx(db, () => {
      let companyId = null;
      if (role === 'cliente') {
        if (!body.companyName) throw badRequest('companyName é obrigatório para cliente');
        companyId = newId();
        db.prepare('INSERT INTO companies (id, name, cnpj, address, lat, lng, score, created_at) VALUES (?,?,?,?,?,?,850,?)')
          .run(companyId, body.companyName, body.cnpj || null, body.address || null, body.lat ?? null, body.lng ?? null, nowIso());
      }
      if (role === 'operador' && !body.vehicle) throw badRequest('vehicle é obrigatório para operador');
      const id = newId();
      db.prepare(
        `INSERT INTO users (id, role, name, email, password_hash, status, company_id, vehicle, plate, cpf, phone, score, created_at, updated_at)
         VALUES (?,?,?,?,?,'pendente',?,?,?,?,?,?,?,?)`,
      ).run(id, role, name, String(email).toLowerCase(), hashPassword(password), companyId,
        body.vehicle || null, body.plate || null, body.cpf || null, body.phone || null,
        role === 'cliente' ? 850 : 700, nowIso(), nowIso());
      logEvent('usuario.cadastrado', id, 'usuario', id, 'Cadastro aguardando aprovação do admin', { role });
      return { id, status: 'pendente', message: 'Cadastro recebido. Aguardando aprovação.' };
    });
  }

  function login(email, password) {
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (!user || !verifyPassword(password || '', user.password_hash)) {
      throw new ApiError(401, 'invalid_credentials', 'E-mail ou senha incorretos');
    }
    if (user.status === 'pendente') throw forbidden('Cadastro ainda aguardando aprovação');
    if (user.status === 'bloqueado') throw forbidden('Conta bloqueada. Fale com o suporte.');
    const token = newToken(32);
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)')
      .run(hashToken(token), user.id, iso(addDays(now(), 30)), nowIso());
    logEvent('usuario.login', user.id, 'usuario', user.id);
    return { token, user: publicUser(user) };
  }

  function authenticate(token) {
    if (!token) throw new ApiError(401, 'unauthorized', 'Token ausente');
    const session = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
    if (!session || session.revoked_at || new Date(session.expires_at) <= now()) {
      throw new ApiError(401, 'unauthorized', 'Sessão inválida ou expirada');
    }
    const user = getUser(session.user_id);
    if (!user || user.status !== 'aprovado') throw forbidden('Conta não aprovada ou bloqueada');
    return user;
  }

  function logout(token) {
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?').run(nowIso(), hashToken(token));
    return { ok: true };
  }

  function seedAdmin(email, password, name = 'Admin') {
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
    if (existing) return existing;
    const id = newId();
    db.prepare(
      `INSERT INTO users (id, role, name, email, password_hash, status, score, created_at, updated_at)
       VALUES (?,'admin',?,?,?,'aprovado',1000,?,?)`,
    ).run(id, name, String(email).toLowerCase(), hashPassword(password), nowIso(), nowIso());
    logEvent('usuario.admin_criado', id, 'usuario', id, 'Admin inicial criado por variável de ambiente');
    return getUser(id);
  }

  // ---------- senhas: trocar, redefinir, esqueci ----------
  // Senha nunca em texto puro: só hash scrypt. Temporária aparece UMA vez
  // na resposta pro admin repassar; no banco e no registro, nada dela.
  function assertPasswordStrength(password) {
    if (String(password || '').length < 8) throw badRequest('Senha precisa de pelo menos 8 caracteres');
  }
  function setPassword(userId, password, mustChange) {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = ?, updated_at = ? WHERE id = ?')
      .run(hashPassword(password), mustChange ? 1 : 0, nowIso(), userId);
  }
  function revokeSessions(userId, exceptTokenHash = null) {
    if (exceptTokenHash) {
      db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND token_hash != ?')
        .run(nowIso(), userId, exceptTokenHash);
    } else {
      db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso(), userId);
    }
  }

  // Qualquer papel troca a própria senha (admin incluso), confirmando a atual.
  function changeOwnPassword(user, token, { currentPassword, newPassword } = {}) {
    if (!verifyPassword(currentPassword || '', user.password_hash)) {
      throw new ApiError(401, 'invalid_credentials', 'Senha atual incorreta');
    }
    assertPasswordStrength(newPassword);
    if (verifyPassword(newPassword, user.password_hash)) throw badRequest('A senha nova precisa ser diferente da atual');
    return tx(db, () => {
      setPassword(user.id, newPassword, false);
      revokeSessions(user.id, token ? hashToken(token) : null);
      logEvent('usuario.senha_alterada', user.id, 'usuario', user.id, 'Senha alterada pelo próprio usuário');
      return { ok: true, user: publicUser(getUser(user.id)) };
    });
  }

  // Admin cria/redefine senha de cliente ou Operador. Sem newPassword,
  // gera temporária (retornada uma única vez). Troca obrigatória no
  // próximo login e sessões antigas caem na hora.
  function adminResetPassword(admin, userId, { newPassword } = {}) {
    const user = getUser(userId);
    if (!user) throw notFound('Usuário não encontrado');
    if (user.role === 'admin') throw forbidden('Senha de admin só muda em "alterar minha senha", com a senha atual');
    const generated = !newPassword;
    const password = generated ? temporaryPassword() : newPassword;
    assertPasswordStrength(password);
    return tx(db, () => {
      setPassword(userId, password, true);
      revokeSessions(userId);
      db.prepare("UPDATE password_reset_requests SET status = 'aprovado', resolved_at = ?, resolved_by = ? WHERE user_id = ? AND status = 'pendente'")
        .run(nowIso(), admin.id, userId);
      logEvent('usuario.senha_redefinida_admin', admin.id, 'usuario', userId,
        generated ? 'Admin gerou senha temporária' : 'Admin definiu nova senha');
      return { ok: true, user: publicUser(getUser(userId)), ...(generated ? { temporaryPassword: password } : {}) };
    });
  }

  // "Esqueci minha senha" sem e-mail ainda: o pedido cai pro admin, que
  // aprova gerando temporária e repassa (ex.: WhatsApp). Resposta é
  // sempre a mesma, exista a conta ou não (não vaza quem é cadastrado).
  function requestPasswordReset(email) {
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (user && user.role !== 'admin' && user.status === 'aprovado') {
      const pending = db.prepare(
        "SELECT id FROM password_reset_requests WHERE user_id = ? AND status = 'pendente'").get(user.id);
      if (!pending) {
        const id = newId();
        db.prepare('INSERT INTO password_reset_requests (id, user_id, created_at) VALUES (?,?,?)')
          .run(id, user.id, nowIso());
        logEvent('usuario.senha_pedido', user.id, 'usuario', user.id, 'Pedido de redefinição de senha aguardando admin');
      }
    }
    return { ok: true, message: 'Se o e-mail estiver cadastrado, o admin recebeu o pedido e vai te passar uma senha temporária.' };
  }

  function listPasswordResets(status = 'pendente') {
    const rows = db.prepare(
      'SELECT * FROM password_reset_requests WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(status);
    return rows.map((r) => {
      const u = getUser(r.user_id);
      return {
        id: r.id, status: r.status, createdAt: r.created_at,
        resolvedAt: r.resolved_at,
        user: u ? { id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone } : null,
      };
    });
  }

  function resolvePasswordReset(admin, requestId, approve) {
    const req = db.prepare('SELECT * FROM password_reset_requests WHERE id = ?').get(requestId);
    if (!req) throw notFound('Pedido não encontrado');
    if (req.status !== 'pendente') throw conflict('Pedido já resolvido');
    if (!approve) {
      return tx(db, () => {
        db.prepare("UPDATE password_reset_requests SET status = 'recusado', resolved_at = ?, resolved_by = ? WHERE id = ?")
          .run(nowIso(), admin.id, requestId);
        logEvent('usuario.senha_pedido_recusado', admin.id, 'usuario', req.user_id, 'Admin recusou o pedido de redefinição');
        return { ok: true, status: 'recusado' };
      });
    }
    // Aprovar = gerar temporária (adminResetPassword fecha os pedidos pendentes).
    return { ...adminResetPassword(admin, req.user_id, {}), status: 'aprovado' };
  }

  // ---------- admin: pessoas ----------
  function setUserStatus(admin, userId, status, reason) {
    const user = getUser(userId);
    if (!user) throw notFound('Usuário não encontrado');
    return tx(db, () => {
      db.prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), userId);
      if (status === 'bloqueado') {
        db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso(), userId);
        if (user.role === 'operador') applyScore('operador', userId, -20, 'Bloqueio pelo admin');
      }
      // Desligamento/bloqueio NUNCA automático: sempre esta ação manual, registrada.
      logEvent(`usuario.${status}`, admin.id, 'usuario', userId, reason || null);
      return publicUser(getUser(userId));
    });
  }

  function registerOccurrence(admin, { subjectType, subjectId, description, confirmed }) {
    if (!['operador', 'empresa'].includes(subjectType)) throw badRequest('subjectType inválido');
    if (!description) throw badRequest('description é obrigatória');
    return tx(db, () => {
      const id = newId();
      db.prepare('INSERT INTO occurrences (id, subject_type, subject_id, reporter_id, description, confirmed, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, subjectType, subjectId, admin.id, description, confirmed ? 1 : 0, nowIso());
      if (confirmed) {
        applyScore(subjectType, subjectId, subjectType === 'operador' ? -10 : -15, `Ocorrência confirmada: ${description}`);
      }
      logEvent('ocorrencia.registrada', admin.id, subjectType, subjectId, description, { confirmed: !!confirmed });
      return { id, confirmed: !!confirmed };
    });
  }

  // ---------- escadinha (despacho) ----------
  function eligibleOperators(band, mission) {
    const rows = db.prepare(
      `SELECT * FROM users WHERE role = 'operador' AND status = 'aprovado' AND online = 1
       AND (paused_until IS NULL OR paused_until <= ?)`,
    ).all(nowIso());
    return rows.filter((u) => {
      if (bandOf(u.score) !== band) return false;
      const busy = db.prepare(
        `SELECT 1 FROM missions WHERE operator_id = ? AND status IN (${ACTIVE_MISSION.map(() => '?').join(',')})`,
      ).get(u.id, ...ACTIVE_MISSION);
      if (busy) return false;
      const alreadyRefused = db.prepare(
        "SELECT 1 FROM offers WHERE mission_id = ? AND operator_id = ? AND status IN ('recusada','expirada')",
      ).get(mission.id, u.id);
      return !alreadyRefused;
    });
  }

  function createOffer(mission, operator, band, phase) {
    const id = newId();
    const expires = addSeconds(now(), config().offerSeconds);
    db.prepare(
      'INSERT INTO offers (id, mission_id, operator_id, band, round, phase, offered_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, mission.id, operator.id, band, mission.dispatch_round, phase, nowIso(), iso(expires));
    logEvent('missao.oferta', null, 'missao', mission.id, `Oferta ${phase} faixa ${band}`, { operatorId: operator.id, round: mission.dispatch_round });
    return id;
  }

  // Avança o despacho até criar oferta(s) ou esgotar as duas rodadas.
  function dispatch(missionId) {
    for (let guard = 0; guard < 50; guard++) {
      const mission = getMission(missionId);
      if (!mission || mission.status !== 'procurando') return;
      const active = db.prepare("SELECT COUNT(*) AS n FROM offers WHERE mission_id = ? AND status = 'ativa'").get(missionId).n;
      if (active > 0) return;
      const company = getCompany(mission.company_id);
      const bands = bandOrder(company.score);
      if (mission.dispatch_band_idx >= bands.length) {
        if (mission.dispatch_round < 2) {
          db.prepare("UPDATE missions SET dispatch_round = 2, dispatch_band_idx = 0, dispatch_phase = 'individual', dispatch_cursor = 0, updated_at = ? WHERE id = ?")
            .run(nowIso(), missionId);
          logEvent('missao.segunda_rodada', null, 'missao', missionId, 'Ninguém aceitou na primeira rodada da escadinha');
          continue;
        }
        db.prepare("UPDATE missions SET status = 'sem_operador', updated_at = ? WHERE id = ?").run(nowIso(), missionId);
        logEvent('missao.sem_operador', null, 'missao', missionId, 'Duas rodadas da escadinha sem aceite — alerta ao cliente/admin');
        return;
      }
      const band = bands[mission.dispatch_band_idx];
      const pickup = { lat: mission.pickup_lat, lng: mission.pickup_lng };
      const eligible = sortOperators(eligibleOperators(band, mission), pickup);
      if (mission.dispatch_phase === 'individual') {
        if (mission.dispatch_cursor < INDIVIDUAL_OFFERS_PER_BAND[band] && eligible.length > 0) {
          db.prepare('UPDATE missions SET dispatch_cursor = dispatch_cursor + 1, updated_at = ? WHERE id = ?').run(nowIso(), missionId);
          createOffer(getMission(missionId), eligible[0], band, 'individual');
          return;
        }
        db.prepare("UPDATE missions SET dispatch_phase = 'faixa', updated_at = ? WHERE id = ?").run(nowIso(), missionId);
        continue;
      }
      // Fase faixa: abre pra todos os outros livres da faixa ao mesmo tempo.
      if (eligible.length > 0) {
        for (const operator of eligible) createOffer(mission, operator, band, 'faixa');
        return;
      }
      db.prepare("UPDATE missions SET dispatch_band_idx = dispatch_band_idx + 1, dispatch_phase = 'individual', dispatch_cursor = 0, updated_at = ? WHERE id = ?")
        .run(nowIso(), missionId);
    }
  }

  function penalizeRefusal(operator, mission, expired) {
    const streakBefore = operator.refuse_streak;
    const delta = refusalDelta({ urgent: !!mission.urgent, expired, streakBefore });
    applyScore('operador', operator.id, delta,
      expired ? 'Oferta expirada (recusa dupla)' : 'Recusa de missão', mission.id);
    let streak = streakBefore + 1;
    let stage = operator.pause_stage;
    let pausedUntil = operator.paused_until;
    const cfg = config();
    const shouldPause = (stage === 0 && streak >= cfg.pauseAfterRefusals) || stage >= 1;
    if (shouldPause) {
      stage = Math.min(3, stage + 1);
      const pause = pauseForStage(cfg, stage, now());
      pausedUntil = iso(addMinutes(now(), pause.minutes));
      applyScore('operador', operator.id, pause.scoreDelta, `Fora de operação (${pause.minutes} min)`, mission.id);
      logEvent('operador.fora_de_operacao', null, 'operador', operator.id,
        `${cfg.pauseAfterRefusals} recusas/expirações seguidas ou recusa após pausa`, { stage, minutes: pause.minutes });
      streak = 0;
    }
    db.prepare('UPDATE users SET refuse_streak = ?, pause_stage = ?, paused_until = ?, updated_at = ? WHERE id = ?')
      .run(streak, stage, pausedUntil, nowIso(), operator.id);
  }

  // ---------- missões ----------
  function missionCode() {
    const d = now();
    const prefix = `${String(d.getDate()).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getFullYear()).slice(2)}`;
    const count = db.prepare('SELECT COUNT(*) AS n FROM missions WHERE code LIKE ?').get(`${prefix}/%`).n;
    return `${prefix}/${count + 1}`;
  }

  function createMission(client, body) {
    if (!body.pickup?.address || !body.dropoff?.address) throw badRequest('pickup.address e dropoff.address são obrigatórios');
    const category = body.category || 'loja';
    if (!['premium', 'loja'].includes(category)) throw badRequest('category deve ser premium ou loja');
    const km = Number(body.km);
    if (!Number.isFinite(km) || km <= 0) throw badRequest('km deve ser maior que zero');
    const stops = Array.isArray(body.stops) ? body.stops : [];
    const priced = priceMission(config(), { category, km, stops: stops.length });
    return tx(db, () => {
      const id = newId();
      db.prepare(
        `INSERT INTO missions (id, code, company_id, created_by, category, urgent, pickup_address, pickup_lat, pickup_lng,
          dropoff_address, dropoff_lat, dropoff_lng, stops, km, obs, price_cents, operator_cents, app_cents, deadline_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(id, missionCode(), client.company_id, client.id, category, body.urgent ? 1 : 0,
        body.pickup.address, body.pickup.lat ?? null, body.pickup.lng ?? null,
        body.dropoff.address, body.dropoff.lat ?? null, body.dropoff.lng ?? null,
        JSON.stringify(stops), km, body.obs || null,
        priced.priceCents, priced.operatorCents, priced.appCents,
        body.deadlineAt ? iso(parseDate(body.deadlineAt, 'deadlineAt')) : null, nowIso(), nowIso());
      logEvent('missao.criada', client.id, 'missao', id, 'Missão criada pelo cliente', { category, km, ...priced });
      dispatch(id);
      return missionView(getMission(id), client);
    });
  }

  function listOffers(operator) {
    sweep();
    const rows = db.prepare(
      `SELECT o.*, m.code FROM offers o JOIN missions m ON m.id = o.mission_id
       WHERE o.operator_id = ? AND o.status = 'ativa' AND m.status = 'procurando' ORDER BY o.offered_at`,
    ).all(operator.id);
    return rows.map((o) => ({
      offerId: o.id, band: o.band, phase: o.phase, offeredAt: o.offered_at, expiresAt: o.expires_at,
      mission: missionView(getMission(o.mission_id), operator),
    }));
  }

  function acceptMission(operator, missionId) {
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      if (mission.status !== 'procurando') throw conflict('Missão não está mais procurando Operador');
      const offer = db.prepare(
        "SELECT * FROM offers WHERE mission_id = ? AND operator_id = ? AND status = 'ativa'",
      ).get(missionId, operator.id);
      if (!offer) throw forbidden('Sem oferta ativa pra você nesta missão');
      if (new Date(offer.expires_at) <= now()) throw conflict('Oferta expirada');
      const busy = db.prepare(
        `SELECT 1 FROM missions WHERE operator_id = ? AND status IN (${ACTIVE_MISSION.map(() => '?').join(',')})`,
      ).get(operator.id, ...ACTIVE_MISSION);
      if (busy) throw conflict('Você já está em missão');
      db.prepare("UPDATE offers SET status = 'cancelada' WHERE mission_id = ? AND status = 'ativa' AND id != ?").run(missionId, offer.id);
      db.prepare("UPDATE offers SET status = 'aceita', responded_at = ? WHERE id = ?").run(nowIso(), offer.id);
      db.prepare("UPDATE missions SET status = 'aceita', operator_id = ?, accepted_at = ?, updated_at = ? WHERE id = ?")
        .run(operator.id, nowIso(), nowIso(), missionId);
      const acceptSeconds = (now() - new Date(offer.offered_at)) / 1000;
      if (acceptSeconds <= 10) applyScore('operador', operator.id, 1, 'Aceite rápido (≤10s)', missionId);
      const others = db.prepare("SELECT DISTINCT mission_id FROM offers WHERE operator_id = ? AND status = 'ativa' AND mission_id != ?").all(operator.id, missionId);
      db.prepare("UPDATE offers SET status = 'cancelada' WHERE operator_id = ? AND status = 'ativa' AND mission_id != ?").run(operator.id, missionId);
      logEvent('missao.aceita', operator.id, 'missao', missionId, null, { acceptSeconds: round2(acceptSeconds) });
      for (const o of others) dispatch(o.mission_id);
      return missionView(getMission(missionId), operator);
    });
  }

  function refuseMission(operator, missionId) {
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      const offer = db.prepare(
        "SELECT * FROM offers WHERE mission_id = ? AND operator_id = ? AND status = 'ativa'",
      ).get(missionId, operator.id);
      if (!offer) throw forbidden('Sem oferta ativa pra você nesta missão');
      db.prepare("UPDATE offers SET status = 'recusada', responded_at = ? WHERE id = ?").run(nowIso(), offer.id);
      penalizeRefusal(getUser(operator.id), mission, false);
      logEvent('missao.recusada', operator.id, 'missao', missionId);
      dispatch(missionId);
      return { ok: true, status: getMission(missionId).status };
    });
  }

  function transition(operator, missionId, action) {
    const rule = TRANSITIONS[action];
    if (!rule) throw badRequest('Ação inválida');
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      if (mission.operator_id !== operator.id) throw forbidden('Missão de outro Operador');
      if (!rule.from.includes(mission.status)) {
        throw conflict(`Não dá pra ir de "${mission.status}" pra "${rule.to}"`);
      }
      if (action === 'delivered') return deliver(operator, mission);
      db.prepare(`UPDATE missions SET status = ?, ${rule.stamp} = ?, updated_at = ? WHERE id = ?`)
        .run(rule.to, nowIso(), nowIso(), missionId);
      logEvent(`missao.${rule.to}`, operator.id, 'missao', missionId);
      return missionView(getMission(missionId), operator);
    });
  }

  function addProof(operator, missionId, body) {
    const mission = getMission(missionId);
    if (!mission) throw notFound('Missão não encontrada');
    if (mission.operator_id !== operator.id) throw forbidden('Missão de outro Operador');
    if (!['foto', 'assinatura'].includes(body.kind)) throw badRequest('kind deve ser foto ou assinatura');
    if (body.kind === 'assinatura' && !body.receiverName) throw badRequest('receiverName é obrigatório na assinatura');
    let fileHash = null;
    let fileSize = null;
    if (body.contentBase64) {
      const buffer = Buffer.from(body.contentBase64, 'base64');
      if (buffer.length > 5 * 1024 * 1024) throw badRequest('Arquivo maior que 5 MB');
      fileHash = sha256(buffer);
      fileSize = buffer.length;
    }
    if (body.kind === 'foto' && !fileHash) throw badRequest('Foto do comprovante é obrigatória (contentBase64)');
    return tx(db, () => {
      const id = newId();
      db.prepare('INSERT INTO proofs (id, mission_id, operator_id, kind, receiver_name, receiver_document, file_hash, file_size, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, missionId, operator.id, body.kind, body.receiverName || null, body.receiverDocument || null, fileHash, fileSize, nowIso());
      logEvent('missao.comprovante', operator.id, 'missao', missionId, `Comprovante ${body.kind}`, { fileHash, fileSize });
      return { id, kind: body.kind, fileHash };
    });
  }

  function deliver(operator, mission) {
    const proof = db.prepare('SELECT * FROM proofs WHERE mission_id = ? ORDER BY created_at DESC').get(mission.id);
    if (!proof) throw conflict('Comprovante obrigatório antes de finalizar');
    const cfg = config();
    const pickupWaitSec = (new Date(mission.picked_up_at) - new Date(mission.arrived_pickup_at)) / 1000;
    const customerWaitSec = (now() - new Date(mission.arrived_customer_at)) / 1000;
    const pickupWait = waitCharge(cfg, pickupWaitSec, cfg.pickupToleranceMin);
    const customerWait = waitCharge(cfg, customerWaitSec, cfg.customerToleranceMin);
    const waitCents = pickupWait.totalCents + customerWait.totalCents;
    const waitOperatorCents = pickupWait.operatorCents + customerWait.operatorCents;
    const waitAppCents = pickupWait.appCents + customerWait.appCents;

    db.prepare(
      `UPDATE missions SET status = 'entregue', delivered_at = ?, wait_cents = ?, wait_operator_cents = ?, wait_app_cents = ?, updated_at = ? WHERE id = ?`,
    ).run(nowIso(), waitCents, waitOperatorCents, waitAppCents, nowIso(), mission.id);

    // Dinheiro: crédito na carteira virtual do Operador (só o líquido dele).
    const credit = mission.operator_cents + waitOperatorCents;
    db.prepare('INSERT INTO wallet_moves (id, user_id, mission_id, amount_cents, kind, created_at) VALUES (?,?,?,?,?,?)')
      .run(newId(), operator.id, mission.id, credit, 'missao', nowIso());

    // Score do Operador.
    if (mission.deadline_at) {
      const diffMin = (new Date(mission.deadline_at) - now()) / 60000;
      if (diffMin >= 0) {
        applyScore('operador', operator.id, 2, 'Entrega no prazo', mission.id);
        if (diffMin > 0) applyScore('operador', operator.id, Math.min(5, round2(diffMin * 0.5)), 'Entrega adiantada', mission.id);
      } else {
        applyScore('operador', operator.id, Math.max(-20, round2(diffMin)), 'Atraso na entrega', mission.id);
      }
    } else {
      applyScore('operador', operator.id, 2, 'Missão cumprida', mission.id);
    }
    applyScore('operador', operator.id, 0.5, 'Comprovante correto', mission.id);
    // Só finalizar no ponto B zera a sequência de recusas e o estágio da pausa.
    db.prepare('UPDATE users SET refuse_streak = 0, pause_stage = 0, paused_until = NULL, updated_at = ? WHERE id = ?')
      .run(nowIso(), operator.id);

    // Score do cliente: pronto na chegada sobe; espera além da tolerância cai.
    if (pickupWait.billableSeconds === 0) {
      applyScore('empresa', mission.company_id, 2, 'Produto pronto na chegada do Operador', mission.id);
    }
    if (pickupWait.clientScoreDelta) applyScore('empresa', mission.company_id, pickupWait.clientScoreDelta, 'Espera na retirada além da tolerância', mission.id);
    if (customerWait.clientScoreDelta) applyScore('empresa', mission.company_id, customerWait.clientScoreDelta, 'Espera na entrega além da tolerância', mission.id);

    for (const waiting of db.prepare("SELECT id FROM missions WHERE status = 'procurando'").all()) dispatch(waiting.id);
    logEvent('missao.entregue', operator.id, 'missao', mission.id, null,
      { creditCents: credit, waitCents, pickupWaitSec: Math.round(pickupWaitSec), customerWaitSec: Math.round(customerWaitSec) });
    return missionView(getMission(mission.id), operator);
  }

  function cancelMission(actor, missionId, reason) {
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      if (['entregue', 'cancelada'].includes(mission.status)) throw conflict('Missão já encerrada');
      if (actor.role === 'cliente') {
        if (mission.company_id !== actor.company_id) throw forbidden('Missão de outra empresa');
        if (mission.status !== 'procurando' && mission.status !== 'sem_operador') {
          // Depois do aceite, só o suporte cancela — sem penalidade pro Operador.
          throw forbidden('Operador já aceitou: só o suporte pode cancelar. Abra um chamado na Central de ajuda.');
        }
      } else if (actor.role !== 'admin') {
        throw forbidden('Sem permissão pra cancelar');
      }
      db.prepare("UPDATE offers SET status = 'cancelada' WHERE mission_id = ? AND status = 'ativa'").run(missionId);
      db.prepare("UPDATE missions SET status = 'cancelada', cancelled_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), missionId);
      logEvent('missao.cancelada', actor.id, 'missao', missionId, reason || (actor.role === 'admin' ? 'Cancelada pelo suporte' : 'Cancelada pelo cliente'));
      return missionView(getMission(missionId), actor);
    });
  }

  // Admin realoca/atribui a missao pra outro Operador (painel de controle).
  function reassignMission(admin, missionId, operatorId) {
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      if (['entregue', 'cancelada'].includes(mission.status)) throw conflict('Missão já encerrada');
      const operator = getUser(operatorId);
      if (!operator || operator.role !== 'operador') throw notFound('Operador não encontrado');
      if (operator.status !== 'aprovado') throw conflict('Operador não está aprovado/ativo');
      const prev = mission.operator_id ? getUser(mission.operator_id) : null;
      db.prepare("UPDATE offers SET status = 'cancelada' WHERE mission_id = ? AND status = 'ativa'").run(missionId);
      db.prepare("UPDATE missions SET operator_id = ?, status = 'aceita', accepted_at = COALESCE(accepted_at, ?), updated_at = ? WHERE id = ?")
        .run(operatorId, nowIso(), nowIso(), missionId);
      logEvent('missao.realocada', admin.id, 'missao', missionId,
        `Realocada pelo admin${prev ? ` de ${prev.name}` : ''} pra ${operator.name}`);
      return missionView(getMission(missionId), admin);
    });
  }

  function rate(actor, missionId, { stars, reasons, comment }) {
    if (![1, 2, 3, 4, 5].includes(stars)) throw badRequest('stars deve ser de 1 a 5');
    if (!Array.isArray(reasons) || reasons.length < 1) throw badRequest('Escolha pelo menos um motivo');
    return tx(db, () => {
      const mission = getMission(missionId);
      if (!mission) throw notFound('Missão não encontrada');
      let targetType;
      let targetId;
      if (actor.role === 'cliente') {
        if (mission.company_id !== actor.company_id) throw forbidden('Missão de outra empresa');
        if (mission.status !== 'entregue') throw conflict('Só avalia depois da entrega');
        targetType = 'operador'; targetId = mission.operator_id;
      } else if (actor.role === 'operador') {
        if (mission.operator_id !== actor.id) throw forbidden('Missão de outro Operador');
        if (!['retirado', 'chegou_entrega', 'entregue'].includes(mission.status)) {
          throw conflict('Operador avalia o cliente a partir da retirada');
        }
        targetType = 'empresa'; targetId = mission.company_id;
      } else {
        throw forbidden('Admin não avalia');
      }
      const existing = db.prepare('SELECT 1 FROM ratings WHERE mission_id = ? AND rater_id = ?').get(missionId, actor.id);
      if (existing) throw conflict('Você já avaliou esta missão');
      const id = newId();
      db.prepare(
        'INSERT INTO ratings (id, mission_id, rater_id, target_type, target_id, stars, reasons, comment, visible_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(id, missionId, actor.id, targetType, targetId, stars, JSON.stringify(reasons), comment || null,
        iso(nextMondayMidnight(now())), nowIso());
      // Score computa na hora; a avaliação só aparece pro avaliado na segunda 00:00.
      applyScore(targetType, targetId, starsDelta(stars), `Avaliação ${stars} estrela(s)`, missionId);
      logEvent('missao.avaliacao', actor.id, 'missao', missionId, null, { stars, targetType });
      return { id, stars };
    });
  }

  function ratingsReceived(actor) {
    const targetType = actor.role === 'operador' ? 'operador' : 'empresa';
    const targetId = actor.role === 'operador' ? actor.id : actor.company_id;
    const rows = db.prepare(
      'SELECT * FROM ratings WHERE target_type = ? AND target_id = ? AND visible_at <= ? ORDER BY created_at DESC',
    ).all(targetType, targetId, nowIso());
    // Avaliação cega: estrelas + motivos + data. Nunca quem avaliou nem comentário.
    return rows.map((r) => ({
      id: r.id, stars: r.stars, reasons: JSON.parse(r.reasons),
      date: r.created_at.slice(0, 10), isNew: !r.seen_at,
    }));
  }

  // ---------- presença / dedicado ----------
  function setPresence(operator, { online, lat, lng }) {
    db.prepare('UPDATE users SET online = ?, lat = ?, lng = ?, updated_at = ? WHERE id = ?')
      .run(online ? 1 : 0, lat ?? operator.lat, lng ?? operator.lng, nowIso(), operator.id);
    logEvent(online ? 'operador.online' : 'operador.offline', operator.id, 'operador', operator.id);
    // Quem volta/finaliza entra na fila na posição do score: re-dispara missões esperando.
    if (online) {
      const waiting = db.prepare("SELECT id FROM missions WHERE status = 'procurando'").all();
      for (const m of waiting) dispatch(m.id);
    }
    return publicUser(getUser(operator.id));
  }

  function dedicatedView(d, viewer) {
    const company = getCompany(d.company_id);
    const view = {
      id: d.id, status: d.status, startsAt: d.starts_at, endsAt: d.ends_at,
      company: company ? { id: company.id, name: company.name, score: company.score, band: bandOf(company.score) } : null,
      operatorId: d.operator_id,
    };
    if (viewer.role === 'operador') view.yourEarningsCents = d.operator_cents;
    else if (viewer.role === 'cliente') view.totalCents = d.price_cents;
    else { view.priceCents = d.price_cents; view.operatorCents = d.operator_cents; }
    return view;
  }

  function createDedicated(client, body) {
    const startsAt = parseDate(body.startsAt, 'startsAt');
    const endsAt = parseDate(body.endsAt, 'endsAt');
    if (endsAt <= startsAt) throw badRequest('endsAt deve ser depois de startsAt');
    const hours = (endsAt - startsAt) / 3600000;
    const priced = priceDedicated(hours);
    return tx(db, () => {
      const id = newId();
      db.prepare(
        `INSERT INTO dedicated (id, company_id, created_by, starts_at, ends_at, price_cents, operator_cents, band_started_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(id, client.company_id, client.id, iso(startsAt), iso(endsAt), priced.priceCents, priced.operatorCents, nowIso(), nowIso(), nowIso());
      logEvent('dedicado.criado', client.id, 'dedicado', id, null, { hours: round2(hours), ...priced });
      return dedicatedView(db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id), client);
    });
  }

  function listDedicatedAvailable(operator) {
    sweep();
    const rows = db.prepare("SELECT * FROM dedicated WHERE status = 'aberta' ORDER BY starts_at").all();
    return rows.filter((d) => {
      const company = getCompany(d.company_id);
      const bands = bandOrder(company.score);
      return bands[d.dispatch_band_idx] === bandOf(operator.score);
    }).map((d) => dedicatedView(d, operator));
  }

  function acceptDedicated(operator, id) {
    return tx(db, () => {
      const d = db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id);
      if (!d) throw notFound('Dedicado não encontrado');
      if (d.status !== 'aberta') throw conflict('Dedicado não está mais aberto');
      const company = getCompany(d.company_id);
      if (bandOrder(company.score)[d.dispatch_band_idx] !== bandOf(operator.score)) {
        throw forbidden('Dedicado ainda está na faixa de outro nível de score');
      }
      db.prepare("UPDATE dedicated SET status = 'aceita', operator_id = ?, updated_at = ? WHERE id = ?").run(operator.id, nowIso(), id);
      logEvent('dedicado.aceito', operator.id, 'dedicado', id);
      return dedicatedView(db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id), operator);
    });
  }

  function refuseDedicated(operator, id) {
    // Recusar dedicado não afeta score nem sequência — pode estar indisponível no dia.
    const d = db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id);
    if (!d) throw notFound('Dedicado não encontrado');
    logEvent('dedicado.recusado', operator.id, 'dedicado', id, 'Recusa sem efeito em score');
    return { ok: true };
  }

  function cancelDedicated(actor, id) {
    return tx(db, () => {
      const d = db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id);
      if (!d) throw notFound('Dedicado não encontrado');
      if (['cumprida', 'cancelada'].includes(d.status)) throw conflict('Dedicado já encerrado');
      if (actor.role === 'operador') {
        if (d.operator_id !== actor.id) throw forbidden('Dedicado de outro Operador');
        const hoursToStart = (new Date(d.starts_at) - now()) / 3600000;
        if (hoursToStart < 1) applyScore('operador', actor.id, -25, 'Cancelou dedicado a menos de 1h do início');
      } else if (actor.role === 'cliente') {
        if (d.company_id !== actor.company_id) throw forbidden('Dedicado de outra empresa');
      } else if (actor.role !== 'admin') throw forbidden('Sem permissão');
      db.prepare("UPDATE dedicated SET status = 'cancelada', updated_at = ? WHERE id = ?").run(nowIso(), id);
      logEvent('dedicado.cancelado', actor.id, 'dedicado', id);
      return dedicatedView(db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id), actor);
    });
  }

  function completeDedicated(actor, id) {
    return tx(db, () => {
      const d = db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id);
      if (!d) throw notFound('Dedicado não encontrado');
      if (d.status !== 'aceita') throw conflict('Dedicado não está aceito');
      if (actor.role === 'operador' && d.operator_id !== actor.id) throw forbidden('Dedicado de outro Operador');
      if (actor.role === 'cliente' && d.company_id !== actor.company_id) throw forbidden('Dedicado de outra empresa');
      db.prepare("UPDATE dedicated SET status = 'cumprida', updated_at = ? WHERE id = ?").run(nowIso(), id);
      db.prepare('INSERT INTO wallet_moves (id, user_id, dedicated_id, amount_cents, kind, created_at) VALUES (?,?,?,?,?,?)')
        .run(newId(), d.operator_id, id, d.operator_cents, 'dedicado', nowIso());
      applyScore('operador', d.operator_id, 5, 'Dedicado cumprido');
      logEvent('dedicado.cumprido', actor.id, 'dedicado', id, null, { creditCents: d.operator_cents });
      return dedicatedView(db.prepare('SELECT * FROM dedicated WHERE id = ?').get(id), actor);
    });
  }

  // ---------- chat da missão + suporte ----------
  function postMissionMessage(actor, missionId, body) {
    const mission = getMission(missionId);
    assertMissionAccess(mission, actor);
    if (actor.role !== 'admin' && !ACTIVE_MISSION.includes(mission.status)) {
      throw new ApiError(410, 'chat_closed', 'Chat da missão some ao finalizar');
    }
    if (!body.body && !body.attachmentHash) throw badRequest('Mensagem vazia');
    const id = newId();
    db.prepare('INSERT INTO messages (id, mission_id, sender_id, kind, body, attachment_hash, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, missionId, actor.id, body.kind || 'texto', body.body || null, body.attachmentHash || null, nowIso());
    logEvent('missao.mensagem', actor.id, 'missao', missionId);
    return { id, createdAt: nowIso() };
  }

  function listMissionMessages(actor, missionId) {
    const mission = getMission(missionId);
    assertMissionAccess(mission, actor);
    if (actor.role !== 'admin' && !ACTIVE_MISSION.includes(mission.status)) {
      throw new ApiError(410, 'chat_closed', 'Chat da missão some ao finalizar');
    }
    return db.prepare('SELECT * FROM messages WHERE mission_id = ? ORDER BY created_at').all(missionId)
      .map((m) => ({ id: m.id, senderId: m.sender_id, kind: m.kind, body: m.body, createdAt: m.created_at }));
  }

  function createSupportThread(user, { subject, body, missionId }) {
    if (!subject) throw badRequest('subject é obrigatório');
    return tx(db, () => {
      const id = newId();
      db.prepare('INSERT INTO support_threads (id, user_id, mission_id, subject, created_at) VALUES (?,?,?,?,?)')
        .run(id, user.id, missionId || null, subject, nowIso());
      if (body) {
        db.prepare('INSERT INTO messages (id, thread_id, sender_id, body, created_at) VALUES (?,?,?,?,?)')
          .run(newId(), id, user.id, body, nowIso());
      }
      logEvent('suporte.aberto', user.id, 'suporte', id, subject);
      return { id, status: 'aberta', subject };
    });
  }

  function supportThreadAccess(actor, threadId) {
    const thread = db.prepare('SELECT * FROM support_threads WHERE id = ?').get(threadId);
    if (!thread) throw notFound('Chamado não encontrado');
    if (actor.role !== 'admin' && thread.user_id !== actor.id) throw forbidden('Chamado de outra pessoa');
    return thread;
  }

  function postSupportMessage(actor, threadId, body) {
    const thread = supportThreadAccess(actor, threadId);
    if (thread.status === 'fechada') throw conflict('Chamado encerrado');
    if (!body.body && !body.attachmentHash) throw badRequest('Mensagem vazia');
    const id = newId();
    db.prepare('INSERT INTO messages (id, thread_id, sender_id, kind, body, attachment_hash, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, threadId, actor.id, body.kind || 'texto', body.body || null, body.attachmentHash || null, nowIso());
    logEvent('suporte.mensagem', actor.id, 'suporte', threadId);
    return { id, createdAt: nowIso() };
  }

  function closeSupportThread(actor, threadId) {
    supportThreadAccess(actor, threadId);
    const purgeAfter = addDays(now(), 183); // excluído automaticamente 6 meses após fechar
    db.prepare("UPDATE support_threads SET status = 'fechada', closed_at = ?, purge_after = ? WHERE id = ?")
      .run(nowIso(), iso(purgeAfter), threadId);
    logEvent('suporte.fechado', actor.id, 'suporte', threadId, null, { purgeAfter: iso(purgeAfter) });
    return { id: threadId, status: 'fechada', purgeAfter: iso(purgeAfter) };
  }

  // ---------- financeiro / faturamento ----------
  function earnings(operator) {
    const startOf = (period) => {
      const d = now();
      if (period === 'day') d.setHours(0, 0, 0, 0);
      if (period === 'week') { d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); }
      if (period === 'month') { d.setHours(0, 0, 0, 0); d.setDate(1); }
      return iso(d);
    };
    const sum = (period) => db.prepare(
      'SELECT COALESCE(SUM(amount_cents),0) AS total, COUNT(*) AS n FROM wallet_moves WHERE user_id = ? AND created_at >= ?',
    ).get(operator.id, startOf(period));
    const balance = db.prepare(
      'SELECT COALESCE(SUM(amount_cents),0) AS total FROM wallet_moves WHERE user_id = ? AND payout_id IS NULL',
    ).get(operator.id).total;
    return {
      todayCents: sum('day').total, weekCents: sum('week').total, monthCents: sum('month').total,
      walletBalanceCents: balance,
    };
  }

  function dueDateAfter(periodEnd) {
    const cfg = config();
    const d = new Date(periodEnd);
    d.setHours(cfg.billingDueHour, 0, 0, 0);
    while (d.getDay() !== cfg.billingDueWeekday || d <= new Date(periodEnd)) d.setDate(d.getDate() + 1);
    return d;
  }

  function closeBilling(admin, { periodStart, periodEnd }) {
    const start = iso(parseDate(periodStart, 'periodStart'));
    const end = iso(parseDate(periodEnd, 'periodEnd'));
    return tx(db, () => {
      const missions = db.prepare(
        "SELECT * FROM missions WHERE status = 'entregue' AND invoice_id IS NULL AND delivered_at >= ? AND delivered_at < ?",
      ).all(start, end);
      const byCompany = new Map();
      for (const m of missions) {
        if (!byCompany.has(m.company_id)) byCompany.set(m.company_id, []);
        byCompany.get(m.company_id).push(m);
      }
      const invoices = [];
      for (const [companyId, list] of byCompany) {
        const total = list.reduce((sum, m) => sum + m.price_cents + m.wait_cents, 0);
        const id = newId();
        const due = dueDateAfter(end);
        db.prepare(
          'INSERT INTO invoices (id, company_id, period_start, period_end, total_cents, due_at, created_at) VALUES (?,?,?,?,?,?,?)',
        ).run(id, companyId, start, end, total, iso(due), nowIso());
        for (const m of list) db.prepare('UPDATE missions SET invoice_id = ? WHERE id = ?').run(id, m.id);
        logEvent('fatura.gerada', admin.id, 'empresa', companyId, null, { invoiceId: id, totalCents: total, missions: list.length, dueAt: iso(due) });
        invoices.push({ id, companyId, totalCents: total, dueAt: iso(due), missions: list.length });
      }
      return invoices;
    });
  }

  function markInvoicePaid(admin, invoiceId) {
    return tx(db, () => {
      const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
      if (!invoice) throw notFound('Fatura não encontrada');
      if (invoice.status === 'paga') throw conflict('Fatura já paga');
      const onTime = now() <= new Date(invoice.due_at);
      db.prepare("UPDATE invoices SET status = 'paga', paid_at = ? WHERE id = ?").run(nowIso(), invoiceId);
      if (onTime) applyScore('empresa', invoice.company_id, 5, 'Pagamento semanal em dia');
      logEvent('fatura.paga', admin.id, 'empresa', invoice.company_id, onTime ? 'Em dia' : 'Com atraso', { invoiceId });
      return { id: invoiceId, status: 'paga', onTime };
    });
  }

  function closePayouts(admin, { periodStart, periodEnd }) {
    const start = iso(parseDate(periodStart, 'periodStart'));
    const end = iso(parseDate(periodEnd, 'periodEnd'));
    return tx(db, () => {
      const moves = db.prepare(
        'SELECT * FROM wallet_moves WHERE payout_id IS NULL AND amount_cents > 0 AND created_at >= ? AND created_at < ?',
      ).all(start, end);
      const byOperator = new Map();
      for (const move of moves) {
        if (!byOperator.has(move.user_id)) byOperator.set(move.user_id, []);
        byOperator.get(move.user_id).push(move);
      }
      const payouts = [];
      for (const [operatorId, list] of byOperator) {
        const total = list.reduce((sum, m) => sum + m.amount_cents, 0);
        const id = newId();
        db.prepare('INSERT INTO payouts (id, operator_id, total_cents, period_start, period_end, created_at) VALUES (?,?,?,?,?,?)')
          .run(id, operatorId, total, start, end, nowIso());
        for (const m of list) db.prepare('UPDATE wallet_moves SET payout_id = ? WHERE id = ?').run(id, m.id);
        logEvent('repasse.gerado', admin.id, 'operador', operatorId, null, { payoutId: id, totalCents: total });
        payouts.push({ id, operatorId, totalCents: total, status: 'pendente' });
      }
      return payouts;
    });
  }

  function markPayoutPaid(admin, payoutId) {
    const payout = db.prepare('SELECT * FROM payouts WHERE id = ?').get(payoutId);
    if (!payout) throw notFound('Repasse não encontrado');
    if (payout.status === 'pago') throw conflict('Repasse já pago');
    db.prepare("UPDATE payouts SET status = 'pago', paid_at = ? WHERE id = ?").run(nowIso(), payoutId);
    logEvent('repasse.pago', admin.id, 'operador', payout.operator_id, null, { payoutId });
    return { id: payoutId, status: 'pago' };
  }

  // ---------- rastreio público ----------
  function createTracking(actor, missionId) {
    const mission = getMission(missionId);
    assertMissionAccess(mission, actor);
    const token = newToken(32); // longo, aleatório; no banco só o hash, com validade e revogação
    const base = mission.delivered_at ? new Date(mission.delivered_at) : now();
    const expires = addSeconds(base, config().trackingValidHoursAfterDelivery * 3600 + (mission.delivered_at ? 0 : 24 * 3600));
    db.prepare('INSERT INTO tracking_tokens (id, mission_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?)')
      .run(newId(), missionId, hashToken(token), iso(expires), nowIso());
    logEvent('rastreio.criado', actor.id, 'missao', missionId, null, { expiresAt: iso(expires) });
    return { token, path: `/rastreio/${token}`, expiresAt: iso(expires) };
  }

  function publicTracking(token) {
    const row = db.prepare('SELECT * FROM tracking_tokens WHERE token_hash = ?').get(hashToken(token));
    if (!row || row.revoked_at || new Date(row.expires_at) <= now()) throw notFound('Link de rastreio inválido ou expirado');
    const mission = getMission(row.mission_id);
    const operator = mission.operator_id ? getUser(mission.operator_id) : null;
    // Público: só status, primeiro nome do Operador e destino aproximado. Sem preço/documento.
    return {
      code: mission.code, status: mission.status,
      operatorFirstName: operator ? operator.name.split(' ')[0] : null,
      dropoffArea: mission.dropoff_address.split(',').slice(-1)[0].trim(),
      deadlineAt: mission.deadline_at, updatedAt: mission.updated_at,
    };
  }

  // ---------- varredura periódica (expiração, dedicado, atraso, purga) ----------
  function sweep() {
    const cfg = config();
    // Ofertas expiradas = recusa dupla, e a escadinha anda.
    const expired = db.prepare(
      `SELECT o.* FROM offers o JOIN missions m ON m.id = o.mission_id
       WHERE o.status = 'ativa' AND o.expires_at <= ? AND m.status = 'procurando'`,
    ).all(nowIso());
    const touchedMissions = new Set();
    for (const offer of expired) {
      tx(db, () => {
        const current = db.prepare('SELECT * FROM offers WHERE id = ?').get(offer.id);
        if (!current || current.status !== 'ativa') return;
        db.prepare("UPDATE offers SET status = 'expirada', responded_at = ? WHERE id = ?").run(nowIso(), offer.id);
        penalizeRefusal(getUser(offer.operator_id), getMission(offer.mission_id), true);
        logEvent('missao.oferta_expirada', offer.operator_id, 'missao', offer.mission_id);
        touchedMissions.add(offer.mission_id);
      });
    }
    for (const missionId of touchedMissions) dispatch(missionId);

    // Dedicado: rodada de 10 min por faixa, depois desce/sobe a escadinha.
    const openDedicated = db.prepare("SELECT * FROM dedicated WHERE status = 'aberta'").all();
    for (const d of openDedicated) {
      if ((now() - new Date(d.band_started_at)) / 60000 < cfg.dedicatedRoundMinutes) continue;
      const company = getCompany(d.company_id);
      const bands = bandOrder(company.score);
      tx(db, () => {
        if (d.dispatch_band_idx + 1 < bands.length) {
          db.prepare('UPDATE dedicated SET dispatch_band_idx = dispatch_band_idx + 1, band_started_at = ?, updated_at = ? WHERE id = ?')
            .run(nowIso(), nowIso(), d.id);
          logEvent('dedicado.proxima_faixa', null, 'dedicado', d.id, `Faixa ${bands[d.dispatch_band_idx + 1]}`);
        } else {
          db.prepare("UPDATE dedicated SET status = 'sem_operador', updated_at = ? WHERE id = ?").run(nowIso(), d.id);
          logEvent('dedicado.sem_operador', null, 'dedicado', d.id);
        }
      });
    }

    // Fatura atrasada: −10/dia + juros compostos, aplicados no vencimento e a cada dia.
    const overdue = db.prepare("SELECT * FROM invoices WHERE status IN ('aberta','atrasada') AND due_at < ?").all(nowIso());
    for (const invoice of overdue) {
      const daysLate = Math.floor((now() - new Date(invoice.due_at)) / 86400000) + 1;
      if (daysLate <= invoice.late_days_applied) continue;
      tx(db, () => {
        const newDays = daysLate - invoice.late_days_applied;
        applyScore('empresa', invoice.company_id, -10 * newDays, `Atraso de pagamento (${daysLate} dia(s))`);
        const interest = lateInterestCents(invoice.total_cents, daysLate, cfg.lateInterestPctPerDay);
        db.prepare("UPDATE invoices SET status = 'atrasada', interest_cents = ?, late_days_applied = ? WHERE id = ?")
          .run(interest, daysLate, invoice.id);
        db.prepare('UPDATE companies SET late_payments = late_payments + ? WHERE id = ?').run(newDays, invoice.company_id);
        logEvent('fatura.atrasada', null, 'empresa', invoice.company_id, `Dia ${daysLate} de atraso`, { invoiceId: invoice.id, interestCents: interest });
      });
    }

    // Suporte fechado há 6 meses: exclui de verdade.
    const purge = db.prepare("SELECT id FROM support_threads WHERE status = 'fechada' AND purge_after <= ?").all(nowIso());
    for (const thread of purge) {
      tx(db, () => {
        db.prepare('DELETE FROM messages WHERE thread_id = ?').run(thread.id);
        db.prepare('DELETE FROM support_threads WHERE id = ?').run(thread.id);
        logEvent('suporte.excluido', null, 'suporte', thread.id, 'Exclusão automática após 6 meses');
      });
    }
    return { expiredOffers: expired.length };
  }

  return {
    logEvent, applyScore, publicUser, missionView, assertMissionAccess, getUser, getCompany, getMission,
    register, login, authenticate, logout, seedAdmin, setUserStatus, registerOccurrence,
    changeOwnPassword, adminResetPassword, requestPasswordReset, listPasswordResets, resolvePasswordReset,
    createMission, listOffers, acceptMission, refuseMission, transition, addProof, cancelMission, reassignMission,
    rate, ratingsReceived, setPresence, createDedicated, listDedicatedAvailable, acceptDedicated,
    refuseDedicated, cancelDedicated, completeDedicated, dedicatedView,
    postMissionMessage, listMissionMessages, createSupportThread, supportThreadAccess,
    postSupportMessage, closeSupportThread, earnings, closeBilling, markInvoicePaid,
    closePayouts, markPayoutPaid, createTracking, publicTracking, sweep, dispatch,
  };
}
