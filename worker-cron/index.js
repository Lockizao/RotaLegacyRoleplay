// Agendador do Portal ROTA. A cada 10 minutos chama a rotina do site (sincronizar o Discord e, no dia 1º,
// publicar o relatório do mês anterior); a cada minuto, a leitura do canal de logs do bate-ponto.
// A chave fica só nas variáveis do Worker.
const ROUTES = { "*/10 * * * *": "/api/discord/cron", "* * * * *": "/api/discord/ponto" };

export default {
  async scheduled(event, env, ctx) {
    const route = ROUTES[event.cron];
    if (!route) return;
    ctx.waitUntil(fetch(String(env.SITE_URL).replace(/\/$/, "") + route, {
      method: "POST",
      headers: { "x-rota-cron": env.ROTA_CRON_SECRET }
    }).then((r) => r.text()).catch(() => ""));
  }
};
