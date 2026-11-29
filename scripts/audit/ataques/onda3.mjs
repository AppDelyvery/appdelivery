// Suíte da Onda 3 (0078) · recarga, saque, despacho, acesso e jobs. Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda3.mjs --com-migration  → pré-voo   ·  sem flag → prova pós-aplicação
import { readFileSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d !== "" ? " → " + d : ""}`); };
const q1 = async (sql, p) => (await c.query(sql, p)).rows[0] ?? {};
// roda como um usuário (ou anon) e volta a ser postgres; devolve { v: 1ª coluna da 1ª linha, erro }
async function como(uid, sql, p = []) {
  await c.query("savepoint u");
  let v, erro;
  try {
    const claims = uid ? { sub: uid, role: "authenticated" } : { role: "anon" };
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
async function pg_(sql, p = []) { // como postgres, com savepoint (erro não derruba a transação)
  await c.query("savepoint p");
  try { const r = await c.query(sql, p); await c.query("release savepoint p"); return { v: r.rows[0] ? Object.values(r.rows[0])[0] : undefined }; }
  catch (e) { await c.query("rollback to savepoint p"); return { erro: e.message }; }
}

try {
  await c.query("begin");
  if (process.argv.includes("--com-migration")) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0078_onda3_dinheiro_despacho.sql", import.meta.url), "utf8"));
    console.log("# 0078 aplicada DENTRO da transação\n");
  }
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  const est = await q1(`select e.id, e.profile_id from estabelecimentos e where e.ativo and e.profile_id is not null
     and not exists (select 1 from entregadores x where x.profile_id = e.profile_id) order by e.created_at limit 1`);
  const est2 = await q1("select id from estabelecimentos where id <> $1 order by created_at limit 1", [est.id]);
  const ent = await q1(`select id, profile_id from entregadores where profile_id is not null
     and not exists (select 1 from estabelecimentos x where x.profile_id = entregadores.profile_id) order by created_at limit 1`);
  const adm = await q1(`select p.id, u.email from profiles p join auth.users u on u.id = p.id where p.role = 'admin'
     and not exists (select 1 from auth.mfa_factors f where f.user_id = p.id) order by u.created_at limit 1`);
  const opr = await q1(`select p.id from profiles p where p.role = 'estabelecimento' and p.id <> $1 order by p.id limit 1`, [est.profile_id]);
  const alvo = await q1(`select p.id, u.email from profiles p join auth.users u on u.id = p.id where p.role = 'estabelecimento'
     and p.id not in ($1, $2) order by p.id limit 1`, [est.profile_id, opr.id]);
  await c.query("update profiles set role = 'operador' where id = $1", [opr.id]);
  await c.query(`update entregadores set status = 'aprovado', vehicle_type = 'moto', is_online = false, ultima_posicao_at = null, saldo = 0 where id = $1`, [ent.id]);
  await c.query(`update pedidos set status = 'cancelado' where entregador_id = $1 and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ent.id]);
  const novoPedido = async () => (await q1(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1,'buscando','a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,10,8,2) returning id`, [est.id])).id;
  const saldoEst = async () => Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s ?? 0);
  const saldoEnt = async () => Number((await q1("select saldo s from entregadores where id = $1", [ent.id])).s ?? 0);

  console.log("## Recarga");
  const r1 = (await q1("insert into recargas (estabelecimento_id, valor, asaas_payment_id) values ($1, 100, 'pay_o3_a') returning id", [est.id])).id;
  await c.query("insert into recargas (estabelecimento_id, valor, asaas_payment_id) values ($1, 100, 'pay_o3_b')", [est.id]);
  const s0 = await saldoEst();
  const a = await pg_("select confirmar_recarga('pay_o3_a', 100, $1)", [r1]);
  ok("pagamento confirmado credita R$ 100", a.v === "ok" && (await saldoEst()) === s0 + 100, a.v ?? a.erro);
  const a2 = await pg_("select confirmar_recarga('pay_o3_a', 100, $1)", [r1]);
  ok("o 2º evento do mesmo pagamento não credita de novo", a2.v === "ja-processada" && (await saldoEst()) === s0 + 100, a2.v ?? a2.erro);
  const b = await pg_("select confirmar_recarga('pay_o3_b', 99999, (select id::text from recargas where asaas_payment_id = 'pay_o3_b'))");
  ok("valor pago diferente do registrado é recusado", b.v === "valor-divergente", b.v ?? b.erro);
  const b2 = await pg_("select confirmar_recarga('pay_o3_b', 100, 'outra-coisa')");
  ok("referência que não é a recarga é recusada", b2.v === "referencia-divergente", b2.v ?? b2.erro);
  const e1 = await pg_("select estornar_recarga('pay_o3_a')");
  ok("estorno no Asaas tira o crédito da carteira", e1.v === "ok" && (await saldoEst()) === s0, e1.v ?? e1.erro);
  const e2 = await pg_("select estornar_recarga('pay_o3_a')");
  ok("estorno repetido não debita 2 vezes", e2.v === "ja-processada" && (await saldoEst()) === s0, e2.v ?? e2.erro);
  const f1 = await como(est.profile_id, "select confirmar_recarga('pay_o3_b', 100, 'x')");
  const f2 = await como(null, "select estornar_recarga('pay_o3_b')");
  ok("lojista e anônimo não chamam crédito/estorno", !!f1.erro && !!f2.erro, `${f1.erro ? "barrado" : "chamou"} / ${f2.erro ? "barrado" : "chamou"}`);

  console.log("\n## Saque");
  const sq1 = (await q1("insert into saques (entregador_id, valor, chave_pix) values ($1, 50, 'x') returning id", [ent.id])).id;
  const env1 = await pg_("select finalizar_saque($1, 'enviado', 'tr_o3_1')", [sq1]);
  const st1 = (await q1("select status from saques where id = $1", [sq1])).status;
  ok("transferência criada NÃO marca pago (espera o Asaas)", env1.v === "ok" && st1 === "processando", `${env1.v ?? env1.erro} · ${st1}`);
  const pg1 = await pg_("select finalizar_saque_por_transfer('tr_o3_1', 'pago')");
  const st1b = (await q1("select status from saques where id = $1", [sq1])).status;
  ok("TRANSFER_DONE marca pago", pg1.v === "ok" && st1b === "pago", `${pg1.v ?? pg1.erro} · ${st1b}`);
  const pg1b = await pg_("select finalizar_saque_por_transfer('tr_o3_1', 'falhou')");
  ok("saque pago não volta a falhar (sem estorno indevido)", pg1b.v === "ja-finalizado", pg1b.v ?? pg1b.erro);
  const sq2 = (await q1("insert into saques (entregador_id, valor, chave_pix) values ($1, 40, 'x') returning id", [ent.id])).id;
  await pg_("select finalizar_saque($1, 'enviado', 'tr_o3_2')", [sq2]);
  const se0 = await saldoEnt();
  const fl = await pg_("select finalizar_saque_por_transfer('tr_o3_2', 'falhou')");
  ok("TRANSFER_FAILED devolve o valor ao entregador", fl.v === "ok" && (await saldoEnt()) === se0 + 40, `${fl.v ?? fl.erro} · ${se0}→${await saldoEnt()}`);
  const f3 = await como(ent.profile_id, "select finalizar_saque_por_transfer('tr_o3_2', 'falhou')");
  ok("entregador não finaliza saque pelo id da transferência", !!f3.erro, f3.erro ? "barrado" : String(f3.v));

  console.log("\n## Despacho");
  const pv = await novoPedido();
  await c.query("update pedidos set created_at = now() - interval '30 minutes' where id = $1", [pv]);
  await c.query("update config set sla_buscando_cancel_min = 5 where id = 1");
  const dr = await pg_("select detectar_pedidos_em_risco()");
  const pvs = (await q1("select status from pedidos where id = $1", [pv])).status;
  ok("SLA ligado: watchdog cancela o pedido parado sem quebrar o cron", !dr.erro && pvs === "cancelado", dr.erro ?? pvs);
  await c.query("update config set sla_buscando_cancel_min = 0 where id = 1");

  const pA = await novoPedido(), pB = await novoPedido(), pC = await novoPedido();
  // 0086 (cascata): a lista aberta só vale no estágio 3 → joga o relógio da cascata pra trás (sem a 0086 a coluna não existe e nada muda)
  for (const p of [pA, pB, pC]) await pg_("update pedidos set buscando_desde = now() - interval '1 hour' where id = $1", [p]);
  const off = await como(ent.profile_id, "select aceitar_corrida($1)", [pA]);
  ok("entregador offline não pega corrida da lista", off.v === "offline", off.v ?? off.erro);
  await c.query("update entregadores set is_online = true, ultima_posicao_at = now() - interval '20 minutes' where id = $1", [ent.id]);
  const sg = await como(ent.profile_id, "select aceitar_corrida($1)", [pA]);
  ok("online mas com GPS parado há 20 min não pega", sg.v === "sem-gps", sg.v ?? sg.erro);
  await c.query("update entregadores set ultima_posicao_at = now(), posicao = st_setsrid(st_makepoint(-48.3301, -10.1801), 4326)::geography where id = $1", [ent.id]);
  const ac = await como(ent.profile_id, "select aceitar_corrida($1)", [pA]);
  ok("online com GPS vivo pega a corrida", ac.v === "ok", ac.v ?? ac.erro);
  const oc = await como(ent.profile_id, "select aceitar_corrida($1)", [pB]);
  ok("com corrida ativa não pega a 2ª pela lista", oc.v === "ocupado", oc.v ?? oc.erro);
  const of = (await q1("insert into ofertas (pedido_id, entregador_id, status, expira_at) values ($1, $2, 'ofertada', now() + interval '30 seconds') returning id", [pC, ent.id])).id;
  const ao = await como(ent.profile_id, "select aceitar_oferta($1)", [of]);
  ok("com corrida ativa não aceita oferta de outra", ao.v === "ocupado", ao.v ?? ao.erro);
  const dup = await pg_("update pedidos set entregador_id = $1, status = 'aceito', aceito_at = now() where id = $2", [ent.id, pB]);
  ok("o banco recusa 2 pedidos ativos no mesmo entregador", !!dup.erro, dup.erro ? "recusado" : "aceitou 2!");

  await c.query("update pedidos set status = 'a_caminho_coleta', aceito_at = now() - interval '10 minutes' where id = $1", [pA]);
  await c.query("update entregadores set ultima_posicao_at = now() - interval '10 minutes' where id = $1", [ent.id]);
  const lib = await pg_("select liberar_aceites_travados()");
  const pAs = (await q1("select status, entregador_id from pedidos where id = $1", [pA]));
  const canc = (await q1("select por from cancelamentos where pedido_id = $1 order by created_at desc limit 1", [pA])).por;
  ok("a caminho da coleta com GPS parado volta para a fila, como 'sistema'", !lib.erro && pAs.status === "buscando" && !pAs.entregador_id && canc === "sistema",
    `${lib.erro ?? lib.v} · ${pAs.status} · por=${canc}`);

  console.log("\n## Acesso");
  await como(opr.id, "update profiles set role = 'admin' where id = auth.uid()");
  const r_op = (await q1("select role from profiles where id = $1", [opr.id])).role;
  ok("operador não se promove a admin", r_op === "operador", r_op);
  await como(opr.id, "update profiles set role = 'admin' where id = $1", [alvo.id]);
  const r_al = (await q1("select role from profiles where id = $1", [alvo.id])).role;
  ok("operador não promove outra conta", r_al === "estabelecimento", r_al);
  const dop = await como(opr.id, "select definir_operador($1, true)", [alvo.email]);
  ok("operador não cria operador", dop.v === "so-admin", dop.v ?? dop.erro);
  if (adm.id) {
    const d1 = await como(adm.id, "select definir_operador($1, true)", [alvo.email]);
    const r1b = (await q1("select role from profiles where id = $1", [alvo.id])).role;
    ok("admin cria operador (a RPC funciona de novo)", d1.v === "ok" && r1b === "operador", `${d1.v ?? d1.erro} · ${r1b}`);
    const d2 = await como(adm.id, "select definir_operador($1, false)", [alvo.email]);
    const r1c = (await q1("select role from profiles where id = $1", [alvo.id])).role;
    ok("admin desliga operador", d2.v === "ok" && r1c === "estabelecimento", `${d2.v ?? d2.erro} · ${r1c}`);
    const d3 = await como(adm.id, "select definir_operador($1, true)", [adm.email]);
    ok("definir_operador não rebaixa um admin", d3.v === "papel-incompativel", d3.v ?? d3.erro);
  } else ok("há admin sem MFA para testar", false, "nenhum");

  const papel = (await q1("select papel from estabelecimento_membros limit 1")).papel ?? "gerente";
  await c.query("insert into estabelecimento_membros (estabelecimento_id, profile_id, papel, ativo, created_at) values ($1, $2, $3, true, now() - interval '1 year')", [est2.id, est.profile_id, papel]);
  const eu = await como(est.profile_id, "select estab_do_usuario()");
  ok("dono de uma loja e membro de outra opera na própria", eu.v === est.id, `${eu.v === est.id ? "própria" : eu.v === est2.id ? "a outra!" : eu.erro ?? eu.v}`);

  console.log("\n## Jobs");
  const velho = (await q1("select count(*) n from cron.job_run_details where end_time < now() - interval '4 days'")).n; // job diário: até 4 dias é normal
  const job = (await q1("select count(*) n from cron.job where jobname = 'limpar-log-cron'")).n;
  ok("log do cron limpo e com faxina diária agendada", velho === "0" && job === "1", `velhos=${velho} · job=${job}`);
} catch (e) { falhas++; console.log("FALHA · " + e.message); }
finally {
  await c.query("rollback"); await c.end();
  console.log(`\n# ROLLBACK feito · ${falhas ? falhas + " FALHA(S)" : "TUDO PASSOU"}`);
  process.exit(falhas ? 1 : 0);
}
