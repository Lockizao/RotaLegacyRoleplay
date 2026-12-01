// ROTA AO VIVO (página inicial, público): quem está em patrulha (com a VTR), quem está online no portal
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

async function patrol(env, now) {
  const [ps, live] = await Promise.all([
    pontoState(env).catch(() => null),
    db(env, "rota_discord_settings?select=ponto_live&id=eq.1", "GET").then((r) => (r[0] && r[0].ponto_live) || {}).catch(() => ({}))
  ]);
  if (!ps || !ps.settings.ponto_channel_id) return { configured: false, list: [] }; // bate-ponto desligado: registros antigos não contam
  const fresh = live && live.at && now - new Date(live.at).getTime() < LIVE_FRESH_MS ? live.vtr || {} : {};
  const who = ps.onDuty.length ? await whoIs(env, ps.onDuty.map((x) => x.discordId), ps.people) : {};
  return {
    configured: !!ps.settings.ponto_channel_id,
    list: ps.onDuty.map((x) => ({
      since: x.since, seconds: x.seconds, paused: x.paused,
      vtr: vtrName(fresh[x.discordId] || x.voice), live: !!fresh[x.discordId],
      who: publicWho(who[x.discordId])
    }))
  };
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
    patrol(env, now).catch(() => ({ configured: false, list: [] })),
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
