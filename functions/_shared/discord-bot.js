// Bot do Discord por HTTP (interações): /apreensao registra uma apreensão no site; /relatorio resume o mês.
// Toda requisição precisa da assinatura Ed25519 do Discord (DISCORD_PUBLIC_KEY).
import { clean, publicMessage } from "./http.js";
import { INACTIVE_MESSAGE, assertNotSuspended, checkArea, directPermissions, officerTags, rosterInfo } from "./auth.js";
import { rankLevel } from "./permissions.js";
import { db } from "./police-access.js";
import { GTA_WEAPONS } from "./weapons.js";
import { discordApi } from "./discord.js";
import { MAX_ARREST_PHOTO_BYTES, attachArrestPhoto, storeArrestPhoto } from "./arrests.js";

const encoder = new TextEncoder();
const EPHEMERAL = 64;
const COLOR = 0xF2C230;

function hexBytes(hex) { const out = new Uint8Array(hex.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16); return out; }
async function verifySignature(env, request, body) {
  const signature = request.headers.get("x-signature-ed25519") || "", timestamp = request.headers.get("x-signature-timestamp") || "";
  const key = String(env.DISCORD_PUBLIC_KEY || "");
  if (!/^[0-9a-f]{128}$/i.test(signature) || !timestamp || !/^[0-9a-f]{64}$/i.test(key)) return false;
  try {
    const publicKey = await crypto.subtle.importKey("raw", hexBytes(key), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", publicKey, hexBytes(signature), encoder.encode(timestamp + body));
  } catch (_) { return false; }
}
const reply = (data) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const message = (content, extra) => reply({ type: 4, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] }, ...(extra || {}) } });

// Quem mandou o comando, como integrante do site (mesmas regras de requireStaff).
async function actorFromDiscord(env, discordId) {
  const rows = await db(env, "police_users?select=user_id,display_name,role,enabled,roster_id,removed_at,suspended_until,suspension_reason,login_id&discord_id=eq." + encodeURIComponent(discordId) + "&limit=1", "GET");
  const member = rows[0];
  if (!member || !member.enabled || member.removed_at) return { error: "Sua conta do Discord não está ligada a uma conta ativa do portal. Entre no site pelo botão \"Entrar com Discord\"." };
  try { assertNotSuspended(member); } catch (error) { return { error: error.message }; }
  if (member.role !== "policial" || !member.roster_id) return { error: "Só integrantes da ROTA usam este comando." };
  if (member.login_id) {
    const blocked = await db(env, "rota_blacklist?select=id&is_active=eq.true&or=(player_id.eq." + encodeURIComponent(member.login_id) + ",discord_id.eq." + encodeURIComponent(discordId) + ")&limit=1", "GET").catch(() => []);
    if (blocked.length) return { error: "Você está na Blacklist da ROTA." };
  }
  const [tags, direct, ficha] = await Promise.all([officerTags(env, member.user_id), directPermissions(env, member.user_id), rosterInfo(env, member.roster_id)]);
  if (ficha.status !== "Ativo") return { error: INACTIVE_MESSAGE };
  const rank = ficha.rank;
  return { actor: { id: member.user_id, role: "policial", name: member.display_name || "", loginId: member.login_id || "", rank, level: rankLevel(rank), permissions: [...new Set(tags.flatMap((t) => t.permissions).concat(direct))] } };
}
// Cada comando só funciona no canal escolhido na aba Discord do site (sem canal escolhido, em qualquer um).
// Num post de fórum ou num tópico, vale o canal "pai" (o fórum ou o canal do tópico).
async function wrongChannel(env, command, channel) {
  if (command !== "apreensao" && command !== "relatorio") return "";
  const rows = await db(env, "rota_discord_settings?select=report_channel_id,apreensao_channel_id&id=eq.1", "GET").catch(() => []);
  const settings = rows[0] || {}, required = command === "apreensao" ? settings.apreensao_channel_id : settings.report_channel_id;
  if (!required || required === channel.id || (channel.parentId && required === channel.parentId)) return "";
  return "O /" + command + " só funciona no canal <#" + required + ">.";
}
async function allowed(env, actor, area) { try { await checkArea(env, actor, area); return null; } catch (error) { return publicMessage(error); } }

