// Entrada do servidor. Variáveis de ambiente:
//   PORT (padrão 3333) · DB_PATH (padrão ./data/elite.db)
//   ADMIN_EMAIL + ADMIN_PASSWORD — cria o admin inicial se ainda não existir.
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3333);
const dbPath = process.env.DB_PATH || new URL('../data/elite.db', import.meta.url).pathname;
const { server, services } = createApp({ dbPath });

if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  services.seedAdmin(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD, process.env.ADMIN_NAME || 'Edu (CEO)');
}

// Varredura periódica: ofertas expiradas, faixas do dedicado, atraso, purga do suporte.
const timer = setInterval(() => {
  try { services.sweep(); } catch (err) { console.error('sweep', err); }
}, 1000);
timer.unref();

server.listen(port, () => {
  console.log(`Entregadores de Elite back-end ouvindo na porta ${port} (banco: ${dbPath})`);
});
