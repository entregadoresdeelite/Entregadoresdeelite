# Entregadores de Elite — Back-end

Servidor real do app, construído e testado localmente. **Nada hospedado ainda** —
pra ligar falta conta de hospedagem do Edu (ver "O que falta pra ligar").

## Stack (escolha deliberada: simples e robusta)
- **Node.js puro** (≥22.5, recomendado 24 LTS) — **zero dependências**, nada pra
  instalar nem quebrar em atualização de pacote.
- **SQLite embutido** (`node:sqlite`, WAL) — banco em arquivo único (`data/elite.db`).
  Hospeda em qualquer VPS/Railway/Fly com volume. Se o volume um dia exigir,
  as tabelas migram pra PostgreSQL sem mudar as regras (acesso isolado em `src/db.js`).
- Senha com **scrypt** + sal; sessão por token opaco (no banco só o hash), 30 dias.
- Código limpo no padrão da v1.81: cada regra existe uma vez só (`src/domain.js`),
  serviços num lugar só (`src/services.js`), HTTP fino (`src/app.js`). Sem camadas/remendos.

## Rodar
```bash
ADMIN_EMAIL=voce@exemplo.com ADMIN_PASSWORD='senha-forte' npm start   # porta 3333
npm test                                                              # 13 testes
```
Variáveis: `PORT`, `DB_PATH`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`
(admin inicial só é criado se ainda não existir).

## O que já funciona (testado)
- Cadastro cliente/Operador com aprovação manual do admin; login no servidor;
  papel e dono do dado checados no servidor em toda rota.
- Missões com estados validados no servidor, preço calculado no servidor,
  **escadinha** por faixa de score (individual 5/4/3/1 → faixa toda → próximo
  degrau, duas rodadas), oferta de 10s, expiração = recusa dupla, peso crescente,
  pausa "Fora de operação" 10 → 15 min → resto do dia.
- Score dos dois lados com demonstrativo linha a linha; avaliação cega com motivo
  obrigatório (score na hora, lista só segunda 00:00); espera paga 70/30 com
  tolerância 2/5 min; comprovante obrigatório pra finalizar.
- Dinheiro separado por papel: Operador vê só o líquido dele, cliente só o total.
- Dedicado por faixa com rodadas de 10 min; cumprir +5, cancelar <1h −25.
- Chat da missão (some ao finalizar) e suporte com purga 6 meses após fechar.
- Faturamento semanal (vencimento segunda 12:00 configurável), pagamento em dia
  +5, atraso −10/dia + juros de 10%/dia compostos; carteira e repasse do Operador.
- Rastreio público por token longo com validade/revogação (só hash no banco).
- **Registro organizado de tudo**: tabela `events` com horário, ator, entidade e
  motivo de cada acontecimento — dossiê e base pronta pra IA depois.

## O que falta pra ligar (não existe ainda, sem promessa)
1. **Hospedagem** 24h + domínio + HTTPS (conta do Edu) e apontar o app pra API.
2. **Push FCM** (chamada invasora com app fechado) — precisa projeto Firebase.
3. **Pix/pagamento real** (PSP com webhook) — hoje fatura/repasse são registrados
   e baixados manualmente pelo admin.
4. **WhatsApp oficial** (número Business + modelos aprovados) — rastreio hoje é
   link público; envio automático entra depois.
5. Tempo real (WebSocket) e GPS contínuo — hoje o app consulta a API (polling);
   a varredura do servidor roda a cada 1s (expirações, atraso, purga).
6. IA do suporte/mapa — o registro de eventos já nasce pronto pra ela (PLANO-IA.md).

## Arquivos
- `src/domain.js` — regras puras (faixas, escadinha, preço, espera, score, juros)
- `src/services.js` — regras aplicadas (auth, missões, dedicado, chat, financeiro…)
- `src/app.js` — rotas HTTP e checagem de papel · `src/server.js` — entrada
- `src/db.js` — banco e schema · `API.md` / `openapi.yaml` — contrato da API
- `test/backend.test.js` — testes de integração com relógio controlado