// ---------- /apreensao ----------
function apreensaoModal(customId) {
  const input = (id, label, style, required, placeholder, max) => ({ type: 1, components: [{ type: 4, custom_id: id, label, style, required, placeholder, max_length: max }] });
  return reply({ type: 9, data: { custom_id: customId || "apreensao", title: "Registrar apreensão", components: [
    input("suspeito", "Suspeito: Nome Sobrenome [ID]", 1, true, "João Silva [12345]", 80),
    input("armas", "Armas e C4 (separe por vírgula)", 2, false, "Pistola 9mm, AK-47, C4", 400),
    input("drogas", "Drogas: quantidade (0 se nada)", 1, true, "0", 8),
    input("dinheiro", "Dinheiro sujo em R$ (0 se nada)", 1, true, "0", 12),
    input("motivo", "Motivo — pena", 2, true, "Tráfico e porte ilegal — 40 meses", 300)
  ] } });
}
function fields(components) {
  const out = {};
  for (const row of components || []) for (const c of row.components || []) out[c.custom_id] = String(c.value || "");
  return out;
}
const plain = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const WEAPON_INDEX = new Map([...GTA_WEAPONS].map((w) => [plain(w), w]));
async function saveApreensao(env, actor, values) {
  const suspect = String(values.suspeito || "").match(/^(.*?)\s*\[\s*(\d{1,10})\s*\]\s*$/);
  if (!suspect || clean(suspect[1], 80).length < 2) return { error: "Escreva o suspeito como Nome Sobrenome [ID], por exemplo: João Silva [12345]." };
  const drugs = Number(String(values.drogas).replace(/\D/g, "") || 0), money = Number(String(values.dinheiro).replace(/\D/g, "") || 0);
  if (!Number.isFinite(drugs) || drugs > 99999999 || !Number.isFinite(money) || money > 999999999) return { error: "Quantidade de drogas ou valor de dinheiro inválido." };
  const weapons = [], others = [];
  let c4 = false;
  for (const raw of String(values.armas || "").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) {
    if (/^c-?4$/i.test(raw)) { c4 = true; continue; }
    const hit = WEAPON_INDEX.get(plain(raw));
    if (hit) weapons.push(hit); else others.push(clean(raw, 60));
  }
  const reasonText = clean(values.motivo, 300, true), split = reasonText.split(/\s+[—–-]\s+/);
  const reason = clean(split.length > 1 ? split.slice(0, -1).join(" — ") : reasonText, 250), sentence = clean(split.length > 1 ? split[split.length - 1] : "A definir", 60);
  if (reason.length < 3) return { error: "Escreva o motivo da apreensão." };
  const officer = clean(actor.name + (actor.loginId ? " [" + actor.loginId + "]" : ""), 80);
  const detail = clean("Registrado pelo Discord por [" + actor.rank + "] " + officer + "." + (others.length ? " Outros itens: " + others.join(", ") + "." : ""), 1500);
  const row = { character_name: clean(suspect[1], 80), player_id: suspect[2], officer, weapon: weapons.length ? weapons.join(", ").slice(0, 100) : "Não informada", weapons, has_c4: c4 ? "Sim" : "Não", has_dirty_money: money > 0 ? "Sim" : "Não", dirty_money_amount: money, has_drugs: drugs > 0 ? "Sim" : "Não", drug_amount: drugs, reason, sentence, detail, created_by: actor.id };
  const saved = await db(env, "arrest_records", "POST", row, "return=representation");
  return { row: saved[0] };
}
const money = (n) => "R$ " + Number(n || 0).toLocaleString("pt-BR");
function apreensaoEmbed(r, actor, footer) {
  return { title: "Apreensão registrada", color: COLOR, fields: [
    { name: "Suspeito", value: r.character_name + " [" + r.player_id + "]", inline: true },
    { name: "Responsável", value: "[" + actor.rank + "] " + r.officer, inline: true },
    { name: "Armas", value: (r.weapons || []).join(", ") || "Nenhuma", inline: false },
    { name: "Drogas", value: String(r.drug_amount), inline: true },
    { name: "Dinheiro sujo", value: money(r.dirty_money_amount), inline: true },
    { name: "C4", value: r.has_c4, inline: true },
    { name: "Motivo", value: r.reason + " — " + r.sentence, inline: false }
  ], footer: { text: footer } };
}

