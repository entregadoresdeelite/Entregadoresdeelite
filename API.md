# API — Entregadores de Elite (v1)

Base: `/api/v1` · Auth: `Authorization: Bearer <token>` (exceto cadastro/login/rastreio)
Papéis: `admin`, `cliente`, `operador`. Erros: `{ "error": { "code", "message" } }`.
Valores em **centavos**. Operador só vê o líquido dele; cliente só o total dele.

## Auth e perfil
- `POST /auth/register` `{role: cliente|operador, name, email, password, companyName?, vehicle?, cpf?, phone?, plate?}` → 201 pendente (admin aprova)
- `POST /auth/login` `{email, password}` → `{token, user}` · `POST /auth/logout`
- `GET /me` · `GET /me/score` (score, faixa, demonstrativo) · `GET /me/ratings` (avaliação cega)
- `PATCH /me/presence` (Operador) `{online, lat, lng}` · `GET /me/earnings` (Operador)
- `POST /me/change-password` `{currentPassword, newPassword}` — qualquer papel (admin incluso); derruba as outras sessões
- `POST /auth/forgot-password` `{email}` — sem e-mail ainda: pedido cai pro admin aprovar; resposta sempre genérica (não vaza cadastro)
- Senha temporária (`mustChangePassword: true` no usuário): login entra, mas só `/me`, trocar senha e sair funcionam até trocar (403 `password_change_required` no resto)

## Missões
- `POST /missions` (cliente) `{category: premium|loja, km, urgent?, pickup:{address,lat,lng}, dropoff:{...}, stops?, deadlineAt?, obs?}` → preço do servidor + escadinha dispara
- `GET /missions?status=` · `GET /missions/:id` (só dono/participante/admin)
- `GET /offers` (Operador) — ofertas ativas com valor líquido e expiração
- `POST /missions/:id/accept|refuse` (Operador com oferta ativa)
- `POST /missions/:id/arrived-pickup|picked-up|arrived-customer|delivered` (estados validados)
- `POST /missions/:id/proof` `{kind: foto|assinatura, receiverName?, contentBase64?}` (obrigatório pra finalizar)
- `POST /missions/:id/cancel` — cliente só antes do aceite; depois só admin/suporte
- `POST /missions/:id/rate` `{stars, reasons:[...], comment?}` — motivo obrigatório, uma por lado
- `GET|POST /missions/:id/messages` — chat só durante a missão (410 depois)
- `POST /missions/:id/tracking` → `{token, path, expiresAt}` · `GET /rastreio/:token` (público, sem preço/documento)

## Dedicado
- `POST /dedicated` (cliente) `{startsAt, endsAt}` · `GET /dedicated` (agenda/lista)
- `GET /dedicated/available` (Operador, só faixa atual da escadinha)
- `POST /dedicated/:id/accept|refuse|cancel|complete` (recusar não afeta score)

## Suporte e financeiro
- `POST|GET /support/threads` · `GET|POST /support/threads/:id/messages` · `POST /support/threads/:id/close`
- `GET /billing/invoices` (cliente/admin)

## Admin
- `GET /admin/users?role=&status=` · `POST /admin/users/:id/approve|block|unblock`
- `POST /admin/users/:id/reset-password` `{newPassword?}` — cliente/Operador; sem `newPassword` gera temporária retornada **uma única vez** (`temporaryPassword`), troca obrigatória no próximo login, sessões antigas caem. Senha de admin não muda por aqui.
- `GET /admin/password-resets?status=pendente` · `POST /admin/password-resets/:id/approve|reject` — aprovar gera temporária pro admin repassar (ex.: WhatsApp)
- `POST /admin/occurrences` `{subjectType, subjectId, description, confirmed}` (confirmada pontua)
- `GET|PATCH /admin/config` (preços, espera, oferta, pausa, vencimento, juros)
- `GET /admin/dashboard` · `GET /admin/events?entityId=&type=` (registro de tudo)
- `POST /admin/billing/close` `{periodStart, periodEnd}` · `POST /admin/billing/invoices/:id/paid`
- `POST /admin/payouts/close` `{periodStart, periodEnd}` · `POST /admin/payouts/:id/paid`
- `POST /admin/sweep` — força a varredura (expirações/atraso/purga; roda sozinha a cada 1s)
- `POST /admin/missions/:id/reassign` `{operatorId}` — admin realoca/atribui a missão pra outro Operador aprovado (registrado no dossiê); na visão do admin, `operator` traz `phone`/`lat`/`lng` (cliente/Operador não veem)
