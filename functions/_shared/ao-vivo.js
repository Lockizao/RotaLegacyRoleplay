// ROTA AO VIVO (página inicial, público): unidades em patrulha (VTR, ROCAM, Águia… com quem está em cada uma), quem está online no portal
// e o jornal das prisões dos últimos dias. Só dados públicos: identidade (como na lista Equipe), VTR,
// e da prisão só a foto do indivíduo — nada de inventário, observações internas ou IDs do Discord.
import { publicMessage } from "./http.js";
import { db } from "./police-access.js";
import { pontoState, whoIs } from "./ponto.js";
import { onlineMembers } from "./team.js";
import { signedArrestPhotoUrl } from "./arrests.js";
import { headlinesFor } from "./manchetes.js";

const CACHE_SECONDS = 30, NEWS_DAYS = 7, NEWS_LIMIT = 10, LIVE_FRESH_MS = 5 * 60 * 1000, ONLINE_SHOWN = 12;

// "⚡・ROCAM DELTA" → "ROCAM DELTA": tira emojis e enfeites do começo do nome do canal.
export function vtrName(name) {
  return String(name || "").replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

const publicWho = (w) => (w ? { label: w.label, name: w.name, rank: w.rank, loginId: w.loginId, photoUrl: w.photoUrl, nameColor: w.nameColor } : { label: "ROTA", name: "Integrante", rank: "", loginId: "", photoUrl: "", nameColor: "" });

// Tipo da unidade pelo nome do canal de voz.
export function unitKind(name) {
  const n = String(name || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (/aguard/.test(n)) return "aguardando";
  if (/rocam|moto/.test(n)) return "rocam";
  if (/aguia|aereo|heli/.test(n)) return "aguia";
  if (/speed/.test(n)) return "speed";
  if (/vtr|viatura/.test(n)) return "vtr";
  return "unidade";
}

// Unidades em patrulha: cada canal de voz da área de patrulha com quem está nele agora (rotina de 1 minuto).
// A área de patrulha são as categorias dos canais onde o bate-ponto é aberto. Quem está em serviço sem canal
// conhecido agora aparece na sala em que abriu o ponto.
async function patrol(env, now) {
  const [ps, live] = await Promise.all([
    pontoState(env).catch(() => null),
    db(env, "rota_discord_settings?select=ponto_live&id=eq.1", "GET").then((r) => (r[0] && r[0].ponto_live) || {}).catch(() => ({}))
  ]);
  if (!ps || !ps.settings.ponto_channel_id) return { configured: false, units: [], waiting: [], officers: 0 }; // bate-ponto desligado
  const fresh = !!(live && live.at && now - new Date(live.at).getTime() < LIVE_FRESH_MS);
  const people = fresh ? live.people || {} : {}, channels = (live && live.channels) || {};
  const duty = Object.fromEntries(ps.onDuty.map((x) => [x.discordId, x]));
  const cats = new Set(), groups = new Map();
  for (const e of ps.events) { const c = channels[e.voice_channel_id]; if (c && c.parent) cats.add(c.parent); }
  for (const x of ps.onDuty) { const p = people[x.discordId], c = p && channels[p.ch]; if (c && c.parent) cats.add(c.parent); }
  const order = (c) => [c.parent && channels[c.parent] ? channels[c.parent].pos : -1, c.pos];
  const add = (key, name, pos, id) => { if (!groups.has(key)) groups.set(key, { name, pos, ids: [] }); groups.get(key).ids.push(id); };
  for (const [id, p] of Object.entries(people)) {
    const c = p && p.ch && channels[p.ch];
    if (!c || c.type !== 2) continue;
    if (cats.size && !cats.has(c.parent) && !duty[id]) continue; // canal fora da área de patrulha e sem ponto aberto
    add(p.ch, c.name, order(c), id);
  }
  for (const x of ps.onDuty) {
    const p = people[x.discordId];
    if (p && p.ch && channels[p.ch] && channels[p.ch].type === 2) continue;
    const c = channels[x.voiceId];
    if (c) add(x.voiceId, c.name, order(c), x.discordId);
    else add("ponto:" + (x.voiceId || x.voice || "?"), x.voice || "", [9999, 0], x.discordId);
  }
  const ids = [...groups.values()].flatMap((g) => g.ids), known = {};
  for (const [id, p] of Object.entries(ps.people)) if (p.authorName) known[id] = { authorName: p.authorName };
  for (const [id, p] of Object.entries(people)) if (p && p.nick && !known[id]) known[id] = { authorName: p.nick };
  const who = ids.length ? await whoIs(env, ids, known) : {};
  const units = [...groups.values()].sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]).map((g) => {
    const name = vtrName(g.name) || "Sala privada";
    return { name, kind: unitKind(name), members: g.ids.map((id) => ({ who: publicWho(who[id]), onDuty: !!duty[id], seconds: duty[id] ? duty[id].seconds : 0, paused: !!(duty[id] && duty[id].paused) }))
      .sort((a, b) => (b.onDuty - a.onDuty) || String(a.who.name).localeCompare(String(b.who.name), "pt-BR")) };
  });
  const active = units.filter((u) => u.kind !== "aguardando");
  // updatedAt/voiceFresh/voiceNote: quando os canais de voz foram lidos pela última vez (diagnóstico).
  return { configured: true, units: active, waiting: units.filter((u) => u.kind === "aguardando").flatMap((u) => u.members), officers: active.reduce((n, u) => n + u.members.length, 0),
    updatedAt: (live && live.at) || null, voiceFresh: fresh, voiceNote: (live && live.error) || "" };
}