// ---------- fotos do /apreensao ----------
// O comando traz as duas fotos como anexos; elas ficam guardadas (endereço no Discord) até o formulário ser enviado.
// Depois do registro salvo, as fotos são copiadas para o portal em segundo plano e a mensagem é atualizada.
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const DISCORD_CDN = /^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/i;
function commandPhotos(interaction) {
  const data = interaction.data || {}, resolved = (data.resolved && data.resolved.attachments) || {};
  const pick = (name) => { const o = (data.options || []).find((x) => x.name === name); return o ? resolved[o.value] || null : null; };
  const person = pick("foto_individuo"), inventory = pick("foto_inventario");
  if (!person && !inventory) return {};
  const ref = (a) => ({ url: String(a.url || ""), proxy_url: String(a.proxy_url || ""), size: Number(a.size) || 0, width: Number(a.width) || 0, height: Number(a.height) || 0 });
  for (const a of [person, inventory]) {
    if (!a) return { error: "Anexe as duas fotos: a do indivíduo e a do inventário." };
    if (!IMAGE_TYPES.includes(String(a.content_type || "").split(";")[0].trim().toLowerCase())) return { error: "As fotos precisam ser imagens JPG, PNG ou WebP." };
  }
  return { person: ref(person), inventory: ref(inventory) };
}
// Baixa a foto do Discord já reduzida (o proxy de mídia do Discord devolve WebP de até 1600 px); se não der, a original até 3 MB.
async function downloadPhoto(ref) {
  const urls = [];
  if (ref.proxy_url) {
    try {
      const u = new URL(ref.proxy_url), scale = ref.width && ref.height ? Math.min(1, 1600 / Math.max(ref.width, ref.height)) : 0;
      u.searchParams.set("format", "webp");
      if (scale) { u.searchParams.set("width", String(Math.max(1, Math.round(ref.width * scale)))); u.searchParams.set("height", String(Math.max(1, Math.round(ref.height * scale)))); }
      urls.push(u.toString());
    } catch (_) {}
  }
  if (ref.url && ref.size <= MAX_ARREST_PHOTO_BYTES) urls.push(ref.url);
  for (const url of urls) {
    try {
      if (!DISCORD_CDN.test(new URL(url).hostname)) continue;
      const response = await fetch(url);
      if (!response.ok) continue;
      const type = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), bytes = new Uint8Array(await response.arrayBuffer());
      if (IMAGE_TYPES.includes(type) && bytes.length && bytes.length <= MAX_ARREST_PHOTO_BYTES) return { bytes, type };
    } catch (_) {}
  }
  throw Object.assign(new Error("a foto tem mais de 3 MB ou não é JPG, PNG ou WebP"), { status: 400 });
}
async function attachDiscordPhotos(env, pendingId, discordId, recordId, token, embed) {
  let footer;
  try {
    const rows = await db(env, "rota_discord_pending?select=person,inventory&id=eq." + pendingId + "&discord_id=eq." + discordId + "&limit=1", "GET");
    if (!rows || !rows[0]) throw Object.assign(new Error("as fotos do comando não foram encontradas"), { status: 404 });
    for (const [kind, ref] of [["person", rows[0].person], ["inventory", rows[0].inventory]]) {
      const photo = await downloadPhoto(ref || {});
      await attachArrestPhoto(env, recordId, kind, await storeArrestPhoto(env, photo.bytes, photo.type));
    }
    footer = "Também aparece no portal, em Prisões, com as duas fotos.";
  } catch (error) {
    console.error("[rota] fotos do /apreensao", error && (error.detail || error.message));
    footer = "Registro salvo, mas as fotos não foram anexadas (" + (Number.isInteger(error.status) && !error.technical ? error.message : "erro ao copiar do Discord") + "). Anexe pelo site, em Prisões.";
  }
  await db(env, "rota_discord_pending?id=eq." + pendingId, "DELETE", undefined, "return=minimal").catch(() => {});
  await fetch("https://discord.com/api/v10/webhooks/" + env.DISCORD_APPLICATION_ID + "/" + token + "/messages/@original", {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ embeds: [{ ...embed, footer: { text: footer } }] })
  }).catch(() => {});
}

