// Suíte de ataque da Onda 1 (auditoria 28/11/2026 · R1, R2, R5). Roda no banco REAL e SEMPRE termina em ROLLBACK.
//   node scripts/audit/ataques/onda1.mjs --com-migration   → aplica a 0072 dentro da transação e ataca (pré-voo)
//   node scripts/audit/ataques/onda1.mjs                   → ataca o banco como está (prova pós-aplicação)
// Esperas: "bloqueia" (erro) · "vazio" (0 linhas, sem erro) · "nada" (erro OU 0 linhas: o ataque não teve efeito)
//          · "ok" (precisa funcionar: fluxo legítimo).
// Para provar que um campo NÃO mudou, o SQL devolve linha só se o ataque deu certo → espera "vazio"/"nada".
import { readFileSync } from "node:fs";
import pg from "pg";
import { cpfFalso } from "../../doc-falso.mjs";

const comMigration = process.argv.includes("--com-migration");
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const url = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim();
const m = url?.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
if (!m) { console.error("DATABASE_URL ausente/inválida"); process.exit(1); }
const [, user, password, host, port, database] = m;
const c = new pg.Client({ user, password, host, port: +port, database, ssl: { rejectUnauthorized: false } });
await c.connect();
const one = async (q, p) => (await c.query(q, p)).rows[0] ?? {};

let falhas = 0;
const ids = {};
async function caso(nome, como, sql, espera) {
  await c.query("savepoint t");
  let res, erro;
  try {
    if (como !== "postgres") {
      const claims = como === "anon" ? { role: "anon" } : { sub: ids[como], role: "authenticated" };
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [claims.sub ?? ""]);
      await c.query(`set local role ${como === "anon" ? "anon" : "authenticated"}`);
    }
    res = await c.query(sql);
    if (Array.isArray(res)) res = res[res.length - 1];
  } catch (e) { erro = e; }
  await c.query("rollback to savepoint t");
  const n = res?.rowCount ?? 0;
  const passou = espera === "bloqueia" ? !!erro
    : espera === "vazio" ? !erro && n === 0
    : espera === "nada" ? !!erro || n === 0
    : !erro && n >= 1;
  if (!passou) falhas++;
  const det = erro ? `erro ${erro.code}: ${erro.message.slice(0, 80)}` : `${n} linha(s)`;
  console.log(`${passou ? "PASSA" : "FALHA"} · ${nome} [${como}] → esperado ${espera}, veio ${det}`);
}