async function news(env, now) {
  const since = new Date(now - NEWS_DAYS * 86400000).toISOString();
  const rows = await db(env, "arrest_records?select=id,character_name,player_id,officer,weapons,has_c4,dirty_money_amount,drug_amount,reason,sentence,person_photo_path,created_at&is_active=eq.true&created_at=gte." + encodeURIComponent(since) + "&order=created_at.desc&limit=" + NEWS_LIMIT, "GET");
  const list = Array.isArray(rows) ? rows : [];
  const headlines = headlinesFor(list.slice().reverse());
  return Promise.all(list.map(async (r) => ({
    at: r.created_at, headline: headlines[r.id],
    person: r.character_name, playerId: r.player_id, officer: r.officer,
    reason: r.reason, sentence: r.sentence,
    weapons: Array.isArray(r.weapons) ? r.weapons : [], c4: r.has_c4 === "Sim",
    drugs: Number(r.drug_amount || 0), money: Number(r.dirty_money_amount || 0),
    photoUrl: await signedArrestPhotoUrl(env, r.person_photo_path).catch(() => "")
  })));
}

export async function aoVivoSnapshot(env) {
  const now = Date.now();
  const [p, online, jornal] = await Promise.all([
    patrol(env, now).catch(() => ({ configured: false, units: [], waiting: [], officers: 0 })),
    onlineMembers(env).catch(() => []),
    news(env, now).catch(() => [])
  ]);
  return { serverTime: new Date(now).toISOString(), patrol: p, online: { count: online.length, list: online.slice(0, ONLINE_SHOWN) }, news: jornal };
}

// Guarda a resposta por 30 s (memória do servidor e cache do Cloudflare), para muitos visitantes não
// multiplicarem consultas e endereços de foto.
let memo = { at: 0, body: "" };
export async function handleAoVivo(request, env, context) {
  if (request.method !== "GET") return new Response(JSON.stringify({ error: "Método não permitido." }), { status: 405, headers: { "content-type": "application/json; charset=utf-8" } });
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + CACHE_SECONDS };
  if (memo.body && Date.now() - memo.at < CACHE_SECONDS * 1000) return new Response(memo.body, { headers });
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const key = new Request(new URL("/api/ao-vivo", request.url).toString(), { method: "GET" });
  if (cache) { const hit = await cache.match(key).catch(() => null); if (hit) return hit; }
  try {
    const body = JSON.stringify(await aoVivoSnapshot(env));
    memo = { at: Date.now(), body };
    const response = new Response(body, { headers });
    if (cache) { const saving = cache.put(key, response.clone()).catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(saving); else await saving; }
    return response;
  } catch (error) {
    return new Response(JSON.stringify({ error: publicMessage(error) }), { status: error.status || 500, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  }
}

// Só para os testes: esquece a resposta guardada em memória.
export function forgetAoVivoCache() { memo = { at: 0, body: "" }; }
