// Suíte da Onda 6 (motor fase agora · item 4 · 0089) · config versionada, registro de ofertas, métricas e vigia.
// Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda6.mjs --com-migration → aplica 0086..0089 dentro da transação (pré-voo)
//   node scripts/audit/ataques/onda6.mjs                  → sem migration: tudo deve FALHAR (prova de que ainda não existe)
//   PRE_MIG=<arquivo>                                     → aplica mais uma migration futura por cima
// O histórico de pedidos que as métricas comparam é INSERIDO em datas de 2020 (janela onde produção não tem nada)
// e o relógio do vigia é passado como argumento (vigia_ciclo(p_agora)). Nunca espera o cron.
import { readFileSync, existsSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
const comMigration = process.argv.includes("--com-migration");
const MIGS = ["0086_cascata_oferta.sql", "0087_bonus_chuva.sql", "0088_piso_entregador.sql", "0089_vigia_config_versionada.sql"];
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

  const est = await q1(`select e.id, e.profile_id from estabelecimentos e where e.ativo and e.profile_id is not null
     and not exists (select 1 from entregadores x where x.profile_id = e.profile_id) order by e.created_at limit 1`);
  const E = (await c.query(`select id, profile_id from entregadores where profile_id is not null
     and not exists (select 1 from estabelecimentos x where x.profile_id = entregadores.profile_id) order by created_at limit 6`)).rows;
  if (E.length < 6) throw new Error("fixture: precisa de 6 entregadores com login");
  const ids = E.map((e) => e.id);
  const adm = (await q1("select id from profiles where role = 'admin' order by created_at limit 1")).id;
  const op = (await q1(`select p.id from profiles p where p.role = 'estabelecimento' and p.id <> $1 order by p.created_at desc limit 1`, [est.profile_id])).id;
  await c.query("update profiles set role = 'operador' where id = $1", [op]);

  // praça isolada (igual à onda5)
  await c.query("update entregadores set is_online = false where not (id = any($1))", [ids]);
  await c.query(`update pedidos set status = 'cancelado' where entregador_id = any($1) and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ids]);
  await c.query("update ofertas set status = 'expirada' where status = 'ofertada'");
  await pg_("update pedidos set buscando_desde = now() - interval '1 day' where status = 'buscando'");
  await c.query("update estabelecimentos set saldo_carteira = 1000 where id = $1", [est.id]);

  const posiciona = (i, km) =>
    c.query(`update entregadores set status = 'aprovado', vehicle_type = 'moto', is_online = true, rating = 4.5, abandonos = 0, cancel_pos_aceite = 0,
        ofertas_pausadas = false, posicao = st_setsrid(st_makepoint($2, $3), 4326)::geography, ultima_posicao_at = now() where id = $1`,
      [ids[i], COL.lng - km * KM, COL.lat]);
  const todosOffline = () => c.query("update entregadores set is_online = false, ofertas_pausadas = false where id = any($1)", [ids]);
  const pedidoSis = async () => (await q1(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1,'buscando','a',$2,$3,'b',-10.2,-48.34,'moto',2,10,8,2) returning id`, [est.id, COL.lat, COL.lng])).id;
  const ativas = async (pid) => (await c.query(`select o.id, o.entregador_id from ofertas o
      where o.pedido_id = $1 and o.status = 'ofertada' and o.expira_at > now() order by o.ofertada_at`, [pid])).rows;
  // histórico pra métrica: n pedidos a partir de `ini`, um a cada `passo` min, aceitos `seg` segundos depois de entrar em busca
  const lote = (ini, n, passo, seg) => c.query(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma,
      created_at, buscando_desde, aceito_at)
    select $1, 'cancelado', 'a', $2, $3, 'b', -10.2, -48.34, 'moto', 2, 10, 8, 2, t, t, t + make_interval(secs => $7::int)
      from (select $4::timestamptz + make_interval(mins => g * $6::int) t from generate_series(0, $5::int - 1) g) x`,
    [est.id, COL.lat, COL.lng, ini, n, passo, seg]);
  const cfgVal = async (k) => (await q1(`select to_jsonb(c) -> $1 v from config c where id = 1`, [k])).v;
  const maxVer = async () => Number((await q1("select coalesce(max(versao), 0) v from config_versoes")).v);
  const ver = (v) => q1("select * from config_versoes where versao = $1", [v]);
  const nAudit = async (acao, alvo) => Number((await q1(`select count(*) n from audit_log where acao = $1 and ($2::text is null or alvo = $2)`, [acao, alvo ?? null])).n);
  const nAlerta = async (chave) => Number((await q1("select count(*) n from vigia_alertas where chave = $1", [chave])).n);
  // muda a config como admin pleno e devolve a versão criada, com o "quando" empurrado pra data do cenário
  const mudaCfg = async (k, val, at) => {
    const antes = await maxVer();
    const r = await como(adm, `update config set ${k} = $1 where id = 1 returning id`, [val]);
    const v = await maxVer();
    if (at && v > antes) await c.query("update config_versoes set at = $2 where versao = $1", [v, at]);
    return { v: v > antes ? v : null, erro: r.erro };
  };
  // fixture: o que o setup da suíte mexeu na config não é cenário, nasce boa
  const limpaPendentes = () => pg_("update config_versoes set status = 'boa', avaliada_at = now() where status = 'pendente'");

  // ═════════════════════════ 1 · config versionada ═════════════════════════
  await secao(async () => {
  let r;
  console.log("## 1 · config versionada + restaurar");
  await limpaPendentes();
  const v0 = await maxVer();
  const x0 = Number(await cfgVal("cascata_exclusiva_s"));
  ok("fixture: existe versão inicial/boa da config", v0 > 0 && (await ver(v0)).status === "boa", `v${v0} ${(await ver(v0)).status}`);

  const m1 = await mudaCfg("cascata_exclusiva_s", x0 + 5);
  const v1 = m1.v ? await ver(m1.v) : {};
  ok("mudança na config grava uma versão nova", !!m1.v, m1.erro ? curto(m1.erro) : `v${m1.v}`);
  ok("versão guarda o json, quem e o que mudou", v1.dados?.cascata_exclusiva_s === x0 + 5 && v1.ator === adm && (v1.mudou ?? []).join() === "cascata_exclusiva_s",
    `${v1.dados?.cascata_exclusiva_s} · ator ${v1.ator === adm ? "admin" : v1.ator} · mudou ${v1.mudou}`);
  ok("versão nova nasce 'pendente' (o vigia ainda vai julgar)", v1.status === "pendente", v1.status);
  ok("o retrato não guarda o segredo do push", !("push_dispatch_secret" in (v1.dados ?? {})), "");
  r = await como(adm, "update config set updated_at = now() where id = 1 returning id");
  ok("salvar sem mudar nada não cria versão", (await maxVer()) === m1.v, `max v${await maxVer()}`);

  // operador / entregador / anon
  r = await tenta(op, "update config set cascata_exclusiva_s = 1 where id = 1 returning id");
  ok("ATAQUE: operador muda a config direto", Number(await cfgVal("cascata_exclusiva_s")) === x0 + 5 && (await maxVer()) === m1.v, r.erro ? curto(r.erro) : `rows ${r.v ?? 0}`);
  r = await tenta(op, "select config_restaurar($1) r", [v0]);
  ok("ATAQUE: operador restaura versão", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await tenta(E[0].profile_id, "select config_restaurar($1) r", [v0]);
  ok("ATAQUE: entregador restaura versão", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await tenta(null, "select config_restaurar($1) r", [v0]);
  ok("ATAQUE: anônimo restaura versão", r.v === undefined && !!r.erro, r.v ?? curto(r.erro));
  r = await tenta(op, "insert into config_versoes (dados) values ('{}') returning versao");
  ok("ATAQUE: operador forja versão", r.v === undefined, r.v ?? curto(r.erro));
  r = await tenta(op, "select count(*)::int r from config_versoes");
  ok("operador lê o histórico (só leitura)", Number(r.v) > 0, r.v ?? curto(r.erro));

  // restaurar como admin pleno
  r = await como(adm, "select config_restaurar($1) r", [v0]);
  const vR = await ver(await maxVer());
  ok("admin pleno restaura a versão boa", r.v === "ok" && Number(await cfgVal("cascata_exclusiva_s")) === x0, `${r.v ?? curto(r.erro)} · valor ${await cfgVal("cascata_exclusiva_s")}`);
  ok("a restauração vira versão 'boa' apontando de onde veio", vR.origem === "restauracao" && Number(vR.restaurada_de) === v0 && vR.status === "boa", `${vR.origem} de v${vR.restaurada_de} ${vR.status}`);
  const audR = (await q1("select ator, dados from audit_log where acao = 'config_restaurada' and alvo = $1 order by at desc limit 1", [String(v0)]));
  ok("restauração no audit_log com quem fez", audR.ator === adm && audR.dados?.por === "admin", curto(audR.ator ? "" : "sem linha"));
  r = await como(adm, "select config_restaurar($1) r", [v0]);
  ok("restaurar o que já está no ar = sem-mudanca", r.v === "sem-mudanca", r.v ?? curto(r.erro));
  r = await como(adm, "select config_restaurar(999999999) r");
  ok("versão que não existe = nao-encontrada", r.v === "nao-encontrada", r.v ?? curto(r.erro));

  // cobrança e infra nunca voltam por restauração
  const cob = await cfgVal("cobranca_ativa");
  await c.query("update config set cobranca_ativa = $1 where id = 1", [!cob]);
  const vCob = await ver(await maxVer());
  ok("mudar só a cobrança cria versão já 'boa' (vigia não julga)", vCob.status === "boa" && (vCob.mudou ?? []).join() === "cobranca_ativa", `${vCob.status} ${vCob.mudou}`);
  await c.query("update config set cascata_exclusiva_s = $1 where id = 1", [x0 + 9]);
  r = await pg_("select config_restaurar($1) r", [v0]);
  ok("o sistema (cron, sem JWT) pode restaurar", r.v === "ok" && Number(await cfgVal("cascata_exclusiva_s")) === x0, r.v ?? curto(r.erro));
  ok("restaurar NÃO mexe em cobranca_ativa", (await cfgVal("cobranca_ativa")) === !cob, `${await cfgVal("cobranca_ativa")}`);
  await c.query("update config set cobranca_ativa = $1 where id = 1", [cob]);

  // Crivo item 1 · cenário F: v7 pendente muda a cascata; v8 muda SÓ a cobrança mas carrega a v7 → pendente
  const f7 = await mudaCfg("cascata_exclusiva_s", x0 + 11);
  ok("F: mudança comum nasce pendente", (await ver(f7.v)).status === "pendente", (await ver(f7.v)).status);
  await c.query("update config set cobranca_ativa = $1 where id = 1", [!cob]);
  const f8 = await ver(await maxVer());
  ok("F: só cobrança, mas carregando config pendente, nasce 'pendente' (não 'boa')",
    Number(f8.versao) > f7.v && f8.status === "pendente" && (f8.mudou ?? []).join() === "cobranca_ativa" && f8.dados?.cascata_exclusiva_s === x0 + 11,
    `v${f8.versao} ${f8.status} · mudou ${f8.mudou} · cascata ${f8.dados?.cascata_exclusiva_s}`);
  await c.query("update config set cobranca_ativa = $1 where id = 1", [cob]);

  // Crivo item 2 · versão ruim não volta (nem quando é igual à config atual)
  await c.query("update config_versoes set status = 'ruim' where versao = any($1)", [[m1.v, f7.v]]);
  r = await como(adm, "select config_restaurar($1) r", [m1.v]);
  ok("restaurar versão ruim = versao-ruim (config não muda)", r.v === "versao-ruim" && Number(await cfgVal("cascata_exclusiva_s")) === x0 + 11, `${r.v ?? curto(r.erro)} · ${await cfgVal("cascata_exclusiva_s")}`);
  r = await como(adm, "select config_restaurar($1) r", [f7.v]);
  ok("versão ruim igual à config atual também = versao-ruim (não 'sem-mudanca')", r.v === "versao-ruim", r.v ?? curto(r.erro));
  // Crivo item 7 · portão antes do diff: operador não descobre se a versão existe
  r = await tenta(op, "select config_restaurar(999999999) r");
  ok("ATAQUE: operador sonda versão inexistente = nao-autorizado (portão antes)", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await tenta(op, "select config_restaurar($1) r", [m1.v]);
  ok("ATAQUE: operador em versão ruim = nao-autorizado (portão antes)", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await pg_("select config_restaurar($1) r", [v0]);
  ok("fixture: volta pra v0", r.v === "ok" && Number(await cfgVal("cascata_exclusiva_s")) === x0, r.v ?? curto(r.erro));
  });

  // ═════════════════════════ 2 · registro de ofertas na cascata ═════════════════════════
  await secao(async () => {
  let r;
  console.log("\n## 2 · registro de ofertas (cascata da 0086 sem mudar comportamento)");
  await todosOffline();
  await posiciona(0, 1); await posiciona(1, 2); await posiciona(2, 3); await posiciona(3, 4); await posiciona(4, 7);
  const p = await pedidoSis();
  const ev = async () => (await c.query(`select e.*, o.status::text ost from oferta_eventos e join ofertas o on o.id = e.oferta_id
      where e.pedido_id = $1 order by e.enviada_at, e.id`, [p])).rows;
  let a = await ativas(p);
  let L = await ev();
  ok("1ª oferta (criação) entra no registro", L.length === 1 && L[0].entregador_id === ids[0], `${L.length} linhas`);
  ok("registro guarda estágio 1 e raio 5 km", L[0]?.estagio === 1 && L[0]?.raio_m === 5000, `estágio ${L[0]?.estagio} raio ${L[0]?.raio_m}`);
  ok("registro guarda a versão da config em vigor", Number(L[0]?.config_versao) === (await maxVer()), `v${L[0]?.config_versao}`);
  r = await como(E[0].profile_id, "select recusar_oferta($1) r", [a[0]?.id]);
  L = await ev();
  ok("recusa registrada com tempo até responder", L[0]?.resposta === "recusada" && Number(L[0]?.tempo_resposta_s) >= 0, `${L[0]?.resposta} ${L[0]?.tempo_resposta_s}s`);
  a = await ativas(p);
  ok("cascata segue igual: exclusiva passa pro E1", a.length === 1 && a[0].entregador_id === ids[1], a.map((x) => "E" + ids.indexOf(x.entregador_id)).join());

  await pg_("update pedidos set buscando_desde = now() - interval '25 seconds' where id = $1", [p]);
  await c.query("update ofertas set expira_at = now() - interval '1 second' where pedido_id = $1 and status = 'ofertada'", [p]);
  await pg_("select processar_ofertas() r");
  L = await ev();
  const e1 = L.find((x) => x.entregador_id === ids[1]);
  ok("oferta vencida registrada como 'expirada'", e1?.resposta === "expirada", e1?.resposta ?? "sem linha");
  a = await ativas(p);
  const est2 = L.filter((x) => x.estagio === 2);
  ok("estágio 2: 3 ofertas registradas com raio 8 km", a.length === 3 && est2.length === 3 && est2.every((x) => x.raio_m === 8000), `${a.length} ativas · ${est2.length} no estágio 2 · raios ${est2.map((x) => x.raio_m)}`);

  const ofE2 = a.find((x) => x.entregador_id === ids[2])?.id;
  r = await como(E[2].profile_id, "select aceitar_oferta($1) r", [ofE2]);
  L = await ev();
  const g = L.find((x) => x.entregador_id === ids[2]);
  const perd = L.filter((x) => x.estagio === 2 && x.entregador_id !== ids[2]);
  ok("aceite registrado como 'aceita'", r.v === "ok" && g?.resposta === "aceita", `${r.v ?? curto(r.erro)} · ${g?.resposta}`);
  ok("as outras do estágio 2 viram 'ja-aceita' (outro pegou)", perd.length === 2 && perd.every((x) => x.resposta === "ja-aceita"), perd.map((x) => x.resposta).join());
  const nOf = Number((await q1("select count(*) n from ofertas where pedido_id = $1", [p])).n);
  ok("toda oferta da cascata tem 1 linha no registro", nOf === L.length, `${nOf} ofertas · ${L.length} registros`);
  ok("status das ofertas igual ao de sempre (o log só observa)", L.every((x) => x.ost === ({ aceita: "aceita", recusada: "recusada", expirada: "expirada", "ja-aceita": "expirada" })[x.resposta]), L.map((x) => x.ost).join());
  r = await tenta(op, "select count(*)::int r from oferta_eventos");
  ok("operador lê o registro", Number(r.v) >= L.length, r.v ?? curto(r.erro));
  r = await tenta(E[0].profile_id, "select count(*)::int r from oferta_eventos");
  ok("ATAQUE: entregador lê o registro de todos", Number(r.v ?? 0) === 0, r.v ?? curto(r.erro));
  r = await tenta(op, "update oferta_eventos set resposta = 'aceita' returning id");
  ok("ATAQUE: operador adultera o registro", r.v === undefined, r.v ?? curto(r.erro));

  // métricas em cima disso (janela de 10 min = agora)
  const mt = (await q1("select vigia_metricas(now() - interval '10 minutes', now() + interval '1 minute') v")).v;
  ok("métrica 10 min conta ofertas, recusa e expiração", mt.ofertas >= L.length && mt.recusadas >= 1 && mt.expiradas >= 1 && mt.aceitas >= 1 && mt.taxa_recusa_expira > 0,
    `ofertas ${mt.ofertas} rec ${mt.recusadas} exp ${mt.expiradas} ace ${mt.aceitas} ja ${mt.ja_aceita} taxa ${mt.taxa_recusa_expira}`);
  await c.query(`update pedidos set status = 'cancelado' where entregador_id = any($1) and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`, [ids]);
  await c.query("update ofertas set status = 'expirada' where entregador_id = any($1) and status = 'ofertada'", [ids]);
  await todosOffline();
  });

  // ═════════════════════════ 3 · métricas por janela ═════════════════════════
  await secao(async () => {
  console.log("\n## 3 · métricas (tempo até aceite, sem entregador, cancelamento)");
  const T = "2020-05-04T12:00:00Z";
  await lote(T, 9, 2, 60);          // 9 aceitos em 1 min
  await lote(T, 1, 2, 15 * 60);     // 1 aceito em 15 min (passou de X = 10)
  const pc = (await q1(`select id from pedidos where buscando_desde = $1 and aceito_at = $1::timestamptz + interval '1 minute' limit 1`, [T])).id;
  await c.query("update pedidos set aceito_at = null where id = $1", [pc]);
  await c.query(`insert into cancelamentos (pedido_id, por, motivo, status_antes, created_at) values ($1, 'estabelecimento', 'teste onda6', 'buscando', $2::timestamptz + interval '3 minutes')`, [pc, T]);
  const mt = (await q1("select vigia_metricas($1::timestamptz, $1::timestamptz + interval '1 hour') v", [T])).v;
  ok("conta os pedidos da janela", mt.pedidos === 10, String(mt.pedidos));
  ok("tempo até aceite: média e p90", Number(mt.aceite_medio_s) === 153.3 && Number(mt.aceite_p90_s) === 228, `média ${mt.aceite_medio_s}s · p90 ${mt.aceite_p90_s}s (8×60 + 1×900)`);
  ok("pedido sem entregador além de 10 min", mt.sem_entregador === 1 && Number(mt.taxa_sem_entregador) === 0.1, `${mt.sem_entregador} · taxa ${mt.taxa_sem_entregador}`);
  ok("cancelamentos e taxa de cancelamento", mt.cancelamentos === 1 && mt.pedidos_cancelados === 1 && Number(mt.taxa_cancel) === 0.1, `${mt.cancelamentos} · ${mt.pedidos_cancelados} · ${mt.taxa_cancel}`);
  const r = await tenta(op, "select vigia_metricas(now() - interval '1 hour', now()) r");
  ok("ATAQUE: operador chama a função de métrica crua", r.v === undefined && !!r.erro, curto(r.erro));
  const pn = await como(op, "select admin_vigia_painel() r");
  ok("painel traz métricas de 10 min e 1 h", !!pn.v?.m10 && !!pn.v?.m60 && "aceite_p90_s" in pn.v.m60, pn.erro ? curto(pn.erro) : Object.keys(pn.v ?? {}).join(","));
  });

  // ═════════════════════════ 4 · vigia ═════════════════════════
  await secao(async () => {
  let r;
  console.log("\n## 4 · vigia (piora depois de mudança de config)");
  await limpaPendentes();
  const cfg0 = await q1("select * from vigia_config where id = 1");
  ok("vigia nasce ligado e no modo SÓ ALERTAR", cfg0.ativo === true && cfg0.modo === "alertar", `${cfg0.ativo} ${cfg0.modo}`);
  const jobV = (await q1("select schedule s, command cmd from cron.job where jobname = 'vigia'"));
  ok("cron 'vigia' a cada 5 min", jobV.s === "*/5 * * * *" && /vigia_ciclo\(\)/.test(jobV.cmd ?? ""), `${jobV.s} ${jobV.cmd}`);

  // operador não mexe no vigia
  r = await tenta(op, `select admin_vigia_config('{"ativo": false}'::jsonb) r`);
  ok("ATAQUE: operador desliga o vigia pela RPC", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await tenta(op, "update vigia_config set ativo = false, modo = 'reverter' returning id");
  ok("ATAQUE: operador desliga o vigia por UPDATE direto", r.v === undefined && (await q1("select ativo from vigia_config")).ativo === true, r.v ?? curto(r.erro));
  r = await tenta(op, `select admin_vigia_config('{"modo": "reverter"}'::jsonb) r`);
  ok("ATAQUE: operador troca o modo pra reverter", r.v === "nao-autorizado", r.v ?? curto(r.erro));
  r = await tenta(op, "select vigia_ciclo() r");
  ok("ATAQUE: operador dispara o ciclo do vigia", r.v === undefined && !!r.erro, curto(r.erro));
  r = await como(op, "select admin_vigia_painel()->>'pode_mudar' r");
  ok("operador vê o painel do vigia, sem poder mudar", r.v === "false", r.v ?? curto(r.erro));

  const x = Number(await cfgVal("cascata_exclusiva_s"));

  // A · amostra pequena: piora, mas não mexe (mesmo no modo reverter)
  r = await como(adm, `select admin_vigia_config('{"modo": "reverter"}'::jsonb) r`);
  ok("admin pleno troca o modo (read-after-write)", r.v === "ok" && (await q1("select modo from vigia_config")).modo === "reverter", r.v ?? curto(r.erro));
  ok("troca do modo vai pro audit_log", (await nAudit("config_alterada", "vigia_config")) >= 1, "");
  const TA = "2020-02-03T12:00:00Z";
  const vA = (await mudaCfg("cascata_exclusiva_s", x + 3, TA)).v;
  await lote("2020-02-02T12:01:00Z", 5, 10, 30);   // base: mesmo horário, dia anterior
  await lote("2020-02-03T12:01:00Z", 5, 2, 400);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [TA]);
  ok("amostra pequena (5 × 5): vigia não faz nada", r.v?.acao === "amostra-pequena" && (await ver(vA)).status === "pendente" && Number(await cfgVal("cascata_exclusiva_s")) === x + 3,
    `${r.v?.acao ?? curto(r.erro)} · v${vA} ${(await ver(vA)).status} · valor ${await cfgVal("cascata_exclusiva_s")}`);
  ok("amostra pequena não alerta nem reverte", (await nAlerta("piora:" + vA)) === 0 && (await nAlerta("rollback:" + vA)) === 0 && (await nAudit("vigia_rollback", String(vA))) === 0, "");
  await c.query("update config_versoes set status = 'boa' where versao = $1", [vA]);  // fixture: vA vira a "última boa"

  // B · modo só alertar: piora com amostra → alerta, NÃO reverte
  r = await como(adm, `select admin_vigia_config('{"modo": "alertar"}'::jsonb) r`);
  const T0 = "2020-01-06T12:00:00Z";
  const vB = (await mudaCfg("cascata_exclusiva_s", x + 7, T0)).v;
  await lote("2020-01-05T12:01:00Z", 25, 2, 30);    // antes (mesmo horário, dia anterior): aceite em 30 s
  await lote("2020-01-06T12:01:00Z", 25, 2, 300);   // depois: aceite em 300 s
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '30 minutes') r", [T0]);
  ok("janela de 60 min ainda aberta: não julga", r.v?.acao === "nada" && (await ver(vB)).status === "pendente", r.v?.acao ?? curto(r.erro));
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [T0]);
  const b = await ver(vB);
  ok("modo alertar: piora detectada e alertada", r.v?.acao === "alertada" && (r.v?.motivos ?? []).some((s) => s.startsWith("tempo até aceite")), `${r.v?.acao ?? curto(r.erro)} · ${(r.v?.motivos ?? []).join("; ")}`);
  ok("modo alertar: config NÃO volta e a versão segue pendente", Number(await cfgVal("cascata_exclusiva_s")) === x + 7 && b.status === "pendente" && !!b.alertada_at, `valor ${await cfgVal("cascata_exclusiva_s")} · ${b.status}`);
  ok("modo alertar: alerta no painel + audit_log", (await nAlerta("piora:" + vB)) === 1 && (await nAudit("vigia_alerta_piora", String(vB))) === 1 && (await nAudit("vigia_rollback", String(vB))) === 0, "");
  const al = await q1("select id, canais from vigia_alertas where chave = $1", ["piora:" + vB]);
  const rs = await q1("select canais from vigia_resumos where $1 = any(alertas)", [al.id]);
  ok("alerta vai no resumo do ciclo, que passa pelo gancho de WhatsApp (sem provedor = não envia)",
    al.canais?.push === "resumo" && ["sem-destino", "sem-provedor"].includes(rs.canais?.whatsapp), `${JSON.stringify(al.canais)} · resumo ${JSON.stringify(rs.canais)}`);
  ok("cada alerta vai pro audit_log", (await nAudit("vigia_alerta", al.id)) === 1, "");
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '66 minutes') r", [T0]);
  ok("próximo ciclo não repete o alerta", (await nAlerta("piora:" + vB)) === 1 && (await nAudit("vigia_alerta_piora", String(vB))) === 1, r.v?.acao ?? curto(r.erro));

  // C · modo reverter: mesma piora → volta pra última boa (vA), marca ruim, alerta
  r = await como(adm, `select admin_vigia_config('{"modo": "reverter"}'::jsonb) r`);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '71 minutes') r", [T0]);
  const c2 = await ver(vB);
  const vNova = await ver(await maxVer());
  ok("modo reverter: desfaz a mudança (volta ao valor da versão anterior)", r.v?.acao === "revertida" && Number(await cfgVal("cascata_exclusiva_s")) === x + 3, `${r.v?.acao ?? curto(r.erro)} · valor ${await cfgVal("cascata_exclusiva_s")} (anterior = ${x + 3})`);
  ok("modo reverter: versão que piorou marcada 'ruim'", c2.status === "ruim" && (c2.avaliacao?.motivos ?? []).length > 0, `${c2.status}`);
  ok("modo reverter: nova versão = desfaz vB voltando a vA, boa (igual à última boa)", vNova.origem === "restauracao" && Number(vNova.restaurada_de) === vA && Number(vNova.desfez) === vB && vNova.status === "boa",
    `${vNova.origem} de v${vNova.restaurada_de} desfez v${vNova.desfez} ${vNova.status}`);
  ok("modo reverter: rollback no audit_log + alerta", (await nAudit("vigia_rollback", String(vB))) === 1 && (await nAlerta("rollback:" + vB)) === 1 && (await nAudit("config_restaurada", String(vA))) === 1, "");
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '76 minutes') r", [T0]);
  ok("depois do rollback não reverte de novo", (await nAudit("vigia_rollback", String(vB))) === 1 && Number(await cfgVal("cascata_exclusiva_s")) === x + 3, r.v?.acao ?? curto(r.erro));

  // D · mudança que não piora → versão boa
  const T2 = "2020-04-06T12:00:00Z";
  const vD = (await mudaCfg("cascata_exclusiva_s", x + 4, T2)).v;
  await lote("2020-04-05T12:01:00Z", 25, 2, 40);
  await lote("2020-04-06T12:01:00Z", 25, 2, 45);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [T2]);
  ok("mudança que não piora vira versão 'boa'", r.v?.acao === "boa" && (await ver(vD)).status === "boa" && Number(await cfgVal("cascata_exclusiva_s")) === x + 4, `${r.v?.acao ?? curto(r.erro)} · ${(await ver(vD)).status}`);
  ok("aprovação da versão no audit_log", (await nAudit("vigia_versao_boa", String(vD))) === 1, "");

  // E · Crivo item 3: duas mudanças seguidas; só a que piorou é desfeita
  const TE = "2020-03-02T12:00:00Z";
  const esp0 = Number(await cfgVal("espera_tolerancia_min"));
  const vE1 = (await mudaCfg("cascata_exclusiva_s", x + 20, TE)).v;
  const vE2 = (await mudaCfg("espera_tolerancia_min", esp0 + 2, "2020-03-02T13:05:00Z")).v;
  await lote("2020-03-01T12:01:00Z", 25, 2, 30);
  await lote("2020-03-02T12:01:00Z", 25, 2, 300);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '71 minutes') r", [TE]);
  const e1 = await ver(vE1), e2 = await ver(vE2), eN = await ver(await maxVer());
  const ae1 = (r.v?.versoes ?? []).find((x) => Number(x.versao) === vE1);
  ok("E: janela de vE1 fecha na próxima mudança (vE2) e vE1 é julgada", ae1?.acao === "revertida" && new Date(e1.avaliacao?.depois?.fim).getTime() === new Date("2020-03-02T13:05:00Z").getTime(),
    `${ae1?.acao ?? curto(r.erro)} · fim ${e1.avaliacao?.depois?.fim}`);
  ok("E: desfaz SÓ a chave de vE1; a mudança de vE2 fica", Number(await cfgVal("cascata_exclusiva_s")) === x + 4 && Number(await cfgVal("espera_tolerancia_min")) === esp0 + 2,
    `cascata ${await cfgVal("cascata_exclusiva_s")} (esperado ${x + 4}) · espera ${await cfgVal("espera_tolerancia_min")} (esperado ${esp0 + 2})`);
  ok("E: vE1 'ruim', vE2 segue 'pendente' (ainda no prazo)", e1.status === "ruim" && e2.status === "pendente", `${e1.status} · ${e2.status}`);
  ok("E: versão do desfazer aponta desfez=vE1 e fica pendente (difere da última boa pela vE2)",
    Number(eN.desfez) === vE1 && eN.origem === "restauracao" && eN.status === "pendente" && (eN.mudou ?? []).join() === "cascata_exclusiva_s",
    `desfez v${eN.desfez} ${eN.origem} ${eN.status} mudou ${eN.mudou}`);
  ok("E: base = mesmo horário de base_dias dias anteriores", Number(e1.avaliacao?.antes?.faixas) === Number(cfg0.base_dias) && Number(e1.avaliacao?.antes?.pedidos) === 25,
    `faixas ${e1.avaliacao?.antes?.faixas} · pedidos ${e1.avaliacao?.antes?.pedidos}`);
  r = await pg_("select config_restaurar($1) r", [vE1]);
  ok("E: a versão desfeita (ruim) não volta por restaurar", r.v === "versao-ruim", r.v ?? curto(r.erro));
  await limpaPendentes();

  // G · teto da janela "depois", amostra mínima configurável, modo alertar fecha com veredito
  const TG = "2020-06-01T12:00:00Z";
  r = await como(adm, `select admin_vigia_config('{"modo": "alertar", "amostra_min_pedidos": 30}'::jsonb) r`);
  ok("amostra mínima é configurável (admin pleno)", r.v === "ok" && Number((await q1("select amostra_min_pedidos n from vigia_config")).n) === 30, r.v ?? curto(r.erro));
  const vG = (await mudaCfg("cascata_exclusiva_s", x + 21, TG)).v;
  await lote("2020-05-31T12:01:00Z", 25, 2, 30);
  await lote("2020-06-01T12:01:00Z", 25, 2, 300);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [TG]);
  ok("G: com amostra mínima 30, 25 × 25 não julga", r.v?.acao === "amostra-pequena" && (await ver(vG)).status === "pendente", r.v?.acao ?? curto(r.erro));
  r = await como(adm, `select admin_vigia_config('{"amostra_min_pedidos": 20, "janela_max_min": 60}'::jsonb) r`);
  ok("janela_max_min configurável (>= janela_min)", r.v === "ok", r.v ?? curto(r.erro));
  r = await tenta(adm, `select admin_vigia_config('{"janela_max_min": 30}'::jsonb) r`);
  ok("janela_max_min menor que janela_min é recusada", r.v !== "ok", r.v ?? curto(r.erro));
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '200 minutes') r", [TG]);
  const g = await ver(vG);
  ok("G: teto: 'depois' para em mudança + janela_max_min (não vai até agora)", new Date(g.avaliacao?.depois?.fim).getTime() === new Date(TG).getTime() + 60 * 60000,
    `fim ${g.avaliacao?.depois?.fim}`);
  ok("G: modo alertar com janela fechada: alerta e veredito 'ruim', config fica", r.v?.acao === "alertada" && g.status === "ruim" && Number(await cfgVal("cascata_exclusiva_s")) === x + 21,
    `${r.v?.acao ?? curto(r.erro)} · ${g.status} · ${await cfgVal("cascata_exclusiva_s")}`);
  await como(adm, `select admin_vigia_config('{"janela_max_min": 360}'::jsonb) r`);

  // H · ajuste 3 (cenário do Crivo): v2 muda raio, v3 muda take_rate, v4 desfaz v2.
  // Depois v3 piora: o "anterior" de v3 não pode ser v2 (ruim), e v4 (desfazer) não é julgada → raio não volta pro valor ruim.
  await limpaPendentes();
  r = await como(adm, `select admin_vigia_config('{"modo": "reverter"}'::jsonb) r`);
  const raio0 = Number(await cfgVal("raio_aceite_max_m")), take0 = Number(await cfgVal("take_rate"));
  const raioRuim = raio0 === 6000 ? 6500 : 6000;
  const TH = "2020-07-06T12:00:00Z";
  const h2 = (await mudaCfg("raio_aceite_max_m", raioRuim, TH)).v;
  const h3 = (await mudaCfg("take_rate", Math.round((take0 + 0.01) * 10000) / 10000, "2020-07-06T13:05:00Z")).v;
  await lote("2020-07-05T12:01:00Z", 25, 2, 30);  await lote("2020-07-06T12:01:00Z", 25, 2, 300);   // janela de v2
  await lote("2020-07-05T13:06:00Z", 25, 2, 30);  await lote("2020-07-06T13:06:00Z", 25, 2, 300);   // janela de v3
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '71 minutes') r", [TH]);
  const h4 = await ver(await maxVer());
  ok("H: v2 piorou e foi desfeita por v4 (raio volta ao valor bom)", Number(h4.desfez) === h2 && Number(await cfgVal("raio_aceite_max_m")) === raio0 && (await ver(h2)).status === "ruim",
    `v4 desfez v${h4.desfez} · raio ${await cfgVal("raio_aceite_max_m")} (bom ${raio0}) · v2 ${(await ver(h2)).status}`);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '126 minutes') r", [TH]);
  const h3v = await ver(h3), h4v = await ver(h4.versao), h5 = await ver(await maxVer());
  const a4 = (r.v?.versoes ?? []).find((x) => Number(x.versao) === Number(h4.versao));
  ok("H: raio NÃO volta pro valor ruim (" + raioRuim + ") quando v3 é desfeita", Number(await cfgVal("raio_aceite_max_m")) === raio0 && Number(await cfgVal("take_rate")) === take0,
    `raio ${await cfgVal("raio_aceite_max_m")} · take ${await cfgVal("take_rate")} (esperado ${raio0} · ${take0})`);
  ok("H: 'anterior' de v3 pula a v2 ruim", h3v.status === "ruim" && Number(h5.desfez) === h3 && Number(h5.restaurada_de) < h2 && (await ver(h5.restaurada_de)).status !== "ruim",
    `v3 ${h3v.status} · v5 desfez v${h5.desfez} voltou pra v${h5.restaurada_de} (${(await ver(h5.restaurada_de)).status})`);
  ok("H: versão que é um desfazer (v4) não é julgada pela comparação", a4?.acao === "desfazer-nao-julgado" && h4v.status !== "ruim" && h4v.avaliacao?.nao_julgada === "desfazer",
    `${a4?.acao} · ${h4v.status} · ${JSON.stringify(h4v.avaliacao)}`);
  await c.query("savepoint h");
  await c.query("update config_versoes set status = 'ruim' where versao < $1", [h3]);
  const sa3 = await pg_("select vigia_desfazer($1) r", [h3]);
  ok("H: sem versão anterior não-ruim, desfazer não mexe em nada (o ciclo alerta 'não deu pra desfazer')", sa3.v?.res === "sem-anterior", JSON.stringify(sa3.v ?? sa3.erro));
  await c.query("rollback to savepoint h");
  await limpaPendentes();
  await como(adm, `select admin_vigia_config('{"modo": "alertar"}'::jsonb) r`);
  });

  // ═════════════════════════ 5 · conserto mecânico, alertas e chave geral ═════════════════════════
  await secao(async () => {
  let r;
  console.log("\n## 5 · conserto do que travou, faixa do Dashboard, chave geral");
  await limpaPendentes();
  await todosOffline();
  const p = await pedidoSis();
  await pg_("update pedidos set buscando_desde = null where id = $1", [p]);
  const p2 = await pedidoSis();
  await c.query(`insert into ofertas (pedido_id, entregador_id, status, ofertada_at, expira_at) values ($1, $2, 'ofertada', now() - interval '10 minutes', null)`, [p2, ids[5]]);
  r = await pg_("select vigia_ciclo() r");
  const bd = (await q1("select buscando_desde from pedidos where id = $1", [p])).buscando_desde;
  const os = (await q1("select status::text s from ofertas where pedido_id = $1 and entregador_id = $2", [p2, ids[5]])).s;
  ok("conserta pedido buscando sem relógio da cascata", r.v?.relogio_cascata >= 1 && !!bd, `${r.v?.relogio_cascata ?? curto(r.erro)}`);
  ok("conserta oferta pendurada sem prazo (expira)", r.v?.oferta_sem_prazo >= 1 && os === "expirada", `${r.v?.oferta_sem_prazo} · ${os}`);
  ok("conserto vai pro audit_log", (await nAudit("vigia_conserto")) >= 1, "");

  await pg_("update pedidos set buscando_desde = now() - interval '15 minutes' where id = any($1)", [[p, p2]]);
  const nRes0 = Number((await q1("select count(*) n from vigia_resumos")).n);
  const fila = async () => Number((await q1("select count(*) n from net.http_request_queue where convert_from(body, 'utf8') like '%\"vigia\"%'")).n);
  const fila0 = await fila();
  r = await pg_("select vigia_ciclo() r");
  ok("pedido > 10 min sem entregador gera alerta", (await nAlerta("sem-entregador:" + p)) === 1 && (await nAlerta("sem-entregador:" + p2)) === 1, r.v ? `alertas ${r.v.alertas}` : curto(r.erro));
  const temUrl = !!(await q1("select push_dispatch_url u from config where id = 1")).u;
  const res = (await c.query("select id, alertas from vigia_resumos order by at desc, id")).rows;
  const ap = (await c.query("select id, canais from vigia_alertas where chave = any($1)", [["sem-entregador:" + p, "sem-entregador:" + p2]])).rows;
  const rr = res.find((x) => x.alertas.includes(ap[0]?.id));
  ok("item 4: 1 resumo por ciclo juntando os alertas novos", res.length - nRes0 === 1 && ap.length === 2 && !!rr && ap.every((a) => rr.alertas.includes(a.id)) && Number(r.v?.alertas) === rr.alertas.length,
    `${res.length - nRes0} resumo(s) · ${rr?.alertas?.length} alertas · ciclo ${r.v?.alertas}`);
  ok("item 4: alerta individual não manda push (vai no resumo)", ap.every((a) => a.canais?.push === "resumo"), ap.map((a) => JSON.stringify(a.canais)).join(" "));
  ok("item 4: no máximo 1 push enfileirado no ciclo (pg_net, some no ROLLBACK)", temUrl ? (await fila()) - fila0 === 1 : (await fila()) === fila0,
    temUrl ? `${(await fila()) - fila0} na fila` : "sem push_dispatch_url: no-op");
  r = await pg_("select vigia_ciclo() r");
  ok("o mesmo pedido não alerta 2 vezes", (await nAlerta("sem-entregador:" + p)) === 1, "");
  r = await pg_("select vigia_ciclo(now() + interval '5 hours 50 minutes') r");
  ok("item 5: dentro de 6 h o pedido não alerta de novo", (await nAlerta("sem-entregador:" + p)) === 1, r.v ? "" : curto(r.erro));
  r = await pg_("select vigia_ciclo(now() + interval '6 hours 1 minute') r");
  ok("item 5: passou 6 h ainda travado, alerta de novo", (await nAlerta("sem-entregador:" + p)) === 2, `${await nAlerta("sem-entregador:" + p)}`);
  const maxP = Number((await q1("select alerta_max_por_pedido n from vigia_config")).n);
  r = await pg_("select vigia_ciclo(now() + interval '12 hours 3 minutes') r");
  const r2 = await pg_("select vigia_ciclo(now() + interval '30 hours') r");
  const zAb = Number((await q1("select count(*) n from vigia_alertas where chave = $1 and resolvido_at is null", ["sem-entregador:" + p])).n);
  ok("ajuste 2: pedido zumbi escala no máximo alerta_max_por_pedido vezes (padrão 2), depois silencia",
    maxP === 2 && (await nAlerta("sem-entregador:" + p)) === 2 && !r.erro && !r2.erro, `max ${maxP} · alertas ${await nAlerta("sem-entregador:" + p)}`);
  ok("ajuste 2: os alertas do zumbi seguem abertos no painel (não some)", zAb === 2, `${zAb} abertos`);
  r = await como(adm, `select admin_vigia_config('{"alerta_max_por_pedido": 3}'::jsonb) r`);
  await pg_("select vigia_ciclo(now() + interval '36 hours 10 minutes') r");
  ok("ajuste 2: teto por pedido é configurável (3 → escala a 3ª vez)", r.v === "ok" && (await nAlerta("sem-entregador:" + p)) === 3, `${r.v ?? curto(r.erro)} · ${await nAlerta("sem-entregador:" + p)}`);
  await como(adm, `select admin_vigia_config('{"alerta_max_por_pedido": 2}'::jsonb) r`);
  const al3 = async (t) => (await pg_(`select vigia_alertar('cron_parado', 'cron parado: teste', 't', 'cron:teste-onda6', null, now() + $1::interval, false) r`, [t])).v;
  const k1 = await al3("0 minutes"), k2 = await al3("1 hour"), k3 = await al3("5 hours 59 minutes"), k4 = await al3("6 hours 1 minute");
  ok("item 5: cron parado alerta 1 vez a cada 6 h (não por hora)", !!k1 && k2 == null && k3 == null && !!k4 && (await nAlerta("cron:teste-onda6")) === 2,
    `${!!k1} ${k2 == null} ${k3 == null} ${!!k4}`);
  // o mais recente aberto (a faixa mostra os 5 mais recentes pelo relógio do ciclo)
  const aid = (await q1("select id from vigia_alertas where resolvido_at is null order by ref_at desc, id desc limit 1")).id;

  r = await como(op, "select count(*)::int r from admin_vigia_alertas_abertos() where id = $1", [aid]);
  ok("faixa do Dashboard mostra o alerta pro admin/operador", Number(r.v) === 1, r.v ?? curto(r.erro));
  r = await como(E[0].profile_id, "select count(*)::int r from admin_vigia_alertas_abertos()");
  ok("ATAQUE: entregador vê alertas do vigia", Number(r.v ?? 0) === 0, r.v ?? curto(r.erro));
  r = await tenta(null, "select count(*)::int r from admin_vigia_alertas_abertos()");
  ok("ATAQUE: anônimo vê alertas do vigia", r.v === undefined && !!r.erro, curto(r.erro));
  r = await como(op, "select admin_vigia_alerta_visto($1) r", [aid]);
  ok("admin marca o alerta como visto (sai da faixa)", r.v === "ok" && !!(await q1("select resolvido_at from vigia_alertas where id = $1", [aid])).resolvido_at, r.v ?? curto(r.erro));
  r = await pg_("select count(*)::int r from subs_do_alerta_vigia('segredo-errado', $1)", [aid]);
  ok("ATAQUE: push do alerta sem o segredo do dispatch", Number(r.v) === 0, r.v ?? curto(r.erro));

  r = await como(adm, `select admin_vigia_config('{"modo": "qualquer"}'::jsonb) r`);
  ok("modo inválido é recusado", r.v === "invalido" && (await q1("select modo from vigia_config")).modo !== "qualquer", r.v ?? curto(r.erro));
  r = await como(adm, `select admin_vigia_config('{"ativo": false}'::jsonb) r`);
  const des = await pg_("select vigia_ciclo() r");
  ok("chave geral: vigia desligado não faz nada", r.v === "ok" && des.v?.vigia === "desligado", `${r.v ?? curto(r.erro)} · ${JSON.stringify(des.v ?? des.erro)}`);
  const pn = (await como(adm, "select admin_vigia_painel() r")).v;
  ok("painel do admin: versões, ações e alertas", Array.isArray(pn?.versoes) && pn.versoes.length > 0 && Array.isArray(pn?.acoes) && pn.acoes.length > 0 && pn.pode_mudar === true,
    `versões ${pn?.versoes?.length} · ações ${pn?.acoes?.length} · alertas ${pn?.alertas?.length}`);
  ok("painel não expõe o destino do WhatsApp", pn?.cfg && !("whatsapp_destino" in pn.cfg), "");
  });

  // ═════════════════════════ 6 · erro no ciclo + sentinela ═════════════════════════
  await secao(async () => {
  let r;
  console.log("\n## 6 · erro no ciclo não desfaz o conserto · sentinela do vigia");
  await limpaPendentes();
  r = await como(adm, `select admin_vigia_config('{"ativo": true}'::jsonb) r`);
  const jobS = await q1("select schedule s, command cmd from cron.job where jobname = 'vigia-sentinela'");
  ok("cron 'vigia-sentinela' a cada 5 min (job separado)", jobS.s === "*/5 * * * *" && /vigia_sentinela\(\)/.test(jobS.cmd ?? ""), `${jobS.s} ${jobS.cmd}`);

  await c.query("savepoint e6");
  await c.query(`create or replace function public.vigia_metricas_faixas(p_faixas tstzrange[]) returns jsonb
                 language plpgsql as $f$ begin raise exception 'falha de teste onda6'; end $f$`);
  await mudaCfg("cascata_exclusiva_s", Number(await cfgVal("cascata_exclusiva_s")) + 1, new Date(Date.now() - 3 * 3600e3).toISOString());
  const p = await pedidoSis();
  await pg_("update pedidos set buscando_desde = null where id = $1", [p]);
  const e0 = await nAudit("vigia_erro", "versoes");
  r = await pg_("select vigia_ciclo() r");
  const bd = (await q1("select buscando_desde from pedidos where id = $1", [p])).buscando_desde;
  ok("item 6: erro na etapa de versões vai pro audit_log ('vigia_erro')", (await nAudit("vigia_erro", "versoes")) === e0 + 1 && (r.v?.erros ?? []).includes("versoes"),
    `${JSON.stringify(r.v ?? r.erro)}`);
  ok("item 6: o erro NÃO desfaz o conserto mecânico da etapa anterior", !!bd && r.v?.relogio_cascata >= 1, `buscando_desde ${bd ? "ok" : "null"}`);
  const ea = (await q1("select dados from audit_log where acao = 'vigia_erro' and alvo = 'versoes' order by at desc limit 1")).dados;
  ok("item 6: erro registrado com mensagem e código", /falha de teste onda6/.test(ea?.erro ?? "") && !!ea?.estado, JSON.stringify(ea));
  r = await pg_("select vigia_sentinela() r");
  ok("sentinela: erro do ciclo nos últimos 15 min vira alerta", r.v?.alertou_erro === true && (await nAlerta("vigia-erro")) === 1, JSON.stringify(r.v ?? r.erro));
  await c.query("rollback to savepoint e6");

  const nP0 = await nAlerta("vigia-parado");
  const ult = (await q1("select max(d.start_time) u from cron.job_run_details d join cron.job j on j.jobid = d.jobid where j.jobname = 'vigia' and d.status = 'succeeded'")).u;
  const inst = (await q1("select instalado_at i from vigia_config where id = 1")).i;
  r = await pg_("select vigia_sentinela() r");
  ok("ajuste 1: logo depois da instalação, sem rodada ainda = NÃO alerta (marcador instalado_at)", !!inst && r.v?.parado === false && (await nAlerta("vigia-parado")) === nP0,
    `${JSON.stringify(r.v ?? r.erro)} · instalado ${inst}`);
  r = await tenta(adm, `select admin_vigia_config('{"instalado_at": "2000-01-01"}'::jsonb) r`);
  ok("ATAQUE: admin reescreve o marcador de instalação pela RPC", r.v === "sem-mudanca" && String((await q1("select instalado_at i from vigia_config")).i) === String(inst), r.v ?? curto(r.erro));
  r = await pg_("select vigia_sentinela(now() + interval '16 minutes') r");
  ok("ajuste 1: 16 min depois da instalação sem rodar = alerta 'o vigia parou'", r.v?.parado === true && (await nAlerta("vigia-parado")) === nP0 + 1,
    `${JSON.stringify(r.v ?? r.erro)} · último ${ult}`);
  const sa = await q1("select canais from vigia_alertas where chave = 'vigia-parado' order by ref_at desc limit 1");
  ok("sentinela: alerta do vigia parado vai direto pro push", sa.canais?.push === true, JSON.stringify(sa.canais));
  r = await pg_("select vigia_sentinela(now() + interval '26 minutes') r");
  ok("sentinela: não repete o alerta dentro de 6 h", (await nAlerta("vigia-parado")) === nP0 + 1, JSON.stringify(r.v ?? r.erro));
  const ins = await pg_(`insert into cron.job_run_details (jobid, runid, database, username, command, status, start_time, end_time)
     select jobid, (select coalesce(max(runid), 0) + 1 from cron.job_run_details), 'postgres', 'postgres', command, 'succeeded', now(), now()
       from cron.job where jobname = 'vigia' returning runid`);
  if (ins.erro) console.log("PULA · sentinela com vigia rodando: sem permissão pra simular cron.job_run_details → " + curto(ins.erro));
  else {
    r = await pg_("select vigia_sentinela() r");
    ok("sentinela: vigia rodou há pouco = não parado", r.v?.parado === false, JSON.stringify(r.v ?? r.erro));
  }
  r = await como(adm, `select admin_vigia_config('{"ativo": false}'::jsonb) r`);
  r = await pg_("select vigia_sentinela() r");
  ok("sentinela respeita a chave geral (desligado de propósito não alerta)", r.v?.vigia === "desligado", JSON.stringify(r.v ?? r.erro));
  r = await tenta(op, "select vigia_sentinela() r");
  ok("ATAQUE: operador dispara a sentinela", r.v === undefined && !!r.erro, curto(r.erro));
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