// ---------- /relatorio ----------
function monthRange(value) {
  const now = new Date(), m = String(value || "").match(/^(\d{4})-(\d{2})$/);
  const year = m ? Number(m[1]) : now.getUTCFullYear(), month = m ? Number(m[2]) - 1 : now.getUTCMonth();
  if (month < 0 || month > 11) return null;
  const start = new Date(Date.UTC(year, month, 1, 3)), end = new Date(Date.UTC(year, month + 1, 1, 3)); // meia-noite de Brasília
  return { key: year + "-" + String(month + 1).padStart(2, "0"), start, end, label: start.toLocaleDateString("pt-BR", { month: "long", year: "numeric", timeZone: "America/Sao_Paulo" }) };
}
export async function buildReport(env, monthKey) {
  const range = monthRange(monthKey);
  if (!range) return null;
  const rows = await db(env, "arrest_records?select=officer,weapons,has_c4,dirty_money_amount,drug_amount,created_at&is_active=eq.true&created_at=gte." + encodeURIComponent(range.start.toISOString()) + "&created_at=lt." + encodeURIComponent(range.end.toISOString()) + "&limit=5000", "GET");
  const weapons = {}, officers = {};
  let moneyTotal = 0, drugsTotal = 0, c4 = 0;
  for (const r of rows || []) {
    moneyTotal += Number(r.dirty_money_amount || 0); drugsTotal += Number(r.drug_amount || 0); if (r.has_c4 === "Sim") c4++;
    for (const w of r.weapons || []) weapons[w] = (weapons[w] || 0) + 1;
    officers[r.officer] = (officers[r.officer] || 0) + 1;
  }
  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    month: range.key,
    embed: {
      title: "Relatório de apreensões · " + range.label,
      color: COLOR,
      fields: [
        { name: "Apreensões", value: String((rows || []).length), inline: true },
        { name: "Dinheiro sujo", value: money(moneyTotal), inline: true },
        { name: "Drogas", value: drugsTotal.toLocaleString("pt-BR") + " un.", inline: true },
        { name: "C4", value: String(c4), inline: true },
        { name: "Armas mais apreendidas", value: top(weapons, 5).map(([w, n]) => w + " · " + n).join("\n") || "Nenhuma" },
        { name: "Policiais que mais apreenderam", value: top(officers, 5).map(([o, n], i) => (i + 1) + ". " + o + " · " + n).join("\n") || "Ninguém ainda" }
      ],
      footer: { text: "Portal ROTA · Legacy Roleplay (RP fictício)" }
    }
  };
}
export async function postReport(env, channelId, report) {
  return discordApi(env, "/channels/" + channelId + "/messages", { method: "POST", body: JSON.stringify({ embeds: [report.embed], allowed_mentions: { parse: [] } }) });
}

