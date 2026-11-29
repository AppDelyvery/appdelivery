// Suíte da Onda 4 (preparo 30/11 · 0081+) · documento, pausa de oferta, espera na coleta, papéis e raio.
// Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda4.mjs --com-migration → aplica 0081..0084 dentro da transação (pré-voo)
//   node scripts/audit/ataques/onda4.mjs                  → sem migration: os ATAQUES devem FALHAR (prova de que o furo existe)
//   PRE_MIG=<arquivo>                                     → aplica mais uma migration futura por cima
import { readFileSync, existsSync, readdirSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
const comMigration = process.argv.includes("--com-migration");
const MIGS = ["0081_cpf_cnpj_digito.sql", "0082_pausar_ofertas.sql", "0083_espera_na_coleta.sql", "0084_operador_sem_dinheiro_e_raio.sql"];
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d !== "" ? " → " + d : ""}`); };
const q1 = async (sql, p) => (await c.query(sql, p)).rows[0] ?? {};
async function como(uid, sql, p = []) {
  await c.query("savepoint u");
  let v, erro;
  try {
    const claims = uid ? { sub: uid, role: "authenticated", aal: "aal2" } : { role: "anon" };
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

  await secao(async () => {
  let r;
  // ───────────────────────── item 3c · espera na coleta ─────────────────────────
  console.log("\n## Item 3c · espera na coleta (10 min grátis, depois por minuto)");
  await c.query("update config set cobranca_ativa = true, valor_espera_bloco = 4, espera_bloco_min = 10, take_rate = 0.2 where id = 1");
  const temEspera = await temFn("cheguei_na_coleta");
  // pedido já aceito pelo nosso entregador (criado como sistema: preço fixo 10/8/2, sem passar pela cobrança de 'buscando')
  const pedidoAceito = async (declarado = 0) => (await q1(`insert into pedidos (estabelecimento_id, entregador_id, status, aceito_at,
      coleta_endereco, coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km,
      preco_total, preco_entregador, preco_plataforma, minutos_espera)
    values ($1,$2,'aceito',now(),'a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,10,8,2,$3) returning id`, [est.id, ent.id, declarado])).id;
  const pc = await pedidoAceito();
  r = await tenta(est.profile_id, "select cheguei_na_coleta($1, -48.33, -10.18) r", [pc]);
  ok("ATAQUE: outra conta (a loja) marca 'cheguei' pelo entregador", temEspera && !!r.erro, temEspera ? curto(r.erro) : "sem a 0083 não há relógio de espera");
  r = await tenta(ent.profile_id, "select cheguei_na_coleta($1, -48.36, -10.18) r", [pc]); // ~3,3 km a oeste
  ok("ATAQUE: entregador marca chegada LONGE da coleta (relógio começa antes de chegar)", temEspera && !!r.erro, temEspera ? curto(r.erro) : "sem a 0083 não há geofence");
  r = await como(ent.profile_id, "select cheguei_na_coleta($1, -48.3301, -10.1801) r", [pc]);
  ok("entregador no ponto (~15 m) marca chegada", !r.erro, curto(r.erro));
  r = await como(ent.profile_id, "update pedidos set chegou_coleta_at = now() - interval '2 hours' where id = $1 returning id", [pc]);
  const adiantou = (await q1("select chegou_coleta_at < now() - interval '1 hour' x from pedidos where id = $1", [pc]).catch(() => ({}))).x;
  ok("ATAQUE: entregador adianta o relógio com update direto", temEspera && adiantou === false, r.erro ? curto(r.erro) : "relógio adiantado: " + adiantou);
  r = await como(est.profile_id, `insert into pedidos (estabelecimento_id, coleta_endereco, coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng,
      vehicle_type, distancia_km, espera_extra_valor) values ($1,'a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,-50) returning espera_extra_valor`, [est.id]);
  ok("ATAQUE: loja cria pedido com espera_extra_valor negativa (desconto)", temEspera && (!!r.erro || Number(r.v) === 0), temEspera ? (r.erro ? curto(r.erro) : "gravou " + r.v) : "sem a 0083 a coluna não existe");
  // 25 min de espera, nada declarado → 25 - 10 = 15 min × R$0,40 = R$6,00 (entregador R$4,80)
  await pg_("update pedidos set chegou_coleta_at = now() - interval '25 minutes 10 seconds' where id = $1", [pc]);
  const b = await q1("select preco_total t, preco_entregador e, preco_plataforma p from pedidos where id = $1", [pc]);
  const saldo0 = Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s ?? 0);
  r = await como(ent.profile_id, "select registrar_coleta($1, '') r", [pc]);
  const x = await q1("select espera_extra_min m, espera_extra_valor v, preco_total t, preco_entregador e, preco_plataforma p from pedidos where id = $1", [pc]);
  const dif = (a, z) => Math.round((Number(a) - Number(z)) * 100) / 100;
  ok("25 min esperando → cobra 15 min = R$6,00 (+6 no total, +4,80 entregador, +1,20 plataforma)",
    Number(x.m) === 15 && Number(x.v) === 6 && dif(x.t, b.t) === 6 && dif(x.e, b.e) === 4.8 && dif(x.p, b.p) === 1.2,
    `${r.v ?? r.erro} · min ${x.m} · R$ ${x.v} · ${x.t}/${x.e}/${x.p}`);
  const deb = await q1("select coalesce(sum(valor),0) v from carteira_transacoes where pedido_id = $1 and tipo = 'debito'", [pc]);
  const saldo1 = Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s ?? 0);
  ok("carteira da loja debitada em R$6,00, ligada ao pedido", Number(deb.v) === 6 && Math.abs(saldo0 - saldo1 - 6) < 0.001, `debito ${deb.v} · saldo ${saldo0} → ${saldo1}`);
  await pg_("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [pc]);
  const pago = await q1("select valor, taxa from pagamentos where pedido_id = $1 and metodo = 'carteira'", [pc]);
  ok("na entrega o entregador recebe preço + espera", Number(pago.valor) === Number(x.e) && dif(pago.valor, b.e) === 4.8, `${pago.valor} · taxa ${pago.taxa}`);
  // dentro da tolerância
  const pt = await pedidoAceito();
  await como(ent.profile_id, "select cheguei_na_coleta($1, -48.33, -10.18) r", [pt]);
  await pg_("update pedidos set chegou_coleta_at = now() - interval '8 minutes' where id = $1", [pt]);
  await como(ent.profile_id, "select registrar_coleta($1, '') r", [pt]);
  r = await q1("select espera_extra_valor v, preco_total t from pedidos where id = $1", [pt]);
  ok("8 min (dentro dos 10 grátis) → R$0", Number(r.v) === 0, `${r.v} · total ${r.t}`);
  await pg_("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [pt]);
  // declarado conta como pago adiantado + teto de 60 min
  const pd = await pedidoAceito(20);
  await como(ent.profile_id, "select cheguei_na_coleta($1, -48.33, -10.18) r", [pd]);
  await pg_("update pedidos set chegou_coleta_at = now() - interval '200 minutes' where id = $1", [pd]);
  await como(ent.profile_id, "select registrar_coleta($1, '') r", [pd]);
  r = await q1("select espera_extra_min m, espera_extra_valor v from pedidos where id = $1", [pd]);
  await pg_("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [pd]);
  ok("loja declarou 20 min e a espera foi 200 → extra para no teto (20 + 40 = 60 min, R$16)", Number(r.m) === 40 && Number(r.v) === 16, `${r.m} min · R$ ${r.v}`);
  // sem marcar chegada → nada
  const pn = await pedidoAceito();
  await como(ent.profile_id, "select registrar_coleta($1, '') r", [pn]);
  r = await q1("select espera_extra_valor v from pedidos where id = $1", [pn]);
  ok("coleta sem 'cheguei' marcado → sem espera cobrada", Number(r.v ?? 0) === 0, String(r.v));
  r = await como(ent.profile_id, "select chegou_coleta_at, espera_extra_valor from pedidos where id = $1", [pc]);
  ok("entregador lê as colunas novas (grant por coluna)", temEspera && !r.erro, curto(r.erro));
  });

  await secao(async () => {
  let r;
  // ───────────────────────── item 4 · DIN-14 operador sem dinheiro ─────────────────────────
  console.log("\n## Item 4 · operador não mexe em dinheiro (DIN-14) + trilha de auditoria");
  const temPleno = await temFn("is_admin_pleno");
  const adm = (await q1("select id from profiles where role = 'admin' order by created_at limit 1")).id;
  const op = (await q1(`select p.id from profiles p where p.role = 'estabelecimento' and p.id <> $1 order by p.created_at desc limit 1`, [est.profile_id])).id;
  await c.query("update profiles set role = 'operador' where id = $1", [op]);
  r = await como(op, "select is_admin() r");
  ok("fixture: operador passa como is_admin() (despacho/suporte seguem com ele)", r.v === true, curto(r.erro));
  const auditou = async (acao, alvo) => !!(await q1("select 1 x from audit_log where acao = $1 and ($2::text is null or alvo = $2)", [acao, alvo]).catch(() => ({}))).x;

  // config
  const tr0 = Number((await q1("select take_rate t from config where id = 1")).t);
  await como(op, "update config set take_rate = 0.05, cobranca_ativa = false where id = 1 returning id");
  const tr1 = Number((await q1("select take_rate t from config where id = 1")).t);
  ok("ATAQUE: operador baixa a take_rate / desliga a cobrança na config", tr1 === tr0, `${tr0} → ${tr1}`);
  await como(op, "update config_privada set pin_supervisor = 'x' where id = 1 returning id");
  const pin = (await q1("select pin_supervisor = 'x' x from config_privada where id = 1")).x;
  ok("ATAQUE: operador troca o PIN de supervisor (config_privada)", pin !== true, String(pin));
  r = await como(adm, "update config set take_rate = 0.21 where id = 1 returning take_rate");
  ok("admin pleno altera a config", Number(r.v) === 0.21, curto(r.erro));
  ok("mudança de config fica no audit_log (antes/depois)", temPleno && await auditou("config_alterada", "config"));

  // disputa com reembolso
  const pdz = (await q1(`insert into pedidos (estabelecimento_id, entregador_id, status, aceito_at, entregue_at, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km) values ($1,$2,'entregue',now(),now(),'a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2) returning id`, [est.id, ent.id])).id;
  await c.query("insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id) values ($1, 'debito', 10, $2)", [est.id, pdz]);
  const dz = (await q1("insert into disputas (pedido_id, papel, tipo, descricao) values ($1, 'cliente_final', 'avaria', 'teste') returning id", [pdz])).id;
  r = await como(op, "select resolver_disputa($1, 'x', 5) r", [dz]);
  ok("ATAQUE: operador resolve disputa devolvendo R$5 à loja", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await como(adm, "select resolver_disputa($1, 'x', 5) r", [dz]);
  ok("admin pleno resolve com reembolso", r.v === "ok", r.v ?? curto(r.erro));
  ok("reembolso fica no audit_log", temPleno && await auditou("disputa_resolvida", dz));

  // forçar conclusão (paga o entregador)
  await c.query(`update pedidos set status = 'entregue', entregue_at = now() where entregador_id = $1 and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ent.id]);
  const pfc = (await q1(`insert into pedidos (estabelecimento_id, entregador_id, status, aceito_at, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km) values ($1,$2,'aceito',now(),'a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2) returning id`, [est.id, ent.id])).id;
  r = await como(op, "select admin_forcar_conclusao($1) r", [pfc]);
  ok("ATAQUE: operador força conclusão (dispara o pagamento ao entregador)", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await como(adm, "select admin_forcar_conclusao($1) r", [pfc]);
  ok("admin pleno força conclusão", r.v === "ok", r.v ?? curto(r.erro));
  ok("conclusão forçada fica no audit_log", temPleno && await auditou("conclusao_forcada", pfc));

  // escrita direta em dinheiro
  const s0 = Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s ?? 0);
  await como(op, "update estabelecimentos set saldo_carteira = coalesce(saldo_carteira,0) + 1000 where id = $1 returning id", [est.id]);
  const s1 = Number((await q1("select saldo_carteira s from estabelecimentos where id = $1", [est.id])).s ?? 0);
  ok("ATAQUE: operador credita R$1000 no saldo da loja com UPDATE", s1 === s0, `${s0} → ${s1}`);
  const e0 = Number((await q1("select saldo s from entregadores where id = $1", [ent.id])).s ?? 0);
  await como(op, "update entregadores set saldo = coalesce(saldo,0) + 1000 where id = $1 returning id", [ent.id]);
  const e1 = Number((await q1("select saldo s from entregadores where id = $1", [ent.id])).s ?? 0);
  ok("ATAQUE: operador credita R$1000 no saldo do entregador com UPDATE", e1 === e0, `${e0} → ${e1}`);
  const pp0 = Number((await q1("select preco_entregador v from pedidos where id = $1", [pdz])).v);
  await como(op, "update pedidos set preco_entregador = 999 where id = $1 returning id", [pdz]);
  const pp1 = Number((await q1("select preco_entregador v from pedidos where id = $1", [pdz])).v);
  ok("ATAQUE: operador reescreve o preço do entregador num pedido", pp1 === pp0, `${pp0} → ${pp1}`);
  r = await como(op, "insert into carteira_transacoes (estabelecimento_id, tipo, valor) values ($1, 'credito', 500) returning id", [est.id]);
  ok("ATAQUE: operador lança crédito de R$500 no razão da carteira", !!r.erro || !r.v, r.erro ? curto(r.erro) : "inseriu " + r.v);
  r = await como(op, "insert into pagamentos (pedido_id, valor, metodo) values ($1, 500, 'carteira') returning id", [pdz]);
  ok("ATAQUE: operador lança pagamento de R$500", !!r.erro || !r.v, r.erro ? curto(r.erro) : "inseriu " + r.v);
  await c.query("update entregadores set asaas_subconta_id = null where id = $1", [ent.id]);
  r = await como(op, "select definir_subconta_entregador($1, 'wallet-do-operador') r", [ent.id]);
  ok("ATAQUE: operador aponta o saque do entregador para outra subconta Asaas", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await como(op, "update pedidos set risco_motivo = 'conferido pelo operador' where id = $1 returning risco_motivo", [pfc]);
  ok("operador segue editando o que não é dinheiro (motivo de risco)", r.v === "conferido pelo operador", curto(r.erro));
  r = await como(op, "select count(*)::int r from carteira_transacoes where pedido_id = $1", [pdz]);
  ok("operador segue LENDO o razão da carteira", Number(r.v) >= 1, curto(r.erro) + " · " + r.v);

  // audit_log append-only
  r = await como(op, "select count(*)::int r from audit_log");
  ok("operador não lê o audit_log", temPleno && (!!r.erro || Number(r.v) === 0), r.erro ? curto(r.erro) : String(r.v));
  r = await como(adm, "insert into audit_log (acao) values ('forjado') returning id");
  ok("ATAQUE: admin forja linha no audit_log", temPleno && !!r.erro, curto(r.erro));
  r = await pg_("delete from audit_log where acao = 'conclusao_forcada' returning id");
  ok("ATAQUE: apagar linha do audit_log (nem o dono do banco)", temPleno && !!r.erro, curto(r.erro));
  });

  await secao(async () => {
  let r;
  // ───────────────────────── item 4 · raio no aceite ─────────────────────────
  console.log("\n## Item 4 · raio no aceite (lista e oferta)");
  const temRaio = !!(await q1("select 1 x from information_schema.columns where table_name = 'config' and column_name = 'raio_aceite_max_m'")).x;
  await c.query(`update pedidos set status = 'entregue', entregue_at = now() where entregador_id = $1 and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ent.id]);
  await c.query("update config set raio_m = 5000 where id = 1");
  const posiciona = (lng, min = 0) => c.query(`update entregadores set status = 'aprovado', vehicle_type = 'moto', is_online = true,
      posicao = st_setsrid(st_makepoint($2, -10.18), 4326)::geography, ultima_posicao_at = now() - make_interval(mins => $3) where id = $1`, [ent.id, lng, min]);
  const buscando = async () => {
    const id = (await q1(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng,
        vehicle_type, distancia_km) values ($1,'buscando','a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2) returning id`, [est.id])).id;
    await c.query("delete from ofertas where pedido_id = $1", [id]);
    return id;
  };
  const oferta = async (pid) => (await q1("insert into ofertas (pedido_id, entregador_id, expira_at) values ($1, $2, now() + interval '30 seconds') returning id", [pid, ent.id])).id;
  // 1° de longitude em -10° ≈ 109,5 km
  await posiciona(-48.33 - 0.165);  // ~18 km
  let pb = await buscando();
  r = await tenta(ent.profile_id, "select aceitar_corrida($1) r", [pb]);
  ok("ATAQUE: entregador a ~18 km pega corrida da lista", r.v === "longe-da-coleta", r.v ?? curto(r.erro));
  await posiciona(-48.33 - 0.073);  // ~8 km: fora do raio do despacho (5 km)
  r = await tenta(ent.profile_id, "select aceitar_corrida($1) r", [pb]);
  ok("ATAQUE: entregador a ~8 km (fora do raio de 5 km) pega corrida da lista", r.v === "longe-da-coleta", r.v ?? curto(r.erro));
  await posiciona(-48.33 - 0.018);  // ~2 km
  r = await tenta(ent.profile_id, "select aceitar_corrida($1) r", [pb]);
  ok("entregador a ~2 km pega corrida da lista", r.v === "ok", r.v ?? curto(r.erro));
  await posiciona(-48.33 - 0.165);
  let of = await oferta(pb);
  r = await tenta(ent.profile_id, "select aceitar_oferta($1) r", [of]);
  ok("ATAQUE: oferta aceita a ~18 km (acima do teto de 15 km)", r.v === "longe-da-coleta", r.v ?? curto(r.erro));
  await posiciona(-48.33 - 0.018, 10);
  r = await tenta(ent.profile_id, "select aceitar_oferta($1) r", [of]);
  ok("ATAQUE: oferta aceita com GPS parado há 10 min", r.v === "sem-gps", r.v ?? curto(r.erro));
  await posiciona(-48.33 - 0.073);
  r = await tenta(ent.profile_id, "select aceitar_oferta($1) r", [of]);
  ok("oferta do fallback a ~8 km (fora do raio, dentro do teto) é aceita", r.v === "ok", r.v ?? curto(r.erro));
  ok("config.raio_aceite_max_m existe (15 km)", temRaio);
  });

  await secao(async () => {
  // ───────────────────────── item 5 · cron versionado ─────────────────────────
  // Todo job do pg_cron que roda no banco tem que estar num cron.schedule de migration, com o mesmo
  // horário e comando. Pega job criado na mão pelo painel (como o processar-ofertas era até a 0078).
  console.log("\n## Item 5 · todo job do pg_cron está versionado em migration");
  const dir = new URL("../../../supabase/migrations/", import.meta.url);
  const norm = (s) => String(s).replace(/\s+/g, " ").trim();
  const declarados = new Map(); // nome → {schedule, command} da ÚLTIMA migration que agenda
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    const s = readFileSync(new URL(f, dir), "utf8").split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
    const re = /cron\.schedule\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*(?:\$\$([\s\S]*?)\$\$|'((?:[^']|'')*)')\s*\)/g;
    let x; while ((x = re.exec(s))) declarados.set(x[1], { schedule: x[2], command: norm(x[3] ?? x[4].replace(/''/g, "'")), f });
  }
  const jobs = (await c.query("select jobname, schedule, command, active from cron.job order by jobid")).rows;
  for (const j of jobs) {
    const d = declarados.get(j.jobname);
    ok(`cron '${j.jobname}' (${j.schedule}) está numa migration igual ao banco`,
      !!d && d.schedule === j.schedule && d.command === norm(j.command), d ? `${d.f} · ${d.schedule} · ${d.command.slice(0, 60)}` : "não versionado");
  }
  // prova de que a checagem pega drift: job criado "na mão" dentro da transação (some no ROLLBACK)
  await c.query("select cron.schedule('job-na-mao-teste', '0 4 * * *', 'select 1')");
  const naMao = (await c.query("select jobname from cron.job where jobname = 'job-na-mao-teste'")).rows.length === 1;
  ok("checagem detecta job criado fora de migration (job-na-mao-teste)", naMao && !declarados.has("job-na-mao-teste"));
  await c.query("select cron.unschedule('job-na-mao-teste')");
  ok("processar-ofertas roda a cada 15 s e está ativo", jobs.some((j) => j.jobname === "processar-ofertas" && j.schedule === "15 seconds" && j.active));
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
