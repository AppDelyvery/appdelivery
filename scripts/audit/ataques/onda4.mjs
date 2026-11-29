// Suíte da Onda 4 (preparo 30/11 · 0081+) · documento, pausa de oferta, espera na coleta, papéis e raio.
// Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda4.mjs --com-migration → aplica 0081..0085 dentro da transação (pré-voo)
//   node scripts/audit/ataques/onda4.mjs                  → sem migration: os ATAQUES devem FALHAR (prova de que o furo existe)
//   PRE_MIG=<arquivo>                                     → aplica mais uma migration futura por cima
import { readFileSync, existsSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
const comMigration = process.argv.includes("--com-migration");
const MIGS = ["0081_cpf_cnpj_digito.sql", "0082_pausar_ofertas.sql", "0083_espera_na_coleta.sql", "0084_operador_sem_dinheiro_e_raio.sql", "0085_cron_processar_ofertas.sql"];
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d !== "" ? " → " + d : ""}`); };
const q1 = async (sql, p) => (await c.query(sql, p)).rows[0] ?? {};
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
// igual ao `como`, mas SEMPRE desfaz (testa se passa sem deixar a linha pros próximos casos)
async function tenta(uid, sql, p = []) {
  await c.query("savepoint t");
  const r = await como(uid, sql, p);
  await c.query("rollback to savepoint t");
  return r;
}
async function pg_(sql, p = []) {
  await c.query("savepoint p");
  try { const r = await c.query(sql, p); await c.query("release savepoint p"); return { v: r.rows[0] ? Object.values(r.rows[0])[0] : undefined }; }
  catch (e) { await c.query("rollback to savepoint p"); return { erro: e.message }; }
}
// cada item roda isolado: erro (ex.: coluna que só existe com a migration) não derruba os outros
async function secao(fn) {
  await c.query("savepoint s");
  try { await fn(); await c.query("release savepoint s"); }
  catch (e) { falhas++; console.log("FALHA · item abortado → " + String(e.message).slice(0, 90)); await c.query("rollback to savepoint s"); }
}
const curto = (e) => (e ? String(e).slice(0, 90) : "ok");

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
  const temFn = async (n) => !!(await q1("select 1 x from pg_proc where proname = $1", [n])).x;

  const est = await q1(`select e.id, e.profile_id from estabelecimentos e where e.ativo and e.profile_id is not null
     and not exists (select 1 from entregadores x where x.profile_id = e.profile_id) order by e.created_at limit 1`);
  const ent = await q1(`select id, profile_id from entregadores where profile_id is not null
     and not exists (select 1 from estabelecimentos x where x.profile_id = entregadores.profile_id) order by created_at limit 1`);

  // ───────────────────────── item 2 · documento ─────────────────────────
  console.log("## Item 2 · CPF/CNPJ com dígito verificador");
  let r = await tenta(est.profile_id, `insert into entregadores (profile_id, nome, cpf, vehicle_type) values (auth.uid(), 'X', '123.456.789-00', 'moto') returning id`);
  ok("ATAQUE: se cadastra entregador com CPF inventado (123.456.789-00)", !!r.erro, curto(r.erro));
  r = await tenta(est.profile_id, `insert into entregadores (profile_id, nome, cpf, vehicle_type) values (auth.uid(), 'X', '111.111.111-11', 'moto') returning id`);
  ok("ATAQUE: CPF de dígito repetido (111.111.111-11)", !!r.erro, curto(r.erro));
  r = await tenta(est.profile_id, `insert into entregadores (profile_id, nome, cpf, vehicle_type) values (auth.uid(), 'X', '529.982.247-25', 'moto') returning cpf`);
  ok("cadastro com CPF válido (529.982.247-25) passa", !r.erro, curto(r.erro));
  r = await tenta(ent.profile_id, `insert into estabelecimentos (profile_id, razao_social, cnpj) values (auth.uid(), 'Loja X', '11.222.333/0001-00')`);
  ok("ATAQUE: loja com CNPJ inventado (11.222.333/0001-00)", !!r.erro, curto(r.erro));
  r = await tenta(ent.profile_id, `insert into estabelecimentos (profile_id, razao_social, cnpj) values (auth.uid(), 'Loja X', '11.222.333/0001-81')`);
  ok("loja com CNPJ válido (11.222.333/0001-81) passa", !r.erro, curto(r.erro));
  r = await tenta(ent.profile_id, `insert into estabelecimentos (profile_id, razao_social, cnpj) values (auth.uid(), 'Loja X', '529.982.247-25')`);
  ok("loja MEI com CPF válido passa", !r.erro, curto(r.erro));
  r = await tenta(ent.profile_id, `insert into estabelecimentos (profile_id, razao_social) values (auth.uid(), 'Loja X')`);
  ok("loja sem CNPJ (campo opcional) passa", !r.erro, curto(r.erro));
  r = await pg_(`update entregadores set status = status where id = $1 returning id`, [ent.id]);
  ok("linha antiga continua editável (update sem mexer no CPF)", !r.erro, curto(r.erro));
  if (await temFn("cpf_valido")) {
    const ruins = await q1(`select (select count(*) from entregadores where not cpf_valido(cpf)) cpf_ruim,
      (select count(*) from entregadores) cpf_total,
      (select count(*) from estabelecimentos where cnpj is not null and btrim(cnpj) <> '' and not cnpj_ou_cpf_valido(cnpj)) cnpj_ruim,
      (select count(*) from estabelecimentos where cnpj is not null and btrim(cnpj) <> '') cnpj_total`);
    console.log(`  info · já no banco: ${ruins.cpf_ruim}/${ruins.cpf_total} CPF inválidos · ${ruins.cnpj_ruim}/${ruins.cnpj_total} CNPJ inválidos (ficam; a regra vale ao entrar/mudar)`);
  }

  await secao(async () => {
  let r;
  // ───────────────────────── item 3a · pausar ofertas ─────────────────────────
  console.log("\n## Item 3a · pausar novas ofertas (segue online)");
  // praça isolada: só o nosso entregador online, perto da coleta, GPS fresco, sem corrida ativa
  await c.query("update entregadores set is_online = false where id <> $1", [ent.id]);
  await c.query(`update pedidos set status = 'cancelado' where entregador_id = $1 and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ent.id]);
  await c.query(`update entregadores set status = 'aprovado', vehicle_type = 'moto', is_online = true,
      posicao = st_setsrid(st_makepoint(-48.3301, -10.1801), 4326)::geography, ultima_posicao_at = now() where id = $1`, [ent.id]);
  await c.query("update ofertas set status = 'expirada' where entregador_id = $1 and status = 'ofertada'", [ent.id]);
  const novoPedido = async () => (await q1(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1,'buscando','a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,10,8,2) returning id`, [est.id])).id;
  const temPausa = await temFn("pausar_ofertas");
  r = await como(ent.profile_id, "select pausar_ofertas(true) r");
  ok("entregador online pausa as ofertas (RPC)", r.v === "pausado", curto(r.erro) + (r.v ? " · " + r.v : ""));
  const p3a = await novoPedido();
  await pg_("update ofertas set status = 'expirada' where pedido_id = $1", [p3a]); // zera o que o trigger de 'buscando' tenha ofertado
  r = await pg_("select ofertar_proximo($1) r", [p3a]);
  const recebeu = !!(await q1("select 1 x from ofertas where pedido_id = $1 and entregador_id = $2 and status = 'ofertada'", [p3a, ent.id])).x;
  ok("ATAQUE: entregador PAUSADO ainda recebe oferta nova do despacho", temPausa && !recebeu, recebeu ? "recebeu oferta" : (temPausa ? "não recebeu" : "sem a 0082 não há pausa"));
  const online = (await q1("select is_online o from entregadores where id = $1", [ent.id])).o;
  ok("pausado continua online", online === true);
  r = await pg_("select qtd_entregadores_praca($1) r", [p3a]);
  ok("loja não conta o pausado como 'entregador na praça'", temPausa && Number(r.v) === 0, String(r.v ?? r.erro));
  r = await como(ent.profile_id, "update entregadores set ofertas_pausadas = false where profile_id = auth.uid() returning ofertas_pausadas");
  const aindaPausado = (await q1("select ofertas_pausadas p from entregadores where id = $1", [ent.id])).p;
  ok("update direto da coluna é desfeito pelo guard (só a RPC muda)", aindaPausado === true, String(aindaPausado));
  r = await como(ent.profile_id, "select pausar_ofertas(false) r");
  await pg_("update ofertas set status = 'expirada' where pedido_id = $1", [p3a]);
  await pg_("delete from ofertas where pedido_id = $1", [p3a]);
  r = await pg_("select ofertar_proximo($1) r", [p3a]);
  const recebeu2 = !!(await q1("select 1 x from ofertas where pedido_id = $1 and entregador_id = $2 and status = 'ofertada'", [p3a, ent.id])).x;
  ok("retomou → volta a receber oferta", recebeu2, curto(r.erro));
  await pg_("update ofertas set status = 'expirada' where entregador_id = $1 and status = 'ofertada'", [ent.id]);
  await como(ent.profile_id, "select pausar_ofertas(true) r");
  await como(ent.profile_id, "select definir_disponibilidade(false) r");
  const zerou = (await q1("select ofertas_pausadas p from entregadores where id = $1", [ent.id])).p;
  ok("desconectar zera a pausa (próximo login entra recebendo)", temPausa && zerou === false, String(zerou));
  r = await como(ent.profile_id, "select pausar_ofertas(true) r");
  ok("offline não pausa (pausa é só pra quem está online)", !!r.erro, curto(r.erro));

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