export async function handleInteractions(request, env, context) {
  if (request.method !== "POST") return new Response("Método não permitido.", { status: 405 });
  // Trabalho depois da resposta (o Discord exige resposta em até 3 s): copiar as fotos do /apreensao.
  const later = (promise) => (context && typeof context.waitUntil === "function" ? context.waitUntil(promise) : promise.catch(() => {}));
  const body = await request.text();
  if (!(await verifySignature(env, request, body))) return new Response("Assinatura inválida.", { status: 401 });
  let interaction;
  try { interaction = JSON.parse(body); } catch (_) { return new Response("Dados inválidos.", { status: 400 }); }
  if (interaction.type === 1) return reply({ type: 1 });
  if (interaction.guild_id !== env.DISCORD_GUILD_ID) return message("Este bot só funciona no servidor da ROTA.");
  const discordId = interaction.member && interaction.member.user && interaction.member.user.id;
  try {
    const name = interaction.data && (interaction.data.name || interaction.data.custom_id || "");
    if (interaction.type === 2) {
      const wrong = await wrongChannel(env, name, { id: interaction.channel_id, parentId: interaction.channel && interaction.channel.parent_id });
      if (wrong) return message(wrong);
    }
    const who = await actorFromDiscord(env, discordId);
    if (who.error) return message(who.error);
    const actor = who.actor;

    if (interaction.type === 2 && name === "apreensao") {
      const denied = await allowed(env, actor, "prisoes.registrar");
      if (denied) return message(denied);
      const photos = commandPhotos(interaction);
      if (photos.error) return message(photos.error);
      if (photos.person && /^[0-9]{5,25}$/.test(String(interaction.id || ""))) {
        const kept = await db(env, "rota_discord_pending", "POST", { id: interaction.id, discord_id: discordId, person: photos.person, inventory: photos.inventory }, "return=minimal")
          .then(() => true).catch((error) => { console.error("[rota] fotos pendentes", error && (error.detail || error.message)); return false; });
        if (kept) return apreensaoModal("apreensao:" + interaction.id);
      }
      return apreensaoModal("apreensao");
    }
    const modal = interaction.type === 5 ? /^apreensao(?::([0-9]{5,25}))?$/.exec(name) : null;
    if (modal) {
      const denied = await allowed(env, actor, "prisoes.registrar");
      if (denied) return message(denied);
      const saved = await saveApreensao(env, actor, fields(interaction.data.components));
      if (saved.error) return message(saved.error);
      const r = saved.row;
      if (!modal[1]) return reply({ type: 4, data: { allowed_mentions: { parse: [] }, embeds: [apreensaoEmbed(r, actor, "Também aparece no portal, em Prisões. Sem fotos: anexe pelo site, em Prisões.")] } });
      const embed = apreensaoEmbed(r, actor, "Anexando as fotos ao registro no portal…");
      later(attachDiscordPhotos(env, modal[1], discordId, r.id, interaction.token, embed));
      return reply({ type: 4, data: { allowed_mentions: { parse: [] }, embeds: [embed] } });
    }
    if (interaction.type === 2 && name === "relatorio") {
      const denied = await allowed(env, actor, "prisoes.ver");
      if (denied) return message(denied);
      const opt = (interaction.data.options || []).find((o) => o.name === "mes");
      const report = await buildReport(env, opt && opt.value);
      if (!report) return message("Use o mês no formato AAAA-MM, por exemplo 2026-11.");
      return reply({ type: 4, data: { flags: EPHEMERAL, embeds: [report.embed], components: [{ type: 1, components: [{ type: 2, style: 1, label: "Publicar no canal", custom_id: "relatorio-publicar:" + report.month }] }] } });
    }
    if (interaction.type === 3 && String(name).startsWith("relatorio-publicar:")) {
      const denied = await allowed(env, actor, "prisoes.ver");
      if (denied) return message(denied);
      const report = await buildReport(env, String(name).split(":")[1]);
      await discordApi(env, "/channels/" + interaction.channel_id + "/messages", { method: "POST", body: JSON.stringify({ content: "Publicado por [" + actor.rank + "] " + actor.name, embeds: [report.embed], allowed_mentions: { parse: [] } }) });
      return reply({ type: 7, data: { components: [], content: "Relatório publicado no canal." } });
    }
    return message("Comando desconhecido.");
  } catch (error) {
    return message("Não foi possível concluir: " + publicMessage(error));
  }
}
