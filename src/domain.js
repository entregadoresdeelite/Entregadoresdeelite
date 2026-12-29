// Regras de negócio puras (SCORE.md / IDEIA.md) — sem banco, sem HTTP.
// Cada regra existe uma vez só, aqui. Testável isolada.
import { round2, distanceKm } from './util.js';

export const BANDS = ['elite', 'alto', 'medio', 'baixo'];
export function bandOf(score) {
  if (score >= 850) return 'elite';
  if (score >= 750) return 'alto';
  if (score >= 600) return 'medio';
  return 'baixo';
}
export const BAND_LABEL = { elite: 'Elite', alto: 'Alto', medio: 'Médio', baixo: 'Baixo' };

// Escadinha: começa na faixa do cliente, degrau a degrau.
// Cliente Elite desce (Alto → Médio → Baixo); cliente abaixo sobe primeiro
// e depois desce pelas restantes — ninguém fica sem atendimento, mas a
// prioridade é sempre da faixa compatível. Duas rodadas no total.
export function bandOrder(clientScore) {
  const start = bandOf(clientScore);
  const idx = BANDS.indexOf(start);
  if (start === 'elite') return [...BANDS];
  const up = BANDS.slice(0, idx).reverse(); // faixas acima, da mais próxima pra mais alta
  const down = BANDS.slice(idx + 1); // faixas abaixo
  return [start, ...up, ...down];
}

// Quantos Operadores recebem oferta individual, um a um, antes de abrir pra faixa toda.
export const INDIVIDUAL_OFFERS_PER_BAND = { elite: 5, alto: 4, medio: 3, baixo: 1 };

// Ordena Operadores de uma faixa: maior score primeiro (decimal desempata),
// empate de score: mais perto do ponto A.
export function sortOperators(operators, pickup) {
  return [...operators].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return distanceKm(a, pickup) - distanceKm(b, pickup);
  });
}

// Preço calculado no servidor — o app nunca decide valor.
export function priceMission(config, { category, km, stops = 0 }) {
  const extraKm = (included) => Math.max(0, km - included);
  let priceCents;
  let operatorCents;
  if (category === 'premium') {
    priceCents = config.premiumBaseCents + Math.round(extraKm(config.premiumIncludedKm) * config.premiumPerKmCents);
    operatorCents = Math.round((priceCents * config.premiumOperatorPct) / 100);
  } else {
    priceCents = config.lojaBaseCents + Math.round(extraKm(config.lojaIncludedKm) * config.lojaPerKmCents);
    operatorCents = Math.max(config.operatorMinCents, Math.round((priceCents * config.lojaOperatorPct) / 100));
  }
  priceCents += stops * config.stopFeeCents;
  operatorCents += Math.round(stops * config.stopFeeCents * 0.7);
  if (operatorCents > priceCents) operatorCents = priceCents;
  return { priceCents, operatorCents, appCents: priceCents - operatorCents };
}

// Espera além da tolerância: R$1/min prorrateado por segundo, 70% Operador / 30% app.
// Score do cliente cai −1,00/min por segundo além da tolerância.
export function waitCharge(config, waitedSeconds, toleranceMin) {
  const billableSeconds = Math.max(0, waitedSeconds - toleranceMin * 60);
  const totalCents = Math.round((billableSeconds / 60) * config.waitPerMinCents);
  const operatorCents = Math.round((totalCents * config.waitOperatorPct) / 100);
  return {
    billableSeconds,
    totalCents,
    operatorCents,
    appCents: totalCents - operatorCents,
    clientScoreDelta: round2(-(billableSeconds / 60)),
  };
}

// Pontos de avaliação (os dois lados, mesma tabela).
export function starsDelta(stars) {
  return { 5: 3, 4: 1, 3: -1, 2: -3, 1: -6 }[stars] ?? 0;
}

// Recusa/expiração: expiração perde o dobro; sequência seguida pesa ×1, ×1,5, ×2...
export function refusalDelta({ urgent, expired, streakBefore }) {
  const base = urgent ? 4 : 2;
  const multiplier = 1 + streakBefore * 0.5;
  return round2(-base * (expired ? 2 : 1) * multiplier);
}

// Pausa "Fora de operação": 5 seguidas → 10 min; voltou e recusou → 15 min;
// recusou de novo → resto do dia. A pausa em si perde pontos.
export function pauseForStage(config, stage, now) {
  if (stage === 1) return { minutes: config.pauseMinutesStage1, scoreDelta: -5 };
  if (stage === 2) return { minutes: config.pauseMinutesStage2, scoreDelta: -10 };
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  return { minutes: Math.max(1, Math.round((midnight - new Date(now)) / 60000)), scoreDelta: -20 };
}

// Juros de atraso: 10%/dia compostos sobre o total em aberto.
export function lateInterestCents(totalCents, days, pctPerDay) {
  if (days <= 0) return 0;
  return Math.round(totalCents * (Math.pow(1 + pctPerDay / 100, days) - 1));
}

// Dedicado: preço por hora de bloco (pacotes do app: 1h R$40 ... 8h R$220).
export function priceDedicated(hours) {
  const table = { 1: 4000, 2: 7000, 3: 9500, 4: 12000, 5: 14500, 6: 17000, 7: 19500, 8: 22000 };
  const whole = Math.min(8, Math.max(1, Math.ceil(hours)));
  const priceCents = table[whole];
  return { priceCents, operatorCents: Math.round(priceCents * 0.7) };
}
