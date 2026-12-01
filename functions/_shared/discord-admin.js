// Aba Discord da administração: mapa cargo → patente/tag/visitante, canais (relatório, /apreensao,
// logs do bate-ponto) e sincronização manual.
import { clean, fail, json, originError, publicMessage } from "./http.js";
import { requireStaff } from "./auth.js";
import { RANKS } from "./permissions.js";
import { db } from "./police-access.js";
import { discordApi, discordConfigured, ensureCommands, syncGuild } from "./discord.js";
import { ingestPonto } from "./ponto.js";

const MAX_BODY = 4000;

// Canais na ordem da barra lateral do Discord: sem categoria primeiro, depois cada categoria;
// dentro dela, texto/anúncios/fórum antes de voz. "kind" diz onde o bot consegue publicar direto.
const CHANNEL_KINDS = { 0: "texto", 5: "anuncios", 15: "forum", 16: "forum", 2: "voz", 13: "voz" };
function channelList(channels) {
  const all = channels || [], categories = {};
  for (const c of all) if (c.type === 4) categories[c.id] = c;
  return all.filter((c) => CHANNEL_KINDS[c.type]).map((c) => {
    const category = categories[c.parent_id];
    return { id: c.id, name: c.name, kind: CHANNEL_KINDS[c.type], category: category ? category.name : "",
      order: [category ? category.position + 1 : 0, CHANNEL_KINDS[c.type] === "voz" ? 1 : 0, c.position || 0, c.id] };
  }).sort((a, b) => {
    for (let i = 0; i < 3; i++) if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
    return a.order[3] < b.order[3] ? -1 : 1;
  }).map(({ order, ...c }) => c);
}

// Configurações; colunas que dependem de um SQL ainda não rodado (canal do /apreensao, ponto.sql) ficam de fora.
async function readSettings(env) {
  const base = "rota_discord_settings?id=eq.1&select=report_channel_id,last_sync_at,last_sync_result";
  for (const extra of [",apreensao_channel_id,ponto_channel_id,ponto_last_run,ponto_live", ",apreensao_channel_id,ponto_channel_id,ponto_last_run", ",apreensao_channel_id", ""]) {
    const rows = await db(env, base + extra, "GET").catch(() => null);
    if (rows) return rows[0] || {};
  }
  return {};
}

async function overview(env) {
  const guildId = env.DISCORD_GUILD_ID;
  let [guild, roles, channels, mapping, settings, linked, tags] = await Promise.all([
    discordApi(env, "/guilds/" + guildId),
    discordApi(env, "/guilds/" + guildId + "/roles"),
    discordApi(env, "/guilds/" + guildId + "/channels"),
    db(env, "rota_discord_roles?select=role_id,role_name,kind,value", "GET").catch(() => []),
    readSettings(env),
    db(env, "police_users?select=user_id&discord_id=not.is.null&removed_at=is.null", "GET").catch(() => []),
    db(env, "rota_tags?select=id,name&order=name.asc", "GET").catch(() => [])
  ]);
  const me = (roles || []).find((r) => r.tags && r.tags.bot_id === env.DISCORD_APPLICATION_ID);
  // Cargo apagado no Discord ou de outro servidor (troca de DISCORD_GUILD_ID): o mapa dele não vale mais.
  const roleIds = new Set((roles || []).map((r) => r.id));
  const stale = (mapping || []).filter((m) => !roleIds.has(m.role_id)).map((m) => m.role_id).filter((id) => /^[0-9]{5,25}$/.test(id));
  if (stale.length) {
    await db(env, "rota_discord_roles?role_id=in.(" + stale.join(",") + ")", "DELETE", undefined, "return=minimal").catch(() => {});
    mapping = mapping.filter((m) => roleIds.has(m.role_id));
  }
  const current = settings;
  for (const column of ["report_channel_id", "apreensao_channel_id", "ponto_channel_id"]) {
    if (!current[column] || (channels || []).some((c) => c.id === current[column])) continue;
    await db(env, "rota_discord_settings?id=eq.1", "PATCH", { [column]: "" }, "return=minimal").catch(() => {});
    current[column] = "";
  }
  const commands = await ensureCommands(env).catch((error) => ({ registered: false, error: publicMessage(error) }));
  return {
    guild: { id: guild.id, name: guild.name },
    commands,
    botRolePosition: me ? me.position : null,
    roles: (roles || []).filter((r) => r.name !== "@everyone" && !r.managed).sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.color ? "#" + r.color.toString(16).padStart(6, "0") : "", position: r.position, belowBot: me ? r.position < me.position : false })),
    channels: channelList(channels),
    mapping: mapping || [],
    settings: current,
    apreensaoChannelReady: "apreensao_channel_id" in current,
    pontoReady: "ponto_channel_id" in current,
    linkedAccounts: (linked || []).length,
    ranks: RANKS,
    tags: tags || []
  };
}

