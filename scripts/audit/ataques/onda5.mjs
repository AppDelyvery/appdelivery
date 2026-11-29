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

  // ITENS-SEGUINTES
} catch (e) {
  falhas++;
  console.log("ERRO · " + e.message);
} finally {
  await c.query("rollback");
  await c.end();
  console.log(`\n${falhas === 0 ? "OK" : "FALHAS: " + falhas} · ROLLBACK feito, nada gravado`);
  process.exit(falhas ? 1 : 0);
}
