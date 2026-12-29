// Testes de integração do back-end: servidor real em porta efêmera, relógio controlado.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { bandOf, bandOrder, priceMission, waitCharge, refusalDelta, lateInterestCents } from '../src/domain.js';
import { DEFAULT_CONFIG } from '../src/db.js';

let clock = new Date('2026-12-28T12:00:00');
const advanceMin = (min) => { clock = new Date(clock.getTime() + min * 60000); };
const advanceSec = (sec) => { clock = new Date(clock.getTime() + sec * 1000); };

const { server, db, services } = createApp({ dbPath: ':memory:', now: () => clock });
let base;
before(async () => {
  services.seedAdmin('admin@elite.test', 'senha-admin-123', 'Edu');
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function api(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const adminLogin = async () => (await api('POST', '/api/v1/auth/login', { body: { email: 'admin@elite.test', password: 'senha-admin-123' } })).data.token;

let seq = 0;
async function makeUser(role, { score, online = false, companyName } = {}) {
  seq += 1;
  const email = `${role}${seq}@elite.test`;
  const reg = await api('POST', '/api/v1/auth/register', {
    body: {
      role, name: `${role} ${seq}`, email, password: 'senha-forte-123',
      companyName: companyName || `Empresa ${seq}`, vehicle: 'moto',
      cpf: `cpf-${seq}`, phone: `phone-${seq}`, plate: role === 'operador' ? `PLT${seq}` : undefined,
      lat: -25.4284, lng: -49.2733,
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  const admin = await adminLogin();
  const approved = await api('POST', `/api/v1/admin/users/${reg.data.id}/approve`, { token: admin, body: {} });
  assert.equal(approved.status, 200);
  if (score !== undefined) {
    if (role === 'operador') db.prepare('UPDATE users SET score = ? WHERE id = ?').run(score, reg.data.id);
    else db.prepare('UPDATE companies SET score = ? WHERE id = (SELECT company_id FROM users WHERE id = ?)').run(score, reg.data.id);
  }
  const login = await api('POST', '/api/v1/auth/login', { body: { email, password: 'senha-forte-123' } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  if (online) await api('PATCH', '/api/v1/me/presence', { token: login.data.token, body: { online: true, lat: -25.4284, lng: -49.2733 } });
  return { id: reg.data.id, email, token: login.data.token, user: login.data.user };
}
const missionBody = (extra = {}) => ({
  category: 'loja', km: 2,
  pickup: { address: 'Rua A, 100, Centro', lat: -25.4284, lng: -49.2733 },
  dropoff: { address: 'Rua B, 200, Batel', lat: -25.44, lng: -49.29 },
  ...extra,
});
const setAllOffline = () => db.prepare("UPDATE users SET online = 0 WHERE role = 'operador'").run();

// ---------- regras puras ----------
test('domínio: faixas, escadinha, preço, espera, recusa, juros', () => {
  assert.equal(bandOf(850), 'elite'); assert.equal(bandOf(849.99), 'alto');
  assert.equal(bandOf(600), 'medio'); assert.equal(bandOf(599), 'baixo');
  assert.deepEqual(bandOrder(900), ['elite', 'alto', 'medio', 'baixo']);
  assert.deepEqual(bandOrder(700), ['medio', 'alto', 'elite', 'baixo']);
  assert.deepEqual(bandOrder(500), ['baixo', 'medio', 'alto', 'elite']);
  const loja = priceMission(DEFAULT_CONFIG, { category: 'loja', km: 2 });
  assert.deepEqual(loja, { priceCents: 1500, operatorCents: 900, appCents: 600 });
  const premium = priceMission(DEFAULT_CONFIG, { category: 'premium', km: 7 });
  assert.equal(premium.priceCents, 3100);
  const wait = waitCharge(DEFAULT_CONFIG, 12 * 60, 2);
  assert.equal(wait.totalCents, 1000); assert.equal(wait.operatorCents, 700);
  assert.equal(wait.clientScoreDelta, -10);
  assert.equal(refusalDelta({ urgent: false, expired: false, streakBefore: 0 }), -2);
  assert.equal(refusalDelta({ urgent: true, expired: true, streakBefore: 2 }), -16);
  assert.equal(lateInterestCents(10000, 2, 10), 2100);
});

// ---------- auth / papéis ----------
test('auth: cadastro pendente não entra, aprovação libera, papel é checado', async () => {
  const reg = await api('POST', '/api/v1/auth/register', {
    body: { role: 'operador', name: 'Pendente', email: 'pendente@elite.test', password: 'senha-forte-123', vehicle: 'moto' },
  });
  assert.equal(reg.status, 201);
  const denied = await api('POST', '/api/v1/auth/login', { body: { email: 'pendente@elite.test', password: 'senha-forte-123' } });
  assert.equal(denied.status, 403);
  const wrong = await api('POST', '/api/v1/auth/login', { body: { email: 'admin@elite.test', password: 'errada-123456' } });
  assert.equal(wrong.status, 401);
  const noToken = await api('GET', '/api/v1/me');
  assert.equal(noToken.status, 401);
  const operador = await makeUser('operador');
  const forbiddenRes = await api('POST', '/api/v1/missions', { token: operador.token, body: missionBody() });
  assert.equal(forbiddenRes.status, 403);
  const dup = await api('POST', '/api/v1/auth/register', {
    body: { role: 'operador', name: 'Dup', email: 'dup@elite.test', password: 'senha-forte-123', vehicle: 'moto', cpf: operador.user ? db.prepare('SELECT cpf FROM users WHERE id = ?').get(operador.id).cpf : 'x' },
  });
  assert.equal(dup.status, 409);
});

// ---------- fluxo completo + escadinha + dinheiro + score ----------
let flowClient; let flowOperator; let flowMission; let trackingToken;
test('escadinha: cliente Elite oferece Elite primeiro, recusa desce pra Médio', async () => {
  setAllOffline();
  flowClient = await makeUser('cliente', { score: 850 });
  const elite = await makeUser('operador', { score: 900, online: true });
  flowOperator = await makeUser('operador', { score: 700, online: true });
  const created = await api('POST', '/api/v1/missions', {
    token: flowClient.token,
    body: missionBody({ deadlineAt: new Date(clock.getTime() + 60 * 60000).toISOString() }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  flowMission = created.data;
  assert.equal(flowMission.totalCents, 1500);
  assert.equal(flowMission.operatorCents, undefined, 'cliente não vê líquido do Operador');

  const eliteOffers = await api('GET', '/api/v1/offers', { token: elite.token });
  assert.equal(eliteOffers.data.length, 1);
  assert.equal(eliteOffers.data[0].mission.yourEarningsCents, 900);
  assert.equal(eliteOffers.data[0].mission.priceCents, undefined, 'Operador não vê preço da empresa');
  const medioOffers = await api('GET', '/api/v1/offers', { token: flowOperator.token });
  assert.equal(medioOffers.data.length, 0, 'Médio não recebe enquanto Elite não recusou');

  const refused = await api('POST', `/api/v1/missions/${flowMission.id}/refuse`, { token: elite.token, body: {} });
  assert.equal(refused.status, 200);
  const eliteScore = await api('GET', '/api/v1/me/score', { token: elite.token });
  assert.equal(eliteScore.data.score, 898, 'recusa −2');
  const afterRefuse = await api('GET', '/api/v1/offers', { token: flowOperator.token });
  assert.equal(afterRefuse.data.length, 1, 'desceu a escadinha até o Médio');
  await api('PATCH', '/api/v1/me/presence', { token: elite.token, body: { online: false } });
});

test('missão completa: estados validados, espera paga, comprovante, carteira, score', async () => {
  const accepted = await api('POST', `/api/v1/missions/${flowMission.id}/accept`, { token: flowOperator.token, body: {} });
  assert.equal(accepted.status, 200);
  const skip = await api('POST', `/api/v1/missions/${flowMission.id}/delivered`, { token: flowOperator.token, body: {} });
  assert.equal(skip.status, 409, 'não pula estado');

  const tracking = await api('POST', `/api/v1/missions/${flowMission.id}/tracking`, { token: flowClient.token, body: {} });
  assert.equal(tracking.status, 201);
  trackingToken = tracking.data.token;
  const pub = await api('GET', `/rastreio/${trackingToken}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.data.status, 'aceita');
  assert.equal(pub.data.priceCents, undefined);

  const chat = await api('POST', `/api/v1/missions/${flowMission.id}/messages`, { token: flowClient.token, body: { body: 'Produto pronto na recepção' } });
  assert.equal(chat.status, 201);

  await api('POST', `/api/v1/missions/${flowMission.id}/arrived-pickup`, { token: flowOperator.token, body: {} });
  advanceMin(12); // espera na retirada: 12 min, tolerância 2 → 10 min pagos
  await api('POST', `/api/v1/missions/${flowMission.id}/picked-up`, { token: flowOperator.token, body: {} });
  await api('POST', `/api/v1/missions/${flowMission.id}/arrived-customer`, { token: flowOperator.token, body: {} });
  const noProof = await api('POST', `/api/v1/missions/${flowMission.id}/delivered`, { token: flowOperator.token, body: {} });
  assert.equal(noProof.status, 409, 'sem comprovante não finaliza');
  const proof = await api('POST', `/api/v1/missions/${flowMission.id}/proof`, {
    token: flowOperator.token,
    body: { kind: 'foto', receiverName: 'Maria', contentBase64: Buffer.from('foto-fake').toString('base64') },
  });
  assert.equal(proof.status, 201);
  const delivered = await api('POST', `/api/v1/missions/${flowMission.id}/delivered`, { token: flowOperator.token, body: {} });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  assert.equal(delivered.data.yourEarningsCents, 1600, '900 da missão + 700 da espera');

  const earnings = await api('GET', '/api/v1/me/earnings', { token: flowOperator.token });
  assert.equal(earnings.data.walletBalanceCents, 1600);
  const opScore = await api('GET', '/api/v1/me/score', { token: flowOperator.token });
  // 700 +1 aceite rápido +2 prazo +5 adiantado (teto) +0,5 comprovante
  assert.equal(opScore.data.score, 708.5);
  const clientScore = await api('GET', '/api/v1/me/score', { token: flowClient.token });
  assert.equal(clientScore.data.score, 840, '850 −10 da espera além da tolerância');

  const chatAfter = await api('GET', `/api/v1/missions/${flowMission.id}/messages`, { token: flowClient.token });
  assert.equal(chatAfter.status, 410, 'chat some ao finalizar');
});

test('avaliação cega: motivo obrigatório, score na hora, lista só na segunda', async () => {
  const noReason = await api('POST', `/api/v1/missions/${flowMission.id}/rate`, {
    token: flowClient.token, body: { stars: 5, reasons: [] },
  });
  assert.equal(noReason.status, 400);
  const rated = await api('POST', `/api/v1/missions/${flowMission.id}/rate`, {
    token: flowClient.token, body: { stars: 5, reasons: ['rápido', 'educado'], comment: 'segredo' },
  });
  assert.equal(rated.status, 201);
  const dup = await api('POST', `/api/v1/missions/${flowMission.id}/rate`, {
    token: flowClient.token, body: { stars: 5, reasons: ['rápido'] },
  });
  assert.equal(dup.status, 409);
  const opScore = await api('GET', '/api/v1/me/score', { token: flowOperator.token });
  assert.equal(opScore.data.score, 711.5, '+3 das 5 estrelas na hora');
  const received = await api('GET', '/api/v1/me/ratings', { token: flowOperator.token });
  assert.equal(received.data.length, 0, 'ainda não aparece pro avaliado');
  const back = clock;
  clock = new Date('2027-01-04T00:00:01'); // segunda 00:00
  const visible = await api('GET', '/api/v1/me/ratings', { token: flowOperator.token });
  assert.equal(visible.data.length, 1);
  assert.equal(visible.data[0].comment, undefined);
  assert.equal(visible.data[0].raterId, undefined);
  clock = back;
});

// ---------- cancelamento ----------
test('cancelamento: cliente só antes do aceite; suporte cancela sem penalidade', async () => {
  setAllOffline();
  const client = await makeUser('cliente', { score: 700 });
  const operator = await makeUser('operador', { score: 700, online: true });
  const created = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  await api('POST', `/api/v1/missions/${created.data.id}/accept`, { token: operator.token, body: {} });
  const clientCancel = await api('POST', `/api/v1/missions/${created.data.id}/cancel`, { token: client.token, body: {} });
  assert.equal(clientCancel.status, 403);
  const admin = await adminLogin();
  const supportCancel = await api('POST', `/api/v1/missions/${created.data.id}/cancel`, { token: admin, body: { reason: 'Cliente pediu no suporte' } });
  assert.equal(supportCancel.status, 200);
  const score = await api('GET', '/api/v1/me/score', { token: operator.token });
  assert.equal(score.data.score, 701, 'só o +1 do aceite rápido, sem penalidade');
});

// ---------- expiração e pausa ----------
test('expiração perde o dobro e a escadinha anda', async () => {
  setAllOffline();
  const client = await makeUser('cliente', { score: 700 });
  const first = await makeUser('operador', { score: 720, online: true });
  const second = await makeUser('operador', { score: 710, online: true });
  const created = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  let offers = await api('GET', '/api/v1/offers', { token: first.token });
  assert.equal(offers.data.length, 1, 'maior score da faixa primeiro');
  advanceSec(11); // oferta de 10s expirou
  const admin = await adminLogin();
  await api('POST', '/api/v1/admin/sweep', { token: admin, body: {} });
  const score = await api('GET', '/api/v1/me/score', { token: first.token });
  assert.equal(score.data.score, 716, 'expiração −4 (dobro da recusa)');
  offers = await api('GET', '/api/v1/offers', { token: second.token });
  assert.equal(offers.data.length, 1, 'próximo da faixa recebeu');
});

test('5 recusas seguidas: Fora de operação 10 min; recusou de novo: 15 min', async () => {
  setAllOffline();
  const client = await makeUser('cliente', { score: 700 });
  const operator = await makeUser('operador', { score: 700, online: true });
  for (let i = 0; i < 5; i++) {
    const created = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
    const refused = await api('POST', `/api/v1/missions/${created.data.id}/refuse`, { token: operator.token, body: {} });
    assert.equal(refused.status, 200);
  }
  let me = await api('GET', '/api/v1/me', { token: operator.token });
  assert.ok(me.data.pausedUntil, 'pausado');
  let score = await api('GET', '/api/v1/me/score', { token: operator.token });
  assert.equal(score.data.score, 675, '700 −20 das recusas com peso crescente −5 da pausa');
  const during = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  assert.equal(during.data.status, 'sem_operador', 'pausado não recebe oferta');
  advanceMin(11);
  const again = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  const offers = await api('GET', '/api/v1/offers', { token: operator.token });
  assert.equal(offers.data.filter((o) => o.mission.id === again.data.id).length, 1, 'voltou online sozinho após a pausa curta');
  await api('POST', `/api/v1/missions/${again.data.id}/refuse`, { token: operator.token, body: {} });
  me = await api('GET', '/api/v1/me', { token: operator.token });
  const pauseMin = (new Date(me.data.pausedUntil) - clock) / 60000;
  assert.ok(pauseMin > 14 && pauseMin <= 15, `segunda pausa de 15 min (foi ${pauseMin})`);
  score = await api('GET', '/api/v1/me/score', { token: operator.token });
  assert.equal(score.data.score, 663, '675 −2 recusa −10 da segunda pausa');
});

// ---------- dedicado ----------
test('dedicado: mesma faixa, cumprir paga e pontua; cancelar <1h perde 25', async () => {
  setAllOffline();
  const client = await makeUser('cliente', { score: 700 });
  const operator = await makeUser('operador', { score: 700, online: true });
  const elite = await makeUser('operador', { score: 900, online: true });
  const start = new Date(clock.getTime() + 24 * 3600000);
  const created = await api('POST', '/api/v1/dedicated', {
    token: client.token,
    body: { startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 2 * 3600000).toISOString() },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.totalCents, 7000);
  const eliteList = await api('GET', '/api/v1/dedicated/available', { token: elite.token });
  assert.equal(eliteList.data.length, 0, 'Elite não vê dedicado de cliente Médio na primeira faixa');
  const list = await api('GET', '/api/v1/dedicated/available', { token: operator.token });
  assert.equal(list.data.length, 1);
  await api('POST', `/api/v1/dedicated/${created.data.id}/accept`, { token: operator.token, body: {} });
  const done = await api('POST', `/api/v1/dedicated/${created.data.id}/complete`, { token: operator.token, body: {} });
  assert.equal(done.status, 200);
  const earnings = await api('GET', '/api/v1/me/earnings', { token: operator.token });
  assert.equal(earnings.data.walletBalanceCents, 4900);
  const score = await api('GET', '/api/v1/me/score', { token: operator.token });
  assert.equal(score.data.score, 705, '+5 dedicado cumprido');

  const soon = new Date(clock.getTime() + 30 * 60000);
  const second = await api('POST', '/api/v1/dedicated', {
    token: client.token,
    body: { startsAt: soon.toISOString(), endsAt: new Date(soon.getTime() + 3600000).toISOString() },
  });
  await api('POST', `/api/v1/dedicated/${second.data.id}/accept`, { token: operator.token, body: {} });
  await api('POST', `/api/v1/dedicated/${second.data.id}/cancel`, { token: operator.token, body: {} });
  const afterCancel = await api('GET', '/api/v1/me/score', { token: operator.token });
  assert.equal(afterCancel.data.score, 680, '705 −25 cancelar <1h');
});

// ---------- suporte ----------
test('suporte: chamado, resposta do admin, fechamento com purga em 6 meses', async () => {
  const operator = await makeUser('operador');
  const other = await makeUser('operador');
  const thread = await api('POST', '/api/v1/support/threads', {
    token: operator.token, body: { subject: 'Dúvida de pagamento', body: 'Quando cai?' },
  });
  assert.equal(thread.status, 201);
  const forbiddenRes = await api('GET', `/api/v1/support/threads/${thread.data.id}/messages`, { token: other.token });
  assert.equal(forbiddenRes.status, 403);
  const admin = await adminLogin();
  await api('POST', `/api/v1/support/threads/${thread.data.id}/messages`, { token: admin, body: { body: 'Quarta ao meio-dia.' } });
  const messages = await api('GET', `/api/v1/support/threads/${thread.data.id}/messages`, { token: operator.token });
  assert.equal(messages.data.length, 2);
  const closed = await api('POST', `/api/v1/support/threads/${thread.data.id}/close`, { token: admin, body: {} });
  assert.ok(closed.data.purgeAfter);
});

// ---------- faturamento / repasse / atraso ----------
test('faturamento semanal, pagamento em dia +5, repasse ao Operador', async () => {
  const admin = await adminLogin();
  const close = await api('POST', '/api/v1/admin/billing/close', {
    token: admin, body: { periodStart: '2026-12-28T00:00:00', periodEnd: '2026-12-29T00:00:00' },
  });
  assert.equal(close.status, 201, JSON.stringify(close.data));
  const invoice = close.data.find((i) => i.totalCents === 2500);
  assert.ok(invoice, 'fatura de 1500 + 1000 de espera');
  assert.equal(new Date(invoice.dueAt).getDay(), 1, 'vencimento segunda');
  const paid = await api('POST', `/api/v1/admin/billing/invoices/${invoice.id}/paid`, { token: admin, body: {} });
  assert.equal(paid.data.onTime, true);
  const clientScore = await api('GET', '/api/v1/me/score', { token: flowClient.token });
  assert.equal(clientScore.data.score, 845, '840 +5 pagamento em dia');

  const payouts = await api('POST', '/api/v1/admin/payouts/close', {
    token: admin, body: { periodStart: '2026-12-28T00:00:00', periodEnd: '2026-12-30T00:00:00' },
  });
  const mine = payouts.data.find((p) => p.operatorId === flowOperator.id);
  assert.ok(mine && mine.totalCents >= 1600);
  const paidOut = await api('POST', `/api/v1/admin/payouts/${mine.id}/paid`, { token: admin, body: {} });
  assert.equal(paidOut.data.status, 'pago');
});

test('atraso: −10/dia + juros compostos, registrado no dossiê', async () => {
  setAllOffline();
  const client = await makeUser('cliente', { score: 850 });
  const operator = await makeUser('operador', { score: 850, online: true });
  const created = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  await api('POST', `/api/v1/missions/${created.data.id}/accept`, { token: operator.token, body: {} });
  await api('POST', `/api/v1/missions/${created.data.id}/arrived-pickup`, { token: operator.token, body: {} });
  await api('POST', `/api/v1/missions/${created.data.id}/picked-up`, { token: operator.token, body: {} });
  await api('POST', `/api/v1/missions/${created.data.id}/arrived-customer`, { token: operator.token, body: {} });
  await api('POST', `/api/v1/missions/${created.data.id}/proof`, {
    token: operator.token, body: { kind: 'assinatura', receiverName: 'João' },
  });
  await api('POST', `/api/v1/missions/${created.data.id}/delivered`, { token: operator.token, body: {} });
  const admin = await adminLogin();
  const day = clock.toISOString().slice(0, 10);
  const close = await api('POST', '/api/v1/admin/billing/close', {
    token: admin,
    body: { periodStart: `${day}T00:00:00`, periodEnd: new Date(clock.getTime() + 86400000).toISOString() },
  });
  const invoice = close.data[0];
  assert.ok(invoice);
  clock = new Date(new Date(invoice.dueAt).getTime() + 36 * 3600000); // 1,5 dia após o vencimento
  await api('POST', '/api/v1/admin/sweep', { token: admin, body: {} });
  const invoices = await api('GET', '/api/v1/billing/invoices', { token: client.token });
  const late = invoices.data.find((i) => i.id === invoice.id);
  assert.equal(late.status, 'atrasada');
  assert.ok(late.interestCents > 0, 'juros aplicados');
  const score = await api('GET', '/api/v1/me/score', { token: client.token });
  assert.ok(score.data.score <= 852 - 20, `score caiu pelo atraso (foi ${score.data.score})`);
  const events = await api('GET', `/api/v1/admin/events?type=fatura.atrasada`, { token: admin });
  assert.ok(events.data.length >= 1, 'evento registrado');
});

test('rastreio expirado e dashboard do admin', async () => {
  const pub = await api('GET', `/rastreio/${trackingToken}`);
  assert.equal(pub.status, 404, 'token vencido não responde');
  const admin = await adminLogin();
  const dash = await api('GET', '/api/v1/admin/dashboard', { token: admin });
  assert.equal(dash.status, 200);
  assert.ok(dash.data.missionsDelivered >= 2);
  const health = await api('GET', '/health');
  assert.equal(health.data.ok, true);
});

test('senhas: esqueci -> admin aprova -> temporária -> troca obrigatória', async () => {
  const op = await makeUser('operador');
  // resposta genérica: e-mail inexistente responde igual (não vaza cadastro)
  const ghost = await api('POST', '/api/v1/auth/forgot-password', { body: { email: 'ninguem@elite.test' } });
  assert.equal(ghost.status, 200);
  const ask = await api('POST', '/api/v1/auth/forgot-password', { body: { email: op.email } });
  assert.equal(ask.status, 200);
  assert.equal(ask.data.message, ghost.data.message);
  // pedir de novo não duplica o pedido pendente
  await api('POST', '/api/v1/auth/forgot-password', { body: { email: op.email } });
  const admin = await adminLogin();
  const pending = await api('GET', '/api/v1/admin/password-resets', { token: admin });
  const mine = pending.data.filter((r) => r.user && r.user.id === op.id);
  assert.equal(mine.length, 1, 'um pedido pendente só');
  // cliente/operador não acessa a fila do admin
  assert.equal((await api('GET', '/api/v1/admin/password-resets', { token: op.token })).status, 403);
  const approved = await api('POST', `/api/v1/admin/password-resets/${mine[0].id}/approve`, { token: admin, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const temp = approved.data.temporaryPassword;
  assert.ok(temp && temp.length >= 8, 'temporária gerada');
  // senha antiga morreu e sessão antiga caiu
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: op.email, password: 'senha-forte-123' } })).status, 401);
  assert.equal((await api('GET', '/api/v1/me', { token: op.token })).status, 401);
  // temporária entra, mas só pra trocar a senha
  const login = await api('POST', '/api/v1/auth/login', { body: { email: op.email, password: temp } });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.mustChangePassword, true);
  const blocked = await api('GET', '/api/v1/missions', { token: login.data.token });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, 'password_change_required');
  // trocar exige a atual certa e senha nova forte/diferente
  assert.equal((await api('POST', '/api/v1/me/change-password', {
    token: login.data.token, body: { currentPassword: 'errada-123', newPassword: 'nova-senha-456' },
  })).status, 401);
  assert.equal((await api('POST', '/api/v1/me/change-password', {
    token: login.data.token, body: { currentPassword: temp, newPassword: 'curta' },
  })).status, 400);
  const changed = await api('POST', '/api/v1/me/change-password', {
    token: login.data.token, body: { currentPassword: temp, newPassword: 'nova-senha-456' },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.user.mustChangePassword, false);
  assert.equal((await api('GET', '/api/v1/missions', { token: login.data.token })).status, 200, 'liberado após trocar');
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: op.email, password: temp } })).status, 401, 'temporária não vale mais');
  // banco e registro sem senha em texto puro
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(op.id);
  assert.ok(row.password_hash.startsWith('scrypt:') && !row.password_hash.includes('nova-senha'));
  const events = await api('GET', '/api/v1/admin/events?type=usuario.senha_redefinida_admin', { token: admin });
  assert.ok(events.data.length >= 1);
  assert.ok(!JSON.stringify(events.data).includes(temp), 'temporária fora do registro');
});

test('senhas: admin redefine direto e troca a própria', async () => {
  const client = await makeUser('cliente');
  const admin = await adminLogin();
  // admin define a senha (sem temporária na resposta) e troca continua obrigatória
  const set = await api('POST', `/api/v1/admin/users/${client.id}/reset-password`, {
    token: admin, body: { newPassword: 'senha-do-admin-1' },
  });
  assert.equal(set.status, 200);
  assert.equal(set.data.temporaryPassword, undefined);
  const login = await api('POST', '/api/v1/auth/login', { body: { email: client.email, password: 'senha-do-admin-1' } });
  assert.equal(login.data.user.mustChangePassword, true);
  // admin não redefine senha de admin por essa rota
  const meAdmin = await api('GET', '/api/v1/me', { token: admin });
  assert.equal((await api('POST', `/api/v1/admin/users/${meAdmin.data.id}/reset-password`, {
    token: admin, body: {},
  })).status, 403);
  // admin troca a própria com a atual (e volta pra não quebrar os outros testes)
  const swap = await api('POST', '/api/v1/me/change-password', {
    token: admin, body: { currentPassword: 'senha-admin-123', newPassword: 'senha-admin-999' },
  });
  assert.equal(swap.status, 200);
  assert.equal((await api('POST', '/api/v1/auth/login', {
    body: { email: 'admin@elite.test', password: 'senha-admin-123' },
  })).status, 401);
  const back = await api('POST', '/api/v1/me/change-password', {
    token: admin, body: { currentPassword: 'senha-admin-999', newPassword: 'senha-admin-123' },
  });
  assert.equal(back.status, 200);
  // recusar pedido fecha sem mexer na senha
  await api('POST', '/api/v1/auth/forgot-password', { body: { email: client.email } });
  const pending = await api('GET', '/api/v1/admin/password-resets', { token: admin });
  const reqRow = pending.data.find((r) => r.user && r.user.id === client.id);
  assert.ok(reqRow, 'pedido na fila');
  const rejected = await api('POST', `/api/v1/admin/password-resets/${reqRow.id}/reject`, { token: admin, body: {} });
  assert.equal(rejected.data.status, 'recusado');
  assert.equal((await api('POST', `/api/v1/admin/password-resets/${reqRow.id}/approve`, { token: admin, body: {} })).status, 409);
});

test('admin realoca missão e vê telefone/posição do Operador', async () => {
  setAllOffline();
  const client = await makeUser('cliente');
  const op1 = await makeUser('operador', { online: true });
  const op2 = await makeUser('operador', { online: true });
  const admin = await adminLogin();
  const created = await api('POST', '/api/v1/missions', { token: client.token, body: missionBody() });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const mid = created.data.id;
  // cliente não realoca; admin realoca pra op2
  assert.equal((await api('POST', `/api/v1/admin/missions/${mid}/reassign`, {
    token: client.token, body: { operatorId: op2.id },
  })).status, 403);
  const moved = await api('POST', `/api/v1/admin/missions/${mid}/reassign`, {
    token: admin, body: { operatorId: op2.id },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.equal(moved.data.status, 'aceita');
  assert.equal(moved.data.operator.id, op2.id);
  assert.ok(moved.data.operator.phone, 'admin vê telefone do Operador');
  assert.equal(moved.data.operator.lat, -25.4284);
  // cliente NÃO vê telefone/posição do Operador
  const clientView = await api('GET', `/api/v1/missions/${mid}`, { token: client.token });
  assert.equal(clientView.data.operator.phone, undefined);
  assert.equal(clientView.data.operator.lat, undefined);
  // missão encerrada não realoca
  await api('POST', `/api/v1/missions/${mid}/cancel`, { token: admin, body: {} });
  assert.equal((await api('POST', `/api/v1/admin/missions/${mid}/reassign`, {
    token: admin, body: { operatorId: op1.id },
  })).status, 409);
});