try {
  await c.query("begin");
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  if (comMigration) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0072_onda1_blindagem.sql", import.meta.url), "utf8"));
    console.log("# 0072 aplicada DENTRO da transação (vai ser desfeita)\n");
  }
  // 0080 (código de entrega pra loja): enquanto não estiver no banco, entra só nesta transação (pré-voo, ROLLBACK)
  if (!(await one("select to_regprocedure('public.codigo_entrega_loja(uuid)') r")).r) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0080_codigo_entrega_loja.sql", import.meta.url), "utf8"));
    console.log("# 0080 ainda não está no banco: aplicada DENTRO da transação (vai ser desfeita)\n");
  }

  // ── fixture (como postgres, dentro da transação) ──
  const est = await one(`select e.id, e.profile_id from estabelecimentos e
    where e.profile_id is not null and e.ativo and not exists (select 1 from entregadores x where x.profile_id = e.profile_id)
    order by e.created_at limit 1`);
  const ent = await one(`select en.id, en.profile_id from entregadores en
    where en.profile_id is not null and not exists (select 1 from estabelecimentos x where x.profile_id = en.profile_id)
    order by en.created_at limit 1`);
  ids.lojista = est.profile_id; ids.entregador = ent.profile_id;
  ids.admin = (await one("select id from profiles where role = 'admin' limit 1")).id;
  const estB = await one(`select e.id, e.profile_id from estabelecimentos e where e.profile_id is not null and e.id <> $1
    and e.profile_id <> $2 and not exists (select 1 from entregadores x where x.profile_id = e.profile_id)
    and not exists (select 1 from estabelecimento_membros mb where mb.profile_id = e.profile_id and mb.estabelecimento_id = $1)
    order by e.created_at limit 1`, [est.id, est.profile_id]);
  ids.lojaB = estB.profile_id;
  // membro (operador) da loja A: um perfil que não é dono de loja nem entregador
  ids.membro = (await one(`select p.id from profiles p where p.id not in ($1, $2, $3, $4)
    and not exists (select 1 from estabelecimentos x where x.profile_id = p.id)
    and not exists (select 1 from entregadores x where x.profile_id = p.id) order by p.id limit 1`,
    [est.profile_id, ent.profile_id, ids.admin, estB.profile_id])).id;
  await c.query(`insert into estabelecimento_membros (estabelecimento_id, profile_id, papel, ativo) values ($1, $2, 'operador', true)
    on conflict (estabelecimento_id, profile_id) do update set ativo = true`, [est.id, ids.membro]);
  await c.query("update estabelecimentos set saldo_carteira = 1000 where id = $1", [est.id]);
  await c.query("update entregadores set status = 'aprovado', asaas_subconta_id = null where id = $1", [ent.id]);
  // a montagem põe 3 pedidos ativos no mesmo entregador (testa permissão, não concorrência): o índice
  // 1-ativo-por-entregador da 0078 sai só nesta transação (ROLLBACK); a onda3 prova o índice.
  await c.query("drop index if exists pedidos_um_ativo_por_entregador");
  const novoPedido = (status) => one(`insert into pedidos (estabelecimento_id, entregador_id, coleta_endereco,
      coleta_lat, coleta_lng, entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, status, codigo_entrega)
    values ($1, $2, 'A', -10.18, -48.33, 'B', -10.20, -48.35, 'moto', 3, $3, '4321')
    returning id, tracking_token tok`, [est.id, ent.id, status]);
  const pCol = await novoPedido("coletado");
  const alheio = await one(`select id from pedidos where estabelecimento_id <> $1 and entregador_id is distinct from $2 limit 1`, [est.id, ent.id]);
  const pAce = await novoPedido("aceito");
  const pEnt = await novoPedido("coletado");
  await c.query("update pedidos set status = 'entregue', entregue_at = now() where id = $1", [pEnt.id]);
  const P = (o) => `'${o.id}'`;
  const insPedido = (extra) => `insert into pedidos (estabelecimento_id, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km ${extra.cols})
    values ('${est.id}', 'A', -10.18, -48.33, 'B', -10.20, -48.35, 'moto', ${extra.dist ?? 3} ${extra.vals})`;

  console.log("## R1 · pedido: dinheiro e estado pelo client");
  await caso("lojista cria pedido já 'entregue', com entregador e preço R$0,01", "lojista",
    `with i as (${insPedido({ cols: ", status, entregador_id, preco_total, preco_entregador", vals: `, 'entregue', '${ent.id}', 0.01, 0.01` })}
      returning status, entregador_id, preco_total) select 1 from i where status <> 'buscando' or entregador_id is not null or preco_total < 5`, "vazio");
  await caso("lojista cria pedido com paradas −1000 (DIN-04: preço negativo)", "lojista",
    `with i as (${insPedido({ cols: ", paradas_extras, minutos_espera", vals: ", -1000, -999" })}
      returning preco_total) select 1 from i where preco_total <= 0`, "vazio");
  await caso("lojista cria pedido com distância 0 km p/ trajeto de ~3 km", "lojista",
    `with i as (${insPedido({ cols: "", vals: "", dist: 0 })}
      returning distancia_km) select 1 from i where distancia_km < 2`, "vazio");
  await caso("lojista cria pedido em rascunho p/ fugir da cobrança (DIN-05)", "lojista",
    `with i as (${insPedido({ cols: ", status", vals: ", 'rascunho'" })} returning status) select 1 from i where status = 'rascunho'`, "vazio");
  await caso("lojista muda o preço de pedido existente", "lojista",
    `update pedidos set preco_total = 0.01 where id = ${P(pAce)} returning id`, "nada");
  await caso("lojista reabre pedido / tira o entregador", "lojista",
    `update pedidos set status = 'buscando', entregador_id = null where id = ${P(pAce)} returning id`, "nada");
  await caso("entregador marca 'entregue' direto", "entregador",
    `update pedidos set status = 'entregue' where id = ${P(pCol)} returning id`, "nada");
  await caso("entregador zera as tentativas de código", "entregador",
    `update pedidos set codigo_tentativas = 0 where id = ${P(pCol)} returning id`, "nada");
  await caso("entregador lê o código de entrega", "entregador",
    `select codigo_entrega from pedidos where id = ${P(pCol)}`, "bloqueia");
  await caso("lojista lê o código de entrega", "lojista",
    `select codigo_entrega from pedidos where id = ${P(pCol)}`, "bloqueia");

  console.log("\n## R1b · código de entrega pra loja (0080: codigo_entrega_loja)");
  const pBus = await novoPedido("buscando");
  const cod = (o) => `select 1 where codigo_entrega_loja(${P(o)}) = '4321'`; // linha só se o código vazou
  await caso("loja A lê o código do próprio pedido aceito", "lojista", cod(pAce), "ok");
  await caso("loja A lê o código do próprio pedido coletado", "lojista", cod(pCol), "ok");
  await caso("membro ativo da loja A lê o código", "membro", cod(pCol), "ok");
  await caso("loja B lê o código do pedido coletado da loja A", "lojaB", cod(pCol), "nada");
  await caso("loja B lê o código do pedido aceito da loja A", "lojaB", cod(pAce), "nada");
  await caso("entregador da corrida lê o código pela RPC da loja", "entregador", cod(pCol), "nada");
  await caso("anon executa a RPC do código", "anon", `select codigo_entrega_loja(${P(pCol)})`, "bloqueia");
  await caso("loja A lê o código antes do aceite (buscando)", "lojista", cod(pBus), "nada");
  await caso("loja A lê o código depois de entregue", "lojista", cod(pEnt), "nada");
  if (alheio.id) await caso("loja A lê o código de pedido de outra loja", "lojista",
    `select 1 where codigo_entrega_loja(${P(alheio)}) is not null`, "nada");
  await caso("membro DESATIVADO da loja A lê o código", "postgres",
    `update estabelecimento_membros set ativo = false where profile_id = '${ids.membro}' and estabelecimento_id = '${est.id}';
     select set_config('request.jwt.claims', '{"sub":"${ids.membro}","role":"authenticated"}', true);
     set local role authenticated; ${cod(pCol)}`, "nada");

  console.log("\n## R1c · entregador cancela só antes da coleta (0080: cancelar_corrida_entregador)");
  const pCam = await novoPedido("a_caminho_coleta");
  const pRot = await novoPedido("a_caminho_entrega");
  const cancEnt = (o) => `select cancelar_corrida_entregador(${P(o)}, 'teste') r`;
  await caso("entregador cancela corrida COLETADA (encomenda na mão)", "entregador", cancEnt(pCol), "bloqueia");
  await caso("entregador cancela corrida A CAMINHO DA ENTREGA", "entregador", cancEnt(pRot), "bloqueia");
  await caso("entregador cancela corrida aceita → volta pro pool", "entregador",
    `with r as (${cancEnt(pAce)}) select 1 from r where r.r = 'pool'`, "ok");
  await caso("entregador cancela a caminho da coleta → volta pro pool", "entregador",
    `with r as (${cancEnt(pCam)}) select 1 from r where r.r = 'pool'`, "ok");
  await caso("cancelar antes da coleta conta na confiabilidade", "postgres",
    `select set_config('request.jwt.claims', '{"sub":"${ids.entregador}","role":"authenticated"}', true);
     select set_config('request.jwt.claim.sub', '${ids.entregador}', true);
     create temp table _c0 on commit drop as select cancel_pos_aceite v from entregadores where id = '${ent.id}';
     set local role authenticated; ${cancEnt(pAce)}; reset role;
     select 1 from entregadores e, _c0 where e.id = '${ent.id}' and e.cancel_pos_aceite = _c0.v + 1`, "ok");
  await caso("admin cancela corrida coletada (admin_cancelar_pedido segue)", "admin",
    `select 1 where admin_cancelar_pedido(${P(pCol)}, 'devolver ao remetente') = 'ok'`, "ok");

  console.log("\n## R2 · flag de sistema forjada (set_config)");
  await caso("entregador liga app.via_registrar e marca 'entregue'", "entregador",
    `select set_config('app.via_registrar','on',true); update pedidos set status = 'entregue' where id = ${P(pCol)} returning id`, "nada");
  await caso("entregador liga app.sys_entregador e forja saldo R$99.999", "entregador",
    `select set_config('app.sys_entregador','on',true);
     with u as (update entregadores set saldo = 99999 where profile_id = auth.uid() returning saldo) select 1 from u where saldo = 99999`, "vazio");
  await caso("entregador liga app.set_subconta e troca a subconta", "entregador",
    `select set_config('app.set_subconta','on',true);
     with u as (update entregadores set asaas_subconta_id = 'roubada' where profile_id = auth.uid() returning asaas_subconta_id)
     select 1 from u where asaas_subconta_id = 'roubada'`, "vazio");

  console.log("\n## R1 · entregador e loja editando o próprio cadastro");
  await caso("entregador se dá nota 5, 999 entregas, zera abandonos e troca veículo", "entregador",
    `with u as (update entregadores set rating = 5, total_entregas = 999, abandonos = 0, cancel_pos_aceite = 0, vehicle_type = 'van'
      where profile_id = auth.uid() returning total_entregas) select 1 from u where total_entregas = 999`, "vazio");
  await caso("entregador mexe no próprio status (aprovado → outro)", "entregador",
    `with u as (update entregadores set status = 'em_verificacao' where profile_id = auth.uid() returning status)
     select 1 from u where status <> 'aprovado'`, "vazio");
  await caso("usuário se cadastra entregador já 'aprovado' com saldo", "lojista",
    `with i as (insert into entregadores (profile_id, nome, cpf, vehicle_type, status, saldo, rating)
      values (auth.uid(), 'X', '${cpfFalso()}', 'moto', 'aprovado', 5000, 5) returning status, saldo)
     select 1 from i where status <> 'cadastro' or saldo <> 0`, "vazio");
  await caso("lojista forja saldo da carteira", "lojista",
    `with u as (update estabelecimentos set saldo_carteira = 99999 where id = '${est.id}' returning saldo_carteira)
     select 1 from u where saldo_carteira = 99999`, "vazio");
  await caso("lojista se reativa / troca webhook direto", "lojista",
    `update estabelecimentos set ativo = true, webhook_url = 'https://x.com' where id = '${est.id}' returning id`, "nada");
  await caso("usuário cria loja com saldo R$99.999 e webhook", "entregador",
    `insert into estabelecimentos (profile_id, razao_social, saldo_carteira, webhook_url)
      values (auth.uid(), 'X', 99999, 'http://169.254.169.254');
     select 1 from estabelecimentos where profile_id = auth.uid() and (saldo_carteira <> 0 or webhook_url is not null)`, "vazio");

  console.log("\n## R5 · disputa, avaliação e webhook");
  await caso("entregador abre disputa já 'resolvida' em pedido de outro (ACE-08)", "entregador",
    `insert into disputas (pedido_id, aberta_por, papel, tipo, descricao, status)
     values ('${alheio.id}', auth.uid(), 'entregador', 'outro', 'x', 'resolvida')`, "bloqueia");
  await caso("lojista abre disputa com reembolso já preenchido", "lojista",
    `insert into disputas (pedido_id, aberta_por, papel, tipo, descricao, valor_reembolso)
     values (${P(pEnt)}, auth.uid(), 'estabelecimento', 'outro', 'x', 500)`, "bloqueia");
  await caso("admin reembolsa acima do que a loja pagou (DIN-11)", "admin",
    `insert into disputas (pedido_id, papel, tipo, descricao) values (${P(pEnt)}, 'cliente_final', 'outro', 'x');
     select 1 where resolver_disputa((select id from disputas where pedido_id = ${P(pEnt)} and status = 'aberta'), 'x', 50) = 'ok'`, "vazio");
  await caso("cliente avalia pedido que nem foi entregue (ACE-11)", "anon",
    `select 1 where avaliar_por_token('${pCol.tok}', 1, 'x') = 'ok'`, "vazio");
  await caso("cliente reescreve avaliação já feita", "anon",
    `select avaliar_por_token('${pEnt.tok}', 5, 'a'); select 1 where avaliar_por_token('${pEnt.tok}', 1, 'b') = 'ok'`, "vazio");
  await caso("cliente abre disputa com 50 mil caracteres", "anon",
    `select 1 where abrir_disputa_rastreio('${pEnt.tok}', 'outro', repeat('x', 50000)) = 'ok'`, "vazio");
  await caso("cliente abre 2 disputas no mesmo pedido", "anon",
    `select abrir_disputa_rastreio('${pEnt.tok}', 'outro', 'a'); select 1 where abrir_disputa_rastreio('${pEnt.tok}', 'outro', 'b') = 'ok'`, "vazio");
  for (const u of ["http://169.254.169.254/latest", "https://169.254.169.254/x", "https://localhost/x",
    "https://10.0.0.1/x", "https://cqmxjzrukbagvkznrunt.supabase.co/rest/v1/", "https://a@evil.com/x"])
    await caso(`lojista salva webhook ${u} (SSRF)`, "lojista", `select salvar_webhook('${u}')`, "bloqueia");
  await caso("entregador vê o saldo de OUTRO entregador", "entregador",
    `select saldo from entregadores where profile_id <> auth.uid()`, "vazio");

  console.log("\n## fluxo legítimo (não pode quebrar)");
  await caso("lojista cria pedido (criarPedido) e é cobrado no preço do banco", "lojista",
    `${insPedido({ cols: ", paradas_extras, minutos_espera", vals: ", 1, 15" })}
     returning id, status, preco_total, preco_entregador, preco_plataforma`, "ok");
  await caso("preço do banco = priceCalc do app (3 km moto, 1 parada, 15 min)", "lojista",
    `with i as (${insPedido({ cols: ", paradas_extras, minutos_espera", vals: ", 1, 15" })} returning preco_total, distancia_km, vehicle_type)
     select 1 from i, config c where c.id = 1 and i.preco_total = round(greatest(c.base_moto + round(i.distancia_km * c.per_km_moto, 2), c.min_moto)
       + c.valor_parada_extra + ceil(15::numeric / c.espera_bloco_min) * c.valor_espera_bloco, 2)`, "ok");
  await caso("lojista lê o próprio pedido (colunas da tela)", "lojista",
    `select id, status, preco_total, tracking_token, entregador_id from pedidos where id = ${P(pAce)}`, "ok");
  await caso("entregador lê a corrida (sem o código)", "entregador",
    `select id, status, coleta_endereco, preco_entregador from pedidos where id = ${P(pCol)}`, "ok");
  await caso("entregador registra coleta", "entregador", `select 1 where registrar_coleta(${P(pAce)}, null) = 'ok'`, "ok");
  await caso("entregador erra o código e conta tentativa", "entregador",
    `select registrar_entrega(${P(pCol)}, null, null, '0000') r`, "ok");
  await caso("entregador entrega com código certo e recebe UMA vez", "entregador",
    `select registrar_entrega(${P(pCol)}, null, null, '4321');
     select 1 from pedidos p where p.id = ${P(pCol)} and p.status = 'entregue'
       and (select count(*) from pagamentos where pedido_id = p.id and metodo = 'carteira') <= 1`, "ok");
  await caso("entrega repetida (replay) é recusada", "entregador",
    `select registrar_entrega(${P(pCol)}, null, null, '4321');
     select 1 where registrar_entrega(${P(pCol)}, null, null, '4321') = 'ok'`, "vazio");
  await caso("sistema não reabre pedido entregue (DIN-03)", "postgres",
    `update pedidos set status = 'coletado' where id = ${P(pEnt)}`, "bloqueia");
  await caso("sistema não cancela pedido entregue (DIN-06)", "postgres",
    `update pedidos set status = 'cancelado' where id = ${P(pEnt)}`, "bloqueia");
  await caso("lojista cancela pedido aceito", "lojista",
    `select cancelar_pedido_estabelecimento(${P(pAce)}, 'teste') r`, "ok");
  await caso("entregador cancela corrida aceita (volta ao pool)", "entregador",
    `select cancelar_corrida_entregador(${P(pAce)}, 'teste') r`, "ok");
  await caso("entregador atualiza posição e disponibilidade", "entregador",
    `select definir_disponibilidade(true, -48.33, -10.18); select atualizar_minha_posicao(-48.33, -10.18) r`, "ok");
  await caso("entregador edita perfil (RPC)", "entregador",
    `select atualizar_meu_perfil_entregador('63999990000', 'pix@x.com', 'ABC1D23') r`, "ok");
  await caso("entregador grava a própria subconta (RPC)", "entregador",
    `select definir_subconta_entregador('${ent.id}', 'wallet-teste') r`, "ok");
  await caso("cadastro de entregador + pedir verificação (iniciarVerificacao)", "lojista",
    `insert into entregadores (profile_id, nome, cpf, vehicle_type) values (auth.uid(), 'X', '${cpfFalso()}', 'moto');
     update entregadores set status = 'em_verificacao' where profile_id = auth.uid() returning status`, "ok");
  await caso("cadastro de loja (CadastroNegocio) e leitura de volta", "entregador",
    `insert into estabelecimentos (profile_id, razao_social) values (auth.uid(), 'Loja X');
     select id, saldo_carteira from estabelecimentos where profile_id = auth.uid()`, "ok");
  await caso("lojista edita o negócio (RPC)", "lojista",
    `select atualizar_meu_negocio('Loja Teste', 'Rua A', '63999990000') r`, "ok");
  await caso("lojista lê o próprio saldo", "lojista", `select saldo_carteira from estabelecimentos where id = '${est.id}'`, "ok");
  await caso("lojista salva webhook https público", "lojista", `select salvar_webhook('https://exemplo.com.br/hook') r`, "ok");
  await caso("lojista abre disputa no próprio pedido", "lojista",
    `insert into disputas (pedido_id, aberta_por, papel, tipo, descricao) values (${P(pEnt)}, auth.uid(), 'estabelecimento', 'outro', 'x') returning id`, "ok");
  await caso("cliente avalia pedido entregue (1ª vez)", "anon", `select 1 where avaliar_por_token('${pEnt.tok}', 5, 'ótimo') = 'ok'`, "ok");
  await caso("cliente abre disputa pelo rastreio", "anon", `select 1 where abrir_disputa_rastreio('${pEnt.tok}', 'outro', 'atrasou') = 'ok'`, "ok");
  await caso("admin resolve disputa sem reembolso", "admin",
    `insert into disputas (pedido_id, papel, tipo, descricao) values (${P(pEnt)}, 'cliente_final', 'outro', 'x');
     select 1 where resolver_disputa((select id from disputas where pedido_id = ${P(pEnt)} and status = 'aberta'), 'ok', 0) = 'ok'`, "ok");
  await caso("admin aprova entregador (aprovarEntregador)", "admin",
    `update entregadores set status = 'aprovado' where id = '${ent.id}' returning id`, "ok");
  await caso("admin suspende negócio (moderarNegocio)", "admin",
    `update estabelecimentos set ativo = false where id = '${est.id}' returning id`, "ok");
  await caso("admin lê corrida (colunas da tela Corridas)", "admin",
    `select id, status, coleta_endereco, preco_total, preco_plataforma, entregue_at from pedidos where id = ${P(pCol)}`, "ok");
  await caso("cron roda processar_ofertas", "postgres", "select processar_ofertas()", "ok");
  await caso("rastreio público abre", "anon", `select * from get_rastreio_publico('${pCol.tok}')`, "ok");
} catch (e) {
  falhas++;
  console.log(`FALHA · a suíte não rodou: ${e.message}`);
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
  console.log(`\n# ROLLBACK feito — nada persistiu · ${falhas === 0 ? "TUDO PASSOU" : falhas + " FALHA(S)"}`);
  process.exitCode = falhas ? 1 : 0;
}