export async function handleDiscordAdmin(request, env) {
  if (request.method !== "POST") return json(405, { error: "Método não permitido." });
  const rejected = originError(request);
  if (rejected) return json(403, { error: rejected });
  try {
    const actor = await requireStaff(request, env);
    if (actor.role !== "admin" && !actor.permissions.includes("regras.ajustar")) throw fail(403, "A aba Discord é do administrador e de quem tem o poder Acesso por patente.");
    if (!discordConfigured(env)) throw fail(503, "O bot do Discord ainda não está configurado na hospedagem (DISCORD_BOT_TOKEN e DISCORD_GUILD_ID).");
    const text = await request.text();
    if (text.length > MAX_BODY) return json(413, { error: "Solicitação muito grande." });
    const input = JSON.parse(text || "{}");
    const actorName = actor.role === "admin" ? "Administração" : (actor.name || "Integrante");
    if (input.action === "overview") return json(200, await overview(env));
    if (input.action === "map-save") {
      const roleId = clean(input.roleId, 25), kind = clean(input.kind, 12), roleName = clean(input.roleName, 100);
      if (!/^[0-9]{5,25}$/.test(roleId)) throw fail(400, "Cargo inválido.");
      if (!kind) {
        await db(env, "rota_discord_roles?role_id=eq." + roleId, "DELETE", undefined, "return=minimal");
        return json(200, { ok: true });
      }
      let value = clean(input.value, 40);
      if (kind === "patente" && !RANKS.includes(value)) throw fail(400, "Escolha uma patente da lista.");
      if (kind === "tag") {
        const tag = await db(env, "rota_tags?select=id&id=eq." + encodeURIComponent(value) + "&limit=1", "GET");
        if (!tag.length) throw fail(400, "Tag não encontrada.");
      }
      if (kind === "visitante") value = "";
      if (!["patente", "tag", "visitante"].includes(kind)) throw fail(400, "Tipo inválido.");
      await db(env, "rota_discord_roles", "POST", { role_id: roleId, role_name: roleName, kind, value, updated_by: actorName, updated_at: new Date().toISOString() }, "resolution=merge-duplicates,return=minimal");
      return json(200, { ok: true });
    }
    if (input.action === "settings-save") {
      // Canal do relatório (/relatorio e relatório mensal) e canal do /apreensao (vazio = qualquer canal);
      // canal de logs do bate-ponto (vazio = desligado).
      const patch = {};
      for (const [key, column] of [["reportChannelId", "report_channel_id"], ["apreensaoChannelId", "apreensao_channel_id"], ["pontoChannelId", "ponto_channel_id"]]) {
        if (input[key] === undefined) continue;
        const channel = clean(input[key], 25);
        if (channel && !/^[0-9]{5,25}$/.test(channel)) throw fail(400, "Canal inválido.");
        patch[column] = channel;
      }
      if (!Object.keys(patch).length) throw fail(400, "Escolha um canal.");
      // Canal de logs novo: recomeça a leitura (busca os últimos dias) e já lê na hora.
      if ("ponto_channel_id" in patch) Object.assign(patch, { ponto_last_message_id: "", ponto_last_run: {} });
      await db(env, "rota_discord_settings?id=eq.1", "PATCH", { ...patch, updated_by: actorName, updated_at: new Date().toISOString() }, "return=minimal");
      if (patch.ponto_channel_id) return json(200, { ok: true, ponto: await ingestPonto(env) });
      return json(200, { ok: true });
    }
    if (input.action === "sync") return json(200, await syncGuild(env));
    throw fail(400, "Ação desconhecida.");
  } catch (error) {
    return json(error.status || 500, { error: publicMessage(error) });
  }
}
