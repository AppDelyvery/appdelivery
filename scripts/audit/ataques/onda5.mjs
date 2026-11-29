// Suíte da Onda 5 (motor fase agora · 0086+) · oferta em cascata, bônus chuva e piso do entregador.
// Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda5.mjs --com-migration → aplica 0086..0088 dentro da transação (pré-voo)
//   node scripts/audit/ataques/onda5.mjs                  → sem migration: os ATAQUES devem FALHAR (prova de que o furo existe)
//   PRE_MIG=<arquivo>                                     → aplica mais uma migration futura por cima
// Nunca chama a API de clima: as leituras de chuva são INSERIDAS na mão dentro da transação.
import { readFileSync, existsSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
const comMigration = process.argv.includes("--com-migration");
const MIGS = ["0086_cascata_oferta.sql", "0087_bonus_chuva.sql", "0088_piso_entregador.sql"];
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d !== "" ? " → " + d : ""}`); };
const q1 = async (sql, p) => (await c.query(sql, p)).rows[0] ?? {};
async function como(uid, sql, p = [], aal = "aal2") {
  await c.query("savepoint u");
  let v, erro;
  try {
    const claims = uid ? { sub: uid, role: "authenticated", aal } : { role: "anon" };
    await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [JSON.stringify(claims), uid ?? ""]);
    await c.query(`set local role ${uid ? "authenticated" : "anon"}`);
    const r = await c.query(sql, p);
    v = r.rows[0] ? Object.values(r.rows[0])[0] : undefined;
    await c.query("reset role");
    await c.query("release savepoint u");
  } catch (e) { erro = e.message; await c.query("rollback to savepoint u"); }
  await c.query("select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)");
  return { v, erro };
}
async function tenta(uid, sql, p = []) {
  await c.query("savepoint t");
  const r = await como(uid, sql, p);
  await c.query("rollback to savepoint t");
  return r;
}
async function pg_(sql, p = []) {
  await c.query("savepoint p");
  try { const r = await c.query(sql, p); await c.query("release savepoint p"); return { v: r.rows[0] ? Object.values(r.rows[0])[0] : undefined, rows: r.rows }; }
  catch (e) { await c.query("rollback to savepoint p"); return { erro: e.message }; }
}
async function secao(fn) {
  await c.query("savepoint s");
  try { await fn(); await c.query("release savepoint s"); }
  catch (e) { falhas++; console.log("FALHA · item abortado → " + String(e.message).slice(0, 110)); await c.query("rollback to savepoint s"); }
}
const curto = (e) => (e ? String(e).slice(0, 90) : "ok");
const n2 = (x) => Math.round(Number(x) * 100) / 100;

// coleta padrão da suíte: centro de Palmas. 1 km de longitude em -10° ≈ 0,00913°
const COL = { lat: -10.18, lng: -48.33 };
const KM = 0.00913;

try {
  await c.query("begin");
  if (comMigration) {
    for (const f of MIGS) {
      const u = new URL(`../../../supabase/migrations/${f}`, import.meta.url);
      if (!existsSync(u)) continue;
      await c.query(readFileSync(u, "utf8"));
      console.log(`# ${f} aplicada DENTRO da transação`);
    }
    console.log("");
  }
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8"));
  const temCol = async (t, col) => !!(await q1("select 1 x from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [t, col])).x;
  const temFn = async (n) => !!(await q1("select 1 x from pg_proc where proname = $1", [n])).x;

  const est = await q1(`select e.id, e.profile_id from estabelecimentos e where e.ativo and e.profile_id is not null
     and not exists (select 1 from entregadores x where x.profile_id = e.profile_id) order by e.created_at limit 1`);
  const E = (await c.query(`select id, profile_id from entregadores where profile_id is not null
     and not exists (select 1 from estabelecimentos x where x.profile_id = entregadores.profile_id) order by created_at limit 6`)).rows;
  if (E.length < 6) throw new Error("fixture: precisa de 6 entregadores com login");
  const ids = E.map((e) => e.id);

  // praça isolada: só os nossos 6 existem online; ninguém tem corrida/oferta ativa; pedidos 'buscando' de produção saem da frente
  await c.query("update entregadores set is_online = false where not (id = any($1))", [ids]);
  await c.query(`update pedidos set status = 'cancelado' where entregador_id = any($1) and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ids]);
  await c.query("update ofertas set status = 'expirada' where status = 'ofertada'");
  await pg_("update pedidos set buscando_desde = now() - interval '1 day' where status = 'buscando'");
  await c.query("update estabelecimentos set saldo_carteira = 1000 where id = $1", [est.id]);
  await c.query("update config set cobranca_ativa = true, take_rate = 0.2 where id = 1");

  // posiciona o entregador i a `km` a oeste da coleta (GPS de `min` minutos atrás)
  const posiciona = (i, km, { online = true, min = 0, rating = 4.5, status = "aprovado", pausado = false } = {}) =>
    c.query(`update entregadores set status = $2, vehicle_type = 'moto', is_online = $3, rating = $4, abandonos = 0, cancel_pos_aceite = 0,
        ofertas_pausadas = $5, posicao = st_setsrid(st_makepoint($6, $7), 4326)::geography,
        ultima_posicao_at = now() - make_interval(mins => $8) where id = $1`,
      [ids[i], status, online, rating, pausado, COL.lng - km * KM, COL.lat, min]);
  const todosOffline = () => c.query("update entregadores set is_online = false, ofertas_pausadas = false where id = any($1)", [ids]);
  // pedido 'buscando' criado pelo sistema (o trigger de despacho já roda na criação)
  const pedidoSis = async () => (await q1(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1,'buscando','a',$2,$3,'b',-10.2,-48.34,'moto',2,10,8,2) returning id`, [est.id, COL.lat, COL.lng])).id;
  const ativas = async (pid) => (await c.query(`select o.id, o.entregador_id, extract(epoch from o.expira_at - o.ofertada_at)::int dur
      from ofertas o where o.pedido_id = $1 and o.status = 'ofertada' and o.expira_at > now() order by o.ofertada_at`, [pid])).rows;
  const quem = (rows) => rows.map((r) => "E" + ids.indexOf(r.entregador_id)).join(",") || "ninguém";
  const atrasa = (pid, seg) => pg_("update pedidos set buscando_desde = now() - make_interval(secs => $2) where id = $1", [pid, seg]);
  const expira = (pid) => c.query("update ofertas set expira_at = now() - interval '1 second' where pedido_id = $1 and status = 'ofertada'", [pid]);
  const livre = async () => {
    await c.query(`update pedidos set status = 'cancelado' where entregador_id = any($1) and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ids]);
    await c.query("update ofertas set status = 'expirada' where entregador_id = any($1) and status = 'ofertada'", [ids]);
  };

  // ═════════════════════════ item 1 · oferta em cascata (0086) ═════════════════════════
  await secao(async () => {
  let r;
  console.log("## Item 1 · oferta em cascata (exclusiva → 3 ao mesmo tempo → lista aberta)");
  const temCascata = await temCol("pedidos", "buscando_desde");
  await todosOffline();
  await posiciona(0, 1); await posiciona(1, 2); await posiciona(2, 3); await posiciona(3, 4); await posiciona(4, 7);

  // 1ª oferta sai na criação (pedido criado pela LOJA, pelo app)
  r = await como(est.profile_id, `insert into pedidos (estabelecimento_id, coleta_endereco, coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng,
      vehicle_type, distancia_km) values ($1,'a',$2,$3,'b',-10.2,-48.34,'moto',2) returning id`, [est.id, COL.lat, COL.lng]);
  const p1 = r.v;
  let a = p1 ? await ativas(p1) : [];
  ok("1ª oferta sai na criação do pedido, pro mais perto (E0, ~1 km)", !!p1 && a.length >= 1 && a[0].entregador_id === ids[0], r.erro ? curto(r.erro) : quem(a));
  ok("ATAQUE: estágio 1 manda pra mais de 1 entregador", a.length === 1, `${a.length} ofertas ativas (${quem(a)})`);
  ok("estágio 1 dura 20 s (não 30)", a[0]?.dur === 20, `${a[0]?.dur} s`);
  r = await tenta(E[1].profile_id, "select aceitar_corrida($1) r", [p1]);
  ok("ATAQUE: E1 fura a exclusiva do E0 pegando pela lista", r.v !== "ok", r.v ?? curto(r.erro));
  r = await como(E[1].profile_id, "select count(*)::int r from listar_corridas_disponiveis() where id = $1", [p1]);
  ok("ATAQUE: pedido do estágio 1 aparece na lista aberta", Number(r.v) === 0, r.erro ? curto(r.erro) : `${r.v} na lista`);

  // E0 recusa → nova exclusiva pro próximo (E1), não pro E0 de novo
  const of0 = a[0]?.id;
  r = await como(E[0].profile_id, "select recusar_oferta($1) r", [of0]);
  a = await ativas(p1);
  ok("E0 recusou → exclusiva passa pro E1 (só 1 ativa)", a.length === 1 && a[0].entregador_id === ids[1], quem(a));

  // estágio 2: relógio em 25 s, oferta do E1 vence → 3 ao mesmo tempo, raio de 8 km (E4 a ~7 km entra)
  await atrasa(p1, 25); await expira(p1);
  r = await pg_("select processar_ofertas() r");
  a = await ativas(p1);
  ok("estágio 2 oferta a 3 entregadores ao mesmo tempo", a.length === 3, `${a.length}: ${quem(a)} ${curto(r.erro)}`);
  ok("estágio 2 não repete quem já recusou/deixou vencer (E0, E1)", a.every((x) => x.entregador_id !== ids[0] && x.entregador_id !== ids[1]), quem(a));
  ok("raio cresce: E4 a ~7 km (fora dos 5 km) entra no estágio 2 (8 km)", a.some((x) => x.entregador_id === ids[4]), quem(a));
  ok("estágio 2 dura 30 s", a.length > 0 && a.every((x) => x.dur === 30), a.map((x) => x.dur).join(","));
  r = await como(E[2].profile_id, "select minha_oferta_atual()->>'duracao_s' r");
  ok("a tela recebe a duração real da oferta (duracao_s = 30)", r.v === "30", r.v ?? curto(r.erro));

  // 2 aceites → 1 ganhador, o outro recebe 'ja-aceita'
  const ofE2 = a.find((x) => x.entregador_id === ids[2])?.id, ofE3 = a.find((x) => x.entregador_id === ids[3])?.id;
  const r2 = await como(E[2].profile_id, "select aceitar_oferta($1) r", [ofE2]);
  const r3 = await como(E[3].profile_id, "select aceitar_oferta($1) r", [ofE3]);
  const dono = (await q1("select entregador_id e, status s from pedidos where id = $1", [p1]));
  const nAceitas = Number((await q1("select count(*) n from ofertas where pedido_id = $1 and status = 'aceita'", [p1])).n);
  ok("2 aceites: só 1 ganha (E2) e o pedido tem 1 dono", r2.v === "ok" && dono.e === ids[2] && nAceitas === 1, `E2 ${r2.v ?? curto(r2.erro)} · dono E${ids.indexOf(dono.e)} · aceitas ${nAceitas}`);
  ok("o 2º aceite recebe 'ja-aceita' (corrida já aceita)", r3.v === "ja-aceita", r3.v ?? curto(r3.erro));
  r = await como(E[3].profile_id, "select minha_oferta_atual()->>'perdida' r");
  ok("a tela do E3 é avisada que a oferta foi pega por outro", r.v === "true", r.v ?? curto(r.erro));
  await livre();

  // pausado, bloqueado e GPS velho não recebem nada, mesmo sendo os mais perto
  await todosOffline();
  await posiciona(0, 0.5, { pausado: true }); await posiciona(1, 0.6, { status: "suspenso" }); await posiciona(2, 0.7, { min: 10 });
  await posiciona(3, 3);
  const p2 = await pedidoSis();
  a = await ativas(p2);
  ok("ATAQUE: entregador PAUSADO (o mais perto) recebe oferta", !a.some((x) => x.entregador_id === ids[0]), quem(a));
  ok("ATAQUE: entregador SUSPENSO recebe oferta", !a.some((x) => x.entregador_id === ids[1]), quem(a));
  ok("ATAQUE: entregador com GPS parado há 10 min recebe oferta", !a.some((x) => x.entregador_id === ids[2]), quem(a));
  ok("a oferta vai pro E3 (~3 km, apto)", a.length === 1 && a[0].entregador_id === ids[3], quem(a));
  await livre();

  // ETA manda, nota só desempata: E0 a 1,0 km nota 3,0 × E1 a 1,1 km nota 5,0 (mesma faixa de ETA) → E1;
  // E2 a 3 km nota 5,0 × E3 a 1,5 km nota 3,0 (faixas diferentes) → o mais perto
  await todosOffline();
  await posiciona(0, 1.0, { rating: 3 }); await posiciona(1, 1.1, { rating: 5 });
  const p3 = await pedidoSis();
  a = await ativas(p3);
  ok("empate de ETA (1,0 × 1,1 km): nota maior desempata (E1, nota 5)", a[0]?.entregador_id === ids[1], quem(a));
  await livre(); await todosOffline();
  await posiciona(2, 3, { rating: 5 }); await posiciona(3, 1.5, { rating: 3 });
  const p4 = await pedidoSis();
  a = await ativas(p4);
  ok("ETA diferente: o mais perto ganha mesmo com nota menor (E3 a 1,5 km)", a[0]?.entregador_id === ids[3], quem(a));
  await livre();

  // raio: só E4 a ~7 km. estágio 1 (5 km) nada; estágio 2 (8 km) oferta. E5 a ~10 km só vê no estágio 3 (12 km)
  await todosOffline();
  await posiciona(4, 7);
  const p5 = await pedidoSis();
  a = await ativas(p5);
  ok("estágio 1 (raio 5 km): ninguém a ~7 km recebe", a.length === 0, quem(a));
  r = await pg_("select ofertar_proximo($1) r", [p5]);
  ok("ATAQUE: fallback oferta a quem está fora do raio do estágio", (await ativas(p5)).length === 0, quem(await ativas(p5)));
  await atrasa(p5, 25);
  r = await pg_("select ofertar_proximo($1) r", [p5]);
  a = await ativas(p5);
  ok("estágio 2 (raio 8 km): E4 a ~7 km recebe", a.length === 1 && a[0].entregador_id === ids[4], quem(a) + " " + curto(r.erro));
  await livre(); await todosOffline();
  await posiciona(5, 10);
  r = await como(E[5].profile_id, "select count(*)::int r from listar_corridas_disponiveis() where id = $1", [p5]);
  ok("E5 a ~10 km não vê a corrida no estágio 2", Number(r.v) === 0, r.erro ? curto(r.erro) : `${r.v} na lista`);
  r = await tenta(E[5].profile_id, "select aceitar_corrida($1) r", [p5]);
  ok("ATAQUE: E5 a ~10 km pega pela lista no estágio 2", r.v !== "ok", r.v ?? curto(r.erro));
  await atrasa(p5, 55);
  r = await pg_("select processar_ofertas() r");
  ok("estágio 3: não sai mais oferta dirigida", (await ativas(p5)).length === 0, quem(await ativas(p5)));
  r = await como(E[5].profile_id, "select count(*)::int r from listar_corridas_disponiveis() where id = $1", [p5]);
  ok("estágio 3 (raio 12 km): E5 a ~10 km vê a corrida na lista aberta", Number(r.v) === 1, r.erro ? curto(r.erro) : `${r.v} na lista`);
  r = await como(E[5].profile_id, "select aceitar_corrida($1) r", [p5]);
  ok("E5 pega a corrida da lista aberta", r.v === "ok", r.v ?? curto(r.erro));
  await posiciona(4, 3);
  r = await tenta(E[4].profile_id, "select aceitar_corrida($1) r", [p5]);
  ok("quem chega depois na lista recebe 'ja-aceita'", r.v === "ja-aceita" || (!temCascata && r.v !== "ok"), r.v ?? curto(r.erro));
  await livre();

  // o app não mexe no relógio da cascata (pularia direto pra lista aberta ou travaria na exclusiva)
  if (temCascata) {
    const p6 = await pedidoSis();
    r = await como(est.profile_id, "update pedidos set buscando_desde = now() - interval '1 hour' where id = $1 returning buscando_desde > now() - interval '1 minute'", [p6]);
    const d = (await q1("select buscando_desde > now() - interval '1 minute' x from pedidos where id = $1", [p6])).x;
    ok("ATAQUE: loja adianta o relógio da cascata por update direto", d === true, r.erro ? curto(r.erro) : `relógio recente: ${d}`);
  } else ok("ATAQUE: loja adianta o relógio da cascata por update direto", false, "sem a 0086 não há relógio de cascata");
  });

  // ═════════════════════════ item 2 · bônus chuva (0087) ═════════════════════════
  const adm = (await q1("select id from profiles where role = 'admin' order by created_at limit 1")).id;
  const op = (await q1(`select p.id from profiles p where p.role = 'estabelecimento' and p.id <> $1 order by p.created_at desc limit 1`, [est.profile_id])).id;
  await c.query("update profiles set role = 'operador' where id = $1", [op]);

  await secao(async () => {
  let r;
  console.log("\n## Item 2 · bônus chuva (leitura simulada, nunca a API real)");
  const temChuva = await temCol("pedidos", "bonus_chuva_valor");
  const reg = temChuva ? (await q1("select id from clima_regioes where nome = 'Palmas-TO'")).id : null;
  ok("fixture: região Palmas-TO semeada", !!reg, temChuva ? "" : "sem a 0087");
  // leituras: todas de agora (fonte viva), em mm/h
  const chove = async (mm, n = 1, minAtras = 0) => { for (let i = 0; i < n; i++)
    await pg_("insert into clima_leituras (regiao_id, mm_h, ok, lida_at) values ($1, $2, true, now() - make_interval(mins => $3))", [reg, mm, minAtras]); };
  const vigente = async () => Number((await pg_("select bonus_chuva_vigente($1, $2) v", [COL.lat, COL.lng])).v ?? NaN);
  const saldo = async () => Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s);
  const ped = (id) => q1("select preco_total t, preco_entregador e, preco_plataforma p, bonus_chuva_valor b, status from pedidos where id = $1", [id]);
  await pg_("update clima_regioes set modo = 'auto', chuva_estado = 'seco', ultima_leitura_ok_at = now() where id = $1", [reg]);
  await c.query("update config set cobranca_ativa = true, take_rate = 0.2 where id = 1");
  await livre(); await todosOffline();

  const p0 = await pedidoSis(); const b0 = await ped(p0);
  ok("tempo seco: pedido sem bônus", Number(b0.b ?? 0) === 0, `bônus ${b0.b}`);

  await chove(2.0, 1);
  ok("1 leitura acima do limite ainda não liga (histerese: 2 seguidas)", await vigente() === 0, String(await vigente()));
  await chove(2.0, 1);
  ok("2 leituras seguidas ≥ 1 mm/h ligam o bônus leve (+R$ 1,50)", await vigente() === 1.5, String(await vigente()));
  const aud = await pg_("select dados from audit_log where acao = 'clima_bonus_auto' order by id desc limit 1");
  ok("o liga vai pro audit_log com hora, região, mm/h e quem", !!aud.v && aud.v.para === "leve" && Number(aud.v.mm_h) === 2 && aud.v.por === "auto" && !!aud.v.at && !!aud.v.regiao,
    aud.v ? JSON.stringify(aud.v).slice(0, 90) : curto(aud.erro));

  r = await como(est.profile_id, "select bonus_chuva_vigente($1, $2) r", [COL.lat, COL.lng]);
  ok("a loja vê o bônus antes de confirmar (NovoPedidoFlow)", Number(r.v) === 1.5, r.erro ? curto(r.erro) : String(r.v));

  const s0 = await saldo();
  const p1 = await pedidoSis(); const b1 = await ped(p1);
  ok("pedido na chuva: bônus R$ 1,50 travado na confirmação", Number(b1.b) === 1.5, `bônus ${b1.b}`);
  ok("total = preço + bônus; entregador = 80% + bônus; plataforma fora do bônus",
    n2(b1.t) === n2(Number(b0.t) + 1.5) && n2(b1.e) === n2(Number(b0.e) + 1.5) && n2(b1.p) === n2(b0.p),
    `total ${b0.t}→${b1.t} · entregador ${b0.e}→${b1.e} · plataforma ${b0.p}→${b1.p}`);
  const s1 = await saldo();
  ok("débito da loja = preço + bônus", n2(s0 - s1) === n2(b1.t), `debitou ${n2(s0 - s1)} · total ${b1.t}`);
  const linhas = temChuva ? (await c.query("select tipo, valor, descricao from carteira_transacoes where pedido_id = $1 order by descricao", [p1])).rows : [];
  ok("extrato da loja: 'Entrega' + 'Bônus chuva' em linhas próprias",
    linhas.length === 2 && linhas.some((l) => l.descricao === "Bônus chuva" && Number(l.valor) === 1.5) && linhas.some((l) => l.descricao === "Entrega" && n2(l.valor) === n2(b0.t)),
    linhas.map((l) => `${l.descricao}:${l.valor}`).join(", "));

  await chove(6.0, 2);
  ok("2 leituras ≥ 5 mm/h sobem pro bônus forte (+R$ 3,00)", await vigente() === 3, String(await vigente()));
  ok("pedido já confirmado mantém o bônus travado (R$ 1,50)", Number((await ped(p1)).b) === 1.5, String((await ped(p1)).b));

  // entrega: 100% do bônus pro entregador, uma vez só
  await posiciona(0, 1);
  const se0 = Number((await q1("select coalesce(saldo,0) s from entregadores where id = $1", [ids[0]])).s);
  await pg_("update pedidos set entregador_id = $2, status = 'aceito', aceito_at = now() where id = $1", [p1, ids[0]]);
  await pg_("update pedidos set status = 'coletado', coletado_at = now() where id = $1", [p1]);
  await pg_("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [p1]);
  const se1 = Number((await q1("select coalesce(saldo,0) s from entregadores where id = $1", [ids[0]])).s);
  const pag = (await c.query("select valor, taxa from pagamentos where pedido_id = $1 and metodo = 'carteira'", [p1])).rows;
  ok("entregador recebe 80% + 100% do bônus", (await ped(p1)).status === "entregue" && n2(se1 - se0) === n2(b1.e) && n2(se1 - se0) === n2(Number(b0.e) + 1.5),
    `status ${(await ped(p1)).status} · creditou ${n2(se1 - se0)}`);
  ok("pagamento ao entregador registrado uma vez, taxa da plataforma sem o bônus",
    pag.length === 1 && n2(pag[0].valor) === n2(b1.e) && n2(pag[0].taxa) === n2(b0.p), JSON.stringify(pag));
  await pg_("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [p1]);
  const deb = Number((await q1("select coalesce(sum(case when tipo='debito' then valor else -valor end),0) v from carteira_transacoes where pedido_id = $1", [p1])).v);
  const se2 = Number((await q1("select coalesce(saldo,0) s from entregadores where id = $1", [ids[0]])).s);
  ok("sem cobrança dupla: débito do pedido = total, crédito do entregador não repete", n2(deb) === n2(b1.t) && se2 === se1, `débito ${deb} · saldo ${se1}→${se2}`);

  // estorno devolve o bônus
  const s2 = await saldo();
  const p2 = await pedidoSis(); const b2 = await ped(p2);
  await pg_("update pedidos set status = 'cancelado' where id = $1", [p2]);
  const s3 = await saldo();
  const est2 = temChuva ? (await c.query("select valor, descricao from carteira_transacoes where pedido_id = $1 and tipo = 'credito'", [p2])).rows : [];
  ok("estorno devolve preço + bônus (forte R$ 3,00) com rótulo próprio",
    Number(b2.b) === 3 && n2(s3) === n2(s2) && est2.some((l) => l.descricao === "Estorno bônus chuva" && Number(l.valor) === 3),
    `bônus ${b2.b} · saldo ${s2}→${s3} · ${est2.map((l) => `${l.descricao}:${l.valor}`).join(", ")}`);

  // desliga com 3 abaixo
  await chove(0.2, 2);
  ok("2 leituras abaixo ainda não desligam", await vigente() > 0, String(await vigente()));
  await chove(0.2, 1);
  ok("3 leituras seguidas abaixo de 1 mm/h desligam", await vigente() === 0, String(await vigente()));

  // chave manual: só admin pleno
  r = await tenta(op, "select admin_clima_modo($1, 'ligado') r", [reg]);
  ok("ATAQUE: operador liga o bônus à força", !!r.erro && r.v === undefined, r.v ?? curto(r.erro));
  r = await tenta(est.profile_id, "select admin_clima_modo($1, 'ligado') r", [reg]);
  ok("ATAQUE: loja liga/desliga o bônus", !!r.erro, r.v ?? curto(r.erro));
  r = await tenta(op, "update clima_regioes set modo = 'ligado', chuva_estado = 'forte' where id = $1 returning id", [reg]);
  const m0 = temChuva ? (await q1("select modo, chuva_estado from clima_regioes where id = $1", [reg])) : {};
  ok("ATAQUE: operador muda a região por UPDATE direto", r.v === undefined && m0.modo === "auto" && m0.chuva_estado === "seco", r.erro ? curto(r.erro) : `${m0.modo}/${m0.chuva_estado}`);
  r = await tenta(op, "update config set bonus_chuva_forte = 20 where id = 1 returning bonus_chuva_forte");
  const bf = temChuva ? Number((await q1("select bonus_chuva_forte v from config where id = 1")).v) : NaN;
  ok("ATAQUE: operador sobe o valor do bônus na config", bf === 3, String(bf));
  r = await tenta(op, "update pedidos set bonus_chuva_valor = 50 where id = $1 returning id", [p0]);
  ok("ATAQUE: operador põe bônus num pedido", r.v === undefined && Number((await ped(p0)).b ?? 0) === 0, r.erro ? curto(r.erro) : String((await ped(p0)).b));
  r = await como(adm, "select admin_clima_modo($1, 'ligado') r", [reg]);
  ok("admin pleno força ligado (sem chuva vale o leve)", r.v === "ok" && await vigente() === 1.5, `${r.v ?? curto(r.erro)} · ${await vigente()}`);
  const audM = await pg_("select ator, dados from audit_log where acao = 'clima_bonus_modo' order by id desc limit 1");
  ok("mudança manual no audit_log com quem mudou", !!audM.rows?.[0] && audM.rows[0].dados.por === adm && audM.rows[0].dados.modo_para === "ligado", curto(audM.erro));
  await chove(8, 2);
  r = await como(adm, "select admin_clima_modo($1, 'desligado') r", [reg]);
  ok("admin pleno força desligado mesmo com chuva forte", r.v === "ok" && await vigente() === 0, `${r.v ?? curto(r.erro)} · ${await vigente()}`);
  r = await como(adm, "select admin_clima_modo($1, 'auto') r", [reg]);
  ok("de volta ao automático, a chuva forte vale de novo", r.v === "ok" && await vigente() === 3, String(await vigente()));

  // fonte fora: sem leitura há 30 min, o automático não liga
  await pg_("update clima_regioes set chuva_estado = 'seco', ultima_leitura_ok_at = now() - interval '40 minutes' where id = $1", [reg]);
  await chove(9, 3, 35);
  ok("fonte fora por 30 min: chuva antiga não liga o bônus", await vigente() === 0, String(await vigente()));
  r = await como(adm, "select admin_clima_status() r");
  ok("painel do admin mostra 'fonte de clima fora'", Array.isArray(r.v) && r.v[0]?.fonte_fora === true, r.erro ? curto(r.erro) : JSON.stringify(r.v)?.slice(0, 80));
  r = await como(op, "select admin_clima_status() r");
  ok("operador vê o painel, mas sem poder mudar", Array.isArray(r.v) && r.v[0]?.pode_mudar === false, r.erro ? curto(r.erro) : "");

  // leitura assíncrona do pg_net: resposta falsa gravada à mão (nunca chama a API real; ROLLBACK no fim)
  await pg_("update clima_regioes set ultimo_request_id = -777, ultimo_request_at = now() where id = $1", [reg]);
  const fake = await pg_(`insert into net._http_response (id, status_code, content_type, content, timed_out, created)
      values (-777, 200, 'application/json', '{"current":{"time":"x","precipitation":0.5}}', false, now()) returning id`);
  if (!fake.erro) {
    await pg_("select clima_ciclo()");
    const lida = await pg_("select mm_h from clima_leituras where regiao_id = $1 order by id desc limit 1", [reg]);
    ok("cron lê a resposta do ciclo anterior: 0,5 mm/15 min = 2 mm/h", Number(lida.v) === 2, String(lida.v ?? curto(lida.erro)));
    const url = await pg_("select url from net.http_request_queue order by id desc limit 1");
    ok("URL pro Open-Meteo leva só coordenada da região e o campo pedido",
      /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=-10\.18&longitude=-48\.33&current=precipitation$/.test(url.v ?? ""), String(url.v ?? curto(url.erro)));
  } else ok("cron lê a resposta do ciclo anterior (pg_net)", false, curto(fake.erro));
  const job = await pg_("select schedule from cron.job where jobname = 'clima-chuva' and active");
  ok("cron clima-chuva a cada 10 min", job.v === "*/10 * * * *", String(job.v ?? "sem job"));
  });

  // ═════════════════════════ item 2b · a loja paga o que viu (bônus esperado) ═════════════════════════
  await secao(async () => {
  let r;
  console.log("\n## Item 2b · bônus esperado: a loja paga o que viu (app e API)");
  const temEsp = await temCol("pedidos", "bonus_chuva_esperado");
  const reg = (await pg_("select id from clima_regioes where nome = 'Palmas-TO'")).v;
  // chuva forte vigente (R$ 3,00); a loja tinha visto o leve (R$ 1,50)
  await pg_("update clima_regioes set modo = 'ligado', chuva_estado = 'forte' where id = $1", [reg]);
  const vig = Number((await pg_("select bonus_chuva_vigente($1, $2) v", [COL.lat, COL.lng])).v ?? NaN);
  ok("fixture: bônus forte vigente (R$ 3,00)", vig === 3, String(vig));
  const saldo = async () => Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s);
  const nPed = async () => Number((await q1("select count(*) n from pedidos where estabelecimento_id = $1", [est.id])).n);
  const insLoja = (esp) => como(est.profile_id, `insert into pedidos (estabelecimento_id, coleta_endereco, coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng,
      vehicle_type, distancia_km, bonus_chuva_esperado) values ($1,'a',$2,$3,'b',-10.2,-48.34,'moto',2,$4) returning id`, [est.id, COL.lat, COL.lng, esp]);

  let s0 = await saldo();
  r = temEsp ? await insLoja(3) : { erro: "sem a coluna bonus_chuva_esperado" };
  const pOk = r.v;
  const bOk = pOk ? await q1("select bonus_chuva_valor b, bonus_chuva_esperado e, preco_total t from pedidos where id = $1", [pOk]) : {};
  ok("app: esperado = vigente (R$ 3,00) → pedido criado com bônus R$ 3,00 e cobrado",
    !!pOk && Number(bOk.b) === 3 && Number(bOk.e) === 3 && n2(s0 - await saldo()) === n2(bOk.t), r.erro ? curto(r.erro) : `bônus ${bOk.b} · debitou ${n2(s0 - await saldo())} de ${bOk.t}`);

  s0 = await saldo(); let n0 = await nPed();
  r = temEsp ? await insLoja(1.5) : { erro: "" };
  ok("ATAQUE/regra: app viu R$ 1,50, vigente R$ 3,00 → aborta com 'bonus-mudou' e o valor novo",
    r.v === undefined && /bonus-mudou:3\.00/.test(r.erro ?? ""), r.v ? `criou ${r.v}` : curto(r.erro));
  ok("bonus-mudou: nenhum débito e nenhum pedido criado", n2(await saldo()) === n2(s0) && await nPed() === n0, `saldo ${s0}→${await saldo()} · pedidos ${n0}→${await nPed()}`);

  // API: mesma regra pela RPC que a rota /api/v1/pedidos chama (anon + chave)
  const chave = "appdly_live_teste_bonus_" + Date.now();
  await c.query("insert into chaves_api (estabelecimento_id, key_hash, prefixo, nome) values ($1, hash_chave($2), 'appdly_live_tes', 'teste bonus')", [est.id, chave]);
  const dados = { coleta_endereco: "a", coleta_lat: COL.lat, coleta_lng: COL.lng, entrega_endereco: "b", entrega_lat: -10.2, entrega_lng: -48.34,
    vehicle_type: "moto", distancia_km: 2, duracao_min: 8 };
  s0 = await saldo();
  r = await como(null, "select criar_pedido_via_api($1, $2::jsonb) r", [chave, JSON.stringify(dados)]);
  ok("API sem bonus_chuva_esperado → cria (vale o vigente, R$ 3,00) e cobra",
    !!r.v?.pedido_id && Number(r.v.bonus_chuva) === 3 && n2(s0 - await saldo()) === n2(r.v.preco_total), r.erro ? curto(r.erro) : JSON.stringify(r.v).slice(0, 90));
  r = await como(null, "select criar_pedido_via_api($1, $2::jsonb) r", [chave, JSON.stringify({ ...dados, bonus_chuva_esperado: 3 })]);
  ok("API com bonus_chuva_esperado = vigente → cria", !!r.v?.pedido_id && Number(r.v.bonus_chuva) === 3, r.erro ? curto(r.erro) : "");
  s0 = await saldo(); n0 = await nPed();
  r = await como(null, "select criar_pedido_via_api($1, $2::jsonb) r", [chave, JSON.stringify({ ...dados, bonus_chuva_esperado: 1.5 })]);
  ok("API com bonus_chuva_esperado diferente → recusa com 'bonus-mudou' (rota devolve 409)",
    r.v === undefined && /bonus-mudou:3\.00/.test(r.erro ?? ""), r.v ? `criou ${JSON.stringify(r.v).slice(0, 60)}` : curto(r.erro));
  ok("API recusada: nenhum débito e nenhum pedido criado", n2(await saldo()) === n2(s0) && await nPed() === n0, `saldo ${s0}→${await saldo()} · pedidos ${n0}→${await nPed()}`);

  // margem do financeiro: o bônus (repasse 100%) sai do denominador
  r = await como(adm, "select composicao_financeira() r");
  const cf = r.v ?? {};
  const agg = await q1(`select coalesce(sum(preco_plataforma),0) take, coalesce(sum(preco_total),0) fretes, coalesce(sum(bonus_chuva_valor),0) bonus
      from pedidos where status = 'entregue'`);
  const taxa = Number(cf.taxa_recargas ?? 0);
  const esperado = Math.round((Number(agg.take) - taxa) / (Number(agg.fretes) - Number(agg.bonus)) * 1000) / 10;
  const antigo = Math.round((Number(agg.take) - taxa) / Number(agg.fretes) * 1000) / 10;
  ok("fixture: há bônus chuva em pedido entregue (item 2)", Number(agg.bonus) > 0, String(agg.bonus));
  ok("margem = (take − taxas) / (fretes − bônus chuva)", Number(cf.margem_pct) === esperado && Number(cf.bonus_chuva_repassado) === n2(agg.bonus),
    r.erro ? curto(r.erro) : `margem ${cf.margem_pct} · esperado ${esperado} · com bônus no denominador seria ${antigo} · repassado ${cf.bonus_chuva_repassado}`);

  // SECURITY DEFINER com search_path fixo
  const sp = (await c.query(`select proname, coalesce(array_to_string(proconfig, ','), '') cfg from pg_proc
      where proname in ('cobrar_pedido', 'estornar_pedido') and pronamespace = 'public'::regnamespace`)).rows;
  ok("cobrar_pedido e estornar_pedido (SECURITY DEFINER) com search_path = public",
    sp.length === 2 && sp.every((x) => /search_path=public/.test(x.cfg)), sp.map((x) => `${x.proname}:${x.cfg || "sem"}`).join(" · "));
  await pg_("update clima_regioes set modo = 'auto', chuva_estado = 'seco' where id = $1", [reg]);
  });

  // ═════════════════════════ item 3 · piso do entregador (0088) ═════════════════════════
  await secao(async () => {
  console.log("\n## Item 3 · piso do entregador R$ 7,50 (a loja paga a diferença)");
  const temPiso = await temCol("config", "piso_entregador");
  ok("config.piso_entregador = 7,50", temPiso && Number((await q1("select piso_entregador v from config where id = 1")).v) === 7.5);
  await pg_("update clima_regioes set modo = 'desligado'");
  // corrida curta com mínimo baixo: 80% de R$ 6,00 = R$ 4,80 < piso
  await c.query("update config set base_moto = 3, per_km_moto = 1, min_moto = 6, take_rate = 0.2 where id = 1");
  const pc = await pedidoSis();
  const b = await q1("select preco_total t, preco_entregador e, preco_plataforma p from pedidos where id = $1", [pc]);
  ok("corrida curta paga R$ 7,50 ao entregador", n2(b.e) === 7.5, `entregador ${b.e}`);
  ok("loja paga a diferença: total = piso + plataforma (plataforma não muda)", n2(b.t) === n2(7.5 + Number(b.p)) && n2(b.p) === n2(6 * 0.2), `total ${b.t} · plataforma ${b.p}`);
  const q4 = await q1("select preco_por_config('moto', 2, 0, 0) v");
  const q2 = await q1("select preco_por_config('moto'::vehicle_type, 2::numeric) v");
  ok("cotação (preco_por_config com 2 e com 4 argumentos) bate com o pedido",
    n2(q4.v.total) === n2(b.t) && n2(q4.v.entregador) === 7.5 && n2(q2.v.total) === n2(b.t) && n2(q2.v.entregador) === 7.5,
    `4 args ${JSON.stringify(q4.v)} · 2 args ${JSON.stringify(q2.v)}`);
  const chave = "appdly_live_teste_piso_" + Date.now();
  await c.query("insert into chaves_api (estabelecimento_id, key_hash, prefixo, nome) values ($1, hash_chave($2), 'appdly_live_tes', 'teste piso')", [est.id, chave]);
  const api = await pg_("select cotar_via_api($1, 2) v", [chave]);
  ok("cotação da API bate com o pedido", !!api.v && n2(api.v.moto.total) === n2(b.t) && n2(api.v.moto.entregador) === 7.5, api.erro ? curto(api.erro) : JSON.stringify(api.v?.moto));
  // corrida longa: 80% já passa do piso, nada muda
  const longo = await q1("select preco_por_config('moto', 20, 0, 0) v");
  ok("corrida longa não muda (80% de R$ 23,00 = R$ 18,40)", n2(longo.v.total) === 23 && n2(longo.v.entregador) === 18.4, JSON.stringify(longo.v));
  const r = await tenta(op, "update config set piso_entregador = 0 where id = 1 returning id");
  const pz = temPiso ? Number((await q1("select piso_entregador v from config where id = 1")).v) : NaN;
  ok("ATAQUE: operador zera o piso na config", pz === 7.5, r.erro ? curto(r.erro) : String(pz));
  });
} catch (e) {
  falhas++;
  console.log("ERRO · " + e.message);
} finally {
  await c.query("rollback");
  await c.end();
  console.log(`\n${falhas === 0 ? "OK" : "FALHAS: " + falhas} · ROLLBACK feito, nada gravado`);
  process.exit(falhas ? 1 : 0);
}
