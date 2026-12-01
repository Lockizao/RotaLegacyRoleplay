// Rotinas automáticas (chamadas pelo Worker de agendamento, com a chave ROTA_CRON_SECRET). A cada 10 minutos:
// sincroniza o servidor do Discord e, no dia 1º (horário de Brasília), publica o relatório do mês anterior.
import { json } from "./http.js";
import { db } from "./police-access.js";
import { discordConfigured, ensureCommands, syncGuild } from "./discord.js";
import { buildReport, postReport } from "./discord-bot.js";
import { ingestPonto, refreshPontoLive } from "./ponto.js";

const encoder = new TextEncoder();
function sameSecret(a, b) {
  const x = encoder.encode(String(a || "")), y = encoder.encode(String(b || ""));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0 && y.length >= 32;
}
function brasilia(date) { return new Date(date.getTime() - 3 * 3600 * 1000); }

export async function handleDiscordCron(request, env) {
  if (request.method !== "POST") return json(405, { error: "Método não permitido." });
  if (!sameSecret(request.headers.get("x-rota-cron"), env.ROTA_CRON_SECRET)) return json(401, { error: "Não autorizado." });
  if (!discordConfigured(env)) return json(503, { error: "Discord não configurado." });
  const result = {};
  try { const commands = await ensureCommands(env); if (commands.changed || !commands.registered) result.commands = commands; } catch (error) { result.commandsError = error.message; }
  try { result.sync = await syncGuild(env); } catch (error) { result.syncError = error.message; }
  // Fotos de /apreensao cujo formulário nunca foi enviado.
  await db(env, "rota_discord_pending?created_at=lt." + encodeURIComponent(new Date(Date.now() - 86400000).toISOString()), "DELETE", undefined, "return=minimal").catch(() => {});
  try {
    const now = brasilia(new Date());
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const month = previous.getUTCFullYear() + "-" + String(previous.getUTCMonth() + 1).padStart(2, "0");
    const settings = (await db(env, "rota_discord_settings?select=report_channel_id,last_report_month&id=eq.1", "GET"))[0] || {};
    if (now.getUTCDate() === 1 && settings.report_channel_id && settings.last_report_month !== month) {
      const report = await buildReport(env, month);
      await postReport(env, settings.report_channel_id, report);
      await db(env, "rota_discord_settings?id=eq.1", "PATCH", { last_report_month: month }, "return=minimal");
      result.report = month;
    }
  } catch (error) { result.reportError = error.message; }
  return json(200, result);
}

// Bate-ponto (chamada pelo Worker a cada minuto): lê as mensagens novas do canal de logs do ponto.
export async function handlePontoCron(request, env) {
  if (request.method !== "POST") return json(405, { error: "Método não permitido." });
  if (!sameSecret(request.headers.get("x-rota-cron"), env.ROTA_CRON_SECRET)) return json(401, { error: "Não autorizado." });
  if (!discordConfigured(env)) return json(503, { error: "Discord não configurado." });
  let result;
  try { result = await ingestPonto(env); } catch (error) { result = { error: error.message }; }
  // Depois dos logs: em que canal de voz (VTR) cada integrante em serviço está agora.
  try { result.live = await refreshPontoLive(env); } catch (error) { result.liveError = error.message; }
  return json(200, result);
}
