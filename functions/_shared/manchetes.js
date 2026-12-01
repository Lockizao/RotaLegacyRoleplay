// Manchetes do "Jornal da ROTA" (ROTA AO VIVO). Cada prisão ganha uma manchete do tipo do caso
// (C4, armas, drogas, dinheiro sujo ou geral). A escolha depende só do id do registro e das manchetes
// já usadas pelos registros mais antigos da lista: a mesma prisão mantém a manchete a cada atualização
// e duas prisões exibidas juntas não repetem o mesmo modelo.

export const MANCHETES = {
  c4: [
    "C4 fora das ruas: {nome} é preso pela ROTA",
    "Explosivo apreendido: ROTA detém {nome}",
    "ROTA desarma ameaça e prende {nome} com C4",
    "Carga explosiva interceptada; {nome} vai para a cadeia",
    "{nome} tinha C4 e acabou algemado pela ROTA"
  ],
  armas: [
    "{nome} é preso com {arma}",
    "ROTA tira {armas} de circulação e prende {nome}",
    "Arma na mão, algema no pulso: {nome} detido",
    "Patrulha da ROTA intercepta {nome} armado",
    "{arma} apreendida; {nome} atrás das grades",
    "Abordagem termina com {nome} desarmado e preso",
    "Mais uma arma recolhida: {nome} é detido pela ROTA"
  ],
  drogas: [
    "{drogas} unidades de droga a menos na Cidade Legacy",
    "Tráfico interrompido: ROTA prende {nome}",
    "{nome} é pego com {drogas} unidades de droga",
    "Carga de drogas apreendida; {nome} vai para a cadeia",
    "ROTA fecha o cerco e detém {nome} com drogas",
    "Fim da linha para {nome}: drogas apreendidas pela ROTA"
  ],
  dinheiro: [
    "{dinheiro} em dinheiro sujo apreendidos com {nome}",
    "ROTA segue o dinheiro e prende {nome}",
    "Dinheiro sujo na mira: {nome} é detido",
    "{nome} perde {dinheiro} e a liberdade",
    "Lavagem interrompida: ROTA apreende {dinheiro}"
  ],
  geral: [
    "ROTA prende {nome} durante patrulha",
    "{nome} é detido pela ROTA",
    "Fim de linha para {nome}",
    "Mais um na conta da ROTA: {nome} preso",
    "Cidade Legacy mais segura: {nome} atrás das grades",
    "Abordagem da ROTA termina com {nome} algemado",
    "{nome} tentou, mas a ROTA chegou primeiro",
    "Ronda Ostensiva tira {nome} das ruas",
    "Patrulha encerrada com {nome} na viatura da ROTA"
  ]
};

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const money = (n) => "R$ " + Number(n || 0).toLocaleString("pt-BR");

// Tipos do caso, do mais marcante para o mais comum; "geral" sempre no fim.
export function categoriesOf(r) {
  const cats = [];
  if (r.has_c4 === "Sim") cats.push("c4");
  if ((r.weapons || []).length) cats.push("armas");
  if (Number(r.drug_amount) > 0) cats.push("drogas");
  if (Number(r.dirty_money_amount) > 0) cats.push("dinheiro");
  cats.push("geral");
  return cats;
}

function fill(template, r) {
  const weapons = r.weapons || [];
  return template
    .replace(/\{nome\}/g, String(r.character_name || "Suspeito").trim() || "Suspeito")
    .replace(/\{arma\}/g, weapons[0] || "arma")
    .replace(/\{armas\}/g, weapons.length === 1 ? weapons[0] : weapons.length + " armas")
    .replace(/\{drogas\}/g, Number(r.drug_amount || 0).toLocaleString("pt-BR"))
    .replace(/\{dinheiro\}/g, money(r.dirty_money_amount));
}

// records: do mais antigo para o mais novo (assim uma prisão nova não muda as manchetes das anteriores).
export function headlinesFor(records) {
  const used = new Set(), out = {};
  for (const r of records || []) {
    const cats = categoriesOf(r), h = hash(String(r.id || ""));
    let pick = null;
    for (const cat of cats) {
      const list = MANCHETES[cat];
      for (let k = 0; k < list.length && !pick; k++) { const i = (h + k) % list.length; if (!used.has(cat + ":" + i)) pick = [cat, i]; }
      if (pick) break;
    }
    if (!pick) pick = [cats[0], h % MANCHETES[cats[0]].length]; // tudo usado: repete o primeiro tipo
    used.add(pick[0] + ":" + pick[1]);
    out[r.id] = fill(MANCHETES[pick[0]][pick[1]], r);
  }
  return out;
}
