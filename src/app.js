// HTTP: roteador fino sobre os serviços. Papel é checado aqui E nos serviços
// (dono do dado). Erros sempre { error: { code, message } }.
import { createServer } from 'node:http';
import { openDb, getConfig, setConfig } from './db.js';
import { createServices } from './services.js';
import { ApiError, badRequest, forbidden, notFound } from './util.js';
import { bandOf } from './domain.js';

const MAX_BODY = 6 * 1024 * 1024;

export function createApp({ dbPath = ':memory:', now = () => new Date() } = {}) {
  const db = openDb(dbPath);
  const svc = createServices(db, now);
  const loginAttempts = new Map(); // trava simples anti força-bruta no login

  // CORS: o app (WebView file://) e o desktop chamam a API de outra origem.
  // Auth é Bearer token (sem cookie), então origem aberta não expõe sessão.
  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-max-age': '86400',
  };

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...CORS,
    });
    res.end(body);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new ApiError(413, 'too_large', 'Corpo maior que o limite');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
  }

  function auth(req, roles) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const user = svc.authenticate(token);
    if (roles && !roles.includes(user.role)) throw forbidden('Papel sem acesso a esta rota');
    // Senha temporária: antes de trocar, só /me, trocar senha e sair.
    const path = new URL(req.url, 'http://localhost').pathname;
    if (user.must_change_password &&
        !['/api/v1/me', '/api/v1/me/change-password', '/api/v1/auth/logout'].includes(path)) {
      throw new ApiError(403, 'password_change_required', 'Troque a senha temporária para continuar');
    }
    return { user, token };
  }

  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
    routes.push({ method, regex, keys, handler });
  };

  // ---- público / auth ----
  route('GET', '/health', async (req, res) => send(res, 200, { ok: true, service: 'entregadores-de-elite-backend' }));
  route('POST', '/api/v1/auth/register', async (req, res) => send(res, 201, svc.register(await readBody(req))));
  route('POST', '/api/v1/auth/login', async (req, res) => {
    const ip = req.socket.remoteAddress || 'local';
    const attempts = loginAttempts.get(ip) || { count: 0, until: 0 };
    if (attempts.until > Date.now()) throw new ApiError(429, 'rate_limited', 'Muitas tentativas. Aguarde um minuto.');
    const body = await readBody(req);
    try {
      const result = svc.login(body.email, body.password);
      loginAttempts.delete(ip);
      send(res, 200, result);
    } catch (err) {
      attempts.count += 1;
      if (attempts.count >= 10) { attempts.until = Date.now() + 60000; attempts.count = 0; }
      loginAttempts.set(ip, attempts);
      throw err;
    }
  });
  route('POST', '/api/v1/auth/logout', async (req, res) => {
    const { token } = auth(req);
    send(res, 200, svc.logout(token));
  });
  route('POST', '/api/v1/auth/forgot-password', async (req, res) => {
    const ip = req.socket.remoteAddress || 'local';
    const attempts = loginAttempts.get('forgot:' + ip) || { count: 0, until: 0 };
    if (attempts.until > Date.now()) throw new ApiError(429, 'rate_limited', 'Muitas tentativas. Aguarde um minuto.');
    attempts.count += 1;
    if (attempts.count >= 5) { attempts.until = Date.now() + 60000; attempts.count = 0; }
    loginAttempts.set('forgot:' + ip, attempts);
    const body = await readBody(req);
    send(res, 200, svc.requestPasswordReset(body.email));
  });
  route('POST', '/api/v1/me/change-password', async (req, res) => {
    const { user, token } = auth(req);
    send(res, 200, svc.changeOwnPassword(user, token, await readBody(req)));
  });
  route('GET', '/api/v1/me', async (req, res) => {
    const { user } = auth(req);
    send(res, 200, svc.publicUser(user));
  });
  route('GET', '/api/v1/me/score', async (req, res) => {
    const { user } = auth(req, ['operador', 'cliente']);
    const subjectType = user.role === 'operador' ? 'operador' : 'empresa';
    const subjectId = user.role === 'operador' ? user.id : user.company_id;
    const moves = db.prepare(
      'SELECT delta, balance_after, reason, mission_id, created_at FROM score_moves WHERE subject_type = ? AND subject_id = ? ORDER BY created_at DESC LIMIT 200',
    ).all(subjectType, subjectId);
    const current = svc.publicUser(user).score;
    send(res, 200, { score: current, band: bandOf(current), moves });
  });
  route('GET', '/api/v1/me/ratings', async (req, res) => {
    const { user } = auth(req, ['operador', 'cliente']);
    send(res, 200, svc.ratingsReceived(user));
  });
  route('PATCH', '/api/v1/me/presence', async (req, res) => {
    const { user } = auth(req, ['operador']);
    send(res, 200, svc.setPresence(user, await readBody(req)));
  });
  route('GET', '/api/v1/me/earnings', async (req, res) => {
    const { user } = auth(req, ['operador']);
    send(res, 200, svc.earnings(user));
  });

  // ---- missões ----
  route('POST', '/api/v1/missions', async (req, res) => {
    const { user } = auth(req, ['cliente']);
    send(res, 201, svc.createMission(user, await readBody(req)));
  });
  route('GET', '/api/v1/missions', async (req, res, params, url) => {
    const { user } = auth(req);
    const status = url.searchParams.get('status');
    let rows;
    if (user.role === 'admin') rows = db.prepare('SELECT * FROM missions ORDER BY created_at DESC LIMIT 200').all();
    else if (user.role === 'cliente') rows = db.prepare('SELECT * FROM missions WHERE company_id = ? ORDER BY created_at DESC LIMIT 200').all(user.company_id);
    else rows = db.prepare('SELECT * FROM missions WHERE operator_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
    if (status) rows = rows.filter((m) => m.status === status);
    send(res, 200, rows.map((m) => svc.missionView(m, user)));
  });
  route('GET', '/api/v1/missions/:id', async (req, res, { id }) => {
    const { user } = auth(req);
    const mission = svc.getMission(id);
    svc.assertMissionAccess(mission, user);
    send(res, 200, svc.missionView(mission, user));
  });
  route('GET', '/api/v1/offers', async (req, res) => {
    const { user } = auth(req, ['operador']);
    send(res, 200, svc.listOffers(user));
  });
  for (const action of ['accept', 'refuse']) {
    route('POST', `/api/v1/missions/:id/${action}`, async (req, res, { id }) => {
      const { user } = auth(req, ['operador']);
      send(res, 200, action === 'accept' ? svc.acceptMission(user, id) : svc.refuseMission(user, id));
    });
  }
  for (const action of ['arrived-pickup', 'picked-up', 'arrived-customer', 'delivered']) {
    route('POST', `/api/v1/missions/:id/${action}`, async (req, res, { id }) => {
      const { user } = auth(req, ['operador']);
      send(res, 200, svc.transition(user, id, action));
    });
  }
  route('POST', '/api/v1/missions/:id/proof', async (req, res, { id }) => {
    const { user } = auth(req, ['operador']);
    send(res, 201, svc.addProof(user, id, await readBody(req)));
  });
  route('POST', '/api/v1/missions/:id/cancel', async (req, res, { id }) => {
    const { user } = auth(req, ['cliente', 'admin']);
    const body = await readBody(req);
    send(res, 200, svc.cancelMission(user, id, body.reason));
  });
  route('POST', '/api/v1/admin/missions/:id/reassign', async (req, res, { id }) => {
    const { user } = auth(req, ['admin']);
    const body = await readBody(req);
    send(res, 200, svc.reassignMission(user, id, body.operatorId));
  });
  route('POST', '/api/v1/missions/:id/rate', async (req, res, { id }) => {
    const { user } = auth(req, ['cliente', 'operador']);
    send(res, 201, svc.rate(user, id, await readBody(req)));
  });
  route('GET', '/api/v1/missions/:id/messages', async (req, res, { id }) => {
    const { user } = auth(req);
    send(res, 200, svc.listMissionMessages(user, id));
  });
  route('POST', '/api/v1/missions/:id/messages', async (req, res, { id }) => {
    const { user } = auth(req);
    send(res, 201, svc.postMissionMessage(user, id, await readBody(req)));
  });
  route('POST', '/api/v1/missions/:id/tracking', async (req, res, { id }) => {
    const { user } = auth(req, ['cliente', 'admin']);
    send(res, 201, svc.createTracking(user, id));
  });
  route('GET', '/rastreio/:token', async (req, res, { token }) => {
    send(res, 200, svc.publicTracking(decodeURIComponent(token)));
  });

  // ---- dedicado ----
  route('POST', '/api/v1/dedicated', async (req, res) => {
    const { user } = auth(req, ['cliente']);
    send(res, 201, svc.createDedicated(user, await readBody(req)));
  });
  route('GET', '/api/v1/dedicated/available', async (req, res) => {
    const { user } = auth(req, ['operador']);
    send(res, 200, svc.listDedicatedAvailable(user));
  });
  route('GET', '/api/v1/dedicated', async (req, res) => {
    const { user } = auth(req);
    let rows;
    if (user.role === 'admin') rows = db.prepare('SELECT * FROM dedicated ORDER BY starts_at DESC LIMIT 200').all();
    else if (user.role === 'cliente') rows = db.prepare('SELECT * FROM dedicated WHERE company_id = ? ORDER BY starts_at DESC').all(user.company_id);
    else rows = db.prepare('SELECT * FROM dedicated WHERE operator_id = ? ORDER BY starts_at').all(user.id);
    send(res, 200, rows.map((d) => svc.dedicatedView(d, user)));
  });
  for (const action of ['accept', 'refuse', 'cancel', 'complete']) {
    route('POST', `/api/v1/dedicated/:id/${action}`, async (req, res, { id }) => {
      const { user } = auth(req);
      const fn = { accept: svc.acceptDedicated, refuse: svc.refuseDedicated, cancel: svc.cancelDedicated, complete: svc.completeDedicated }[action];
      if (['accept', 'refuse'].includes(action) && user.role !== 'operador') throw forbidden('Só Operador');
      send(res, 200, fn(user, id));
    });
  }

  // ---- suporte ----
  route('POST', '/api/v1/support/threads', async (req, res) => {
    const { user } = auth(req, ['cliente', 'operador']);
    send(res, 201, svc.createSupportThread(user, await readBody(req)));
  });
  route('GET', '/api/v1/support/threads', async (req, res) => {
    const { user } = auth(req);
    const rows = user.role === 'admin'
      ? db.prepare('SELECT * FROM support_threads ORDER BY created_at DESC LIMIT 200').all()
      : db.prepare('SELECT * FROM support_threads WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
    send(res, 200, rows.map((t) => ({ id: t.id, subject: t.subject, status: t.status, userId: t.user_id, missionId: t.mission_id, createdAt: t.created_at })));
  });
  route('GET', '/api/v1/support/threads/:id/messages', async (req, res, { id }) => {
    const { user } = auth(req);
    svc.supportThreadAccess(user, id);
    const rows = db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at').all(id);
    send(res, 200, rows.map((m) => ({ id: m.id, senderId: m.sender_id, kind: m.kind, body: m.body, createdAt: m.created_at })));
  });
  route('POST', '/api/v1/support/threads/:id/messages', async (req, res, { id }) => {
    const { user } = auth(req);
    send(res, 201, svc.postSupportMessage(user, id, await readBody(req)));
  });
  route('POST', '/api/v1/support/threads/:id/close', async (req, res, { id }) => {
    const { user } = auth(req);
    send(res, 200, svc.closeSupportThread(user, id));
  });

  // ---- financeiro do cliente ----
  route('GET', '/api/v1/billing/invoices', async (req, res) => {
    const { user } = auth(req, ['cliente', 'admin']);
    const rows = user.role === 'admin'
      ? db.prepare('SELECT * FROM invoices ORDER BY created_at DESC LIMIT 200').all()
      : db.prepare('SELECT * FROM invoices WHERE company_id = ? ORDER BY created_at DESC').all(user.company_id);
    send(res, 200, rows.map((i) => ({
      id: i.id, companyId: i.company_id, periodStart: i.period_start, periodEnd: i.period_end,
      totalCents: i.total_cents, interestCents: i.interest_cents, status: i.status, dueAt: i.due_at, paidAt: i.paid_at,
    })));
  });

  // ---- admin ----
  route('GET', '/api/v1/admin/users', async (req, res, params, url) => {
    auth(req, ['admin']);
    const role = url.searchParams.get('role');
    const status = url.searchParams.get('status');
    let rows = db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 500').all();
    if (role) rows = rows.filter((u) => u.role === role);
    if (status) rows = rows.filter((u) => u.status === status);
    send(res, 200, rows.map((u) => svc.publicUser(u)));
  });
  for (const [action, status] of [['approve', 'aprovado'], ['block', 'bloqueado'], ['unblock', 'aprovado']]) {
    route('POST', `/api/v1/admin/users/:id/${action}`, async (req, res, { id }) => {
      const { user } = auth(req, ['admin']);
      const body = await readBody(req);
      send(res, 200, svc.setUserStatus(user, id, status, body.reason));
    });
  }
  route('POST', '/api/v1/admin/users/:id/reset-password', async (req, res, { id }) => {
    const { user } = auth(req, ['admin']);
    send(res, 200, svc.adminResetPassword(user, id, await readBody(req)));
  });
  route('GET', '/api/v1/admin/password-resets', async (req, res, params, url) => {
    auth(req, ['admin']);
    send(res, 200, svc.listPasswordResets(url.searchParams.get('status') || 'pendente'));
  });
  for (const [action, approve] of [['approve', true], ['reject', false]]) {
    route('POST', `/api/v1/admin/password-resets/:id/${action}`, async (req, res, { id }) => {
      const { user } = auth(req, ['admin']);
      send(res, 200, svc.resolvePasswordReset(user, id, approve));
    });
  }
  route('POST', '/api/v1/admin/occurrences', async (req, res) => {
    const { user } = auth(req, ['admin']);
    send(res, 201, svc.registerOccurrence(user, await readBody(req)));
  });
  route('GET', '/api/v1/admin/config', async (req, res) => { auth(req, ['admin']); send(res, 200, getConfig(db)); });
  route('PATCH', '/api/v1/admin/config', async (req, res) => {
    const { user } = auth(req, ['admin']);
    const next = setConfig(db, await readBody(req));
    svc.logEvent('config.alterada', user.id, 'config', '1');
    send(res, 200, next);
  });
  route('GET', '/api/v1/admin/dashboard', async (req, res) => {
    auth(req, ['admin']);
    const count = (sql, ...args) => db.prepare(sql).get(...args).n;
    send(res, 200, {
      operatorsOnline: count("SELECT COUNT(*) AS n FROM users WHERE role='operador' AND online=1 AND status='aprovado'"),
      missionsSearching: count("SELECT COUNT(*) AS n FROM missions WHERE status='procurando'"),
      missionsActive: count("SELECT COUNT(*) AS n FROM missions WHERE status IN ('aceita','chegou_retirada','retirado','chegou_entrega')"),
      missionsDelivered: count("SELECT COUNT(*) AS n FROM missions WHERE status='entregue'"),
      missionsNoOperator: count("SELECT COUNT(*) AS n FROM missions WHERE status='sem_operador'"),
      pendingUsers: count("SELECT COUNT(*) AS n FROM users WHERE status='pendente'"),
      pendingPasswordResets: count("SELECT COUNT(*) AS n FROM password_reset_requests WHERE status='pendente'"),
      openSupport: count("SELECT COUNT(*) AS n FROM support_threads WHERE status='aberta'"),
      overdueInvoices: count("SELECT COUNT(*) AS n FROM invoices WHERE status='atrasada'"),
    });
  });
  route('GET', '/api/v1/admin/events', async (req, res, params, url) => {
    auth(req, ['admin']);
    const entityId = url.searchParams.get('entityId');
    const type = url.searchParams.get('type');
    let rows = db.prepare('SELECT * FROM events ORDER BY created_at DESC LIMIT 500').all();
    if (entityId) rows = rows.filter((e) => e.entity_id === entityId);
    if (type) rows = rows.filter((e) => e.type === type);
    send(res, 200, rows.map((e) => ({
      id: e.id, type: e.type, actorId: e.actor_id, entityType: e.entity_type, entityId: e.entity_id,
      reason: e.reason, data: e.data ? JSON.parse(e.data) : null, createdAt: e.created_at,
    })));
  });
  route('POST', '/api/v1/admin/billing/close', async (req, res) => {
    const { user } = auth(req, ['admin']);
    send(res, 201, svc.closeBilling(user, await readBody(req)));
  });
  route('POST', '/api/v1/admin/billing/invoices/:id/paid', async (req, res, { id }) => {
    const { user } = auth(req, ['admin']);
    send(res, 200, svc.markInvoicePaid(user, id));
  });
  route('POST', '/api/v1/admin/payouts/close', async (req, res) => {
    const { user } = auth(req, ['admin']);
    send(res, 201, svc.closePayouts(user, await readBody(req)));
  });
  route('POST', '/api/v1/admin/payouts/:id/paid', async (req, res, { id }) => {
    const { user } = auth(req, ['admin']);
    send(res, 200, svc.markPayoutPaid(user, id));
  });
  route('POST', '/api/v1/admin/sweep', async (req, res) => {
    auth(req, ['admin']);
    send(res, 200, svc.sweep());
  });

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') { // preflight do navegador/WebView
        res.writeHead(204, CORS);
        res.end();
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = url.pathname.match(r.regex);
        if (!match) continue;
        const params = {};
        r.keys.forEach((key, i) => { params[key] = match[i + 1]; });
        await r.handler(req, res, params, url);
        return;
      }
      throw notFound('Rota não encontrada');
    } catch (err) {
      if (err instanceof ApiError) send(res, err.status, { error: { code: err.code, message: err.message } });
      else {
        console.error(err);
        send(res, 500, { error: { code: 'internal', message: 'Erro interno' } });
      }
    }
  });

  return { server, db, services: svc };
}
