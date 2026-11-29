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
  await lote("2020-02-03T02:00:00Z", 5, 10, 30);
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
  await lote("2020-01-06T02:00:00Z", 25, 10, 30);   // antes: aceite em 30 s
  await lote("2020-01-06T12:01:00Z", 25, 2, 300);   // depois: aceite em 300 s
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '30 minutes') r", [T0]);
  ok("janela de 60 min ainda aberta: não julga", r.v?.acao === "nada" && (await ver(vB)).status === "pendente", r.v?.acao ?? curto(r.erro));
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [T0]);
  const b = await ver(vB);
  ok("modo alertar: piora detectada e alertada", r.v?.acao === "alertada" && (r.v?.motivos ?? []).some((s) => s.startsWith("tempo até aceite")), `${r.v?.acao ?? curto(r.erro)} · ${(r.v?.motivos ?? []).join("; ")}`);
  ok("modo alertar: config NÃO volta e a versão segue pendente", Number(await cfgVal("cascata_exclusiva_s")) === x + 7 && b.status === "pendente" && !!b.alertada_at, `valor ${await cfgVal("cascata_exclusiva_s")} · ${b.status}`);
  ok("modo alertar: alerta no painel + audit_log", (await nAlerta("piora:" + vB)) === 1 && (await nAudit("vigia_alerta_piora", String(vB))) === 1 && (await nAudit("vigia_rollback", String(vB))) === 0, "");
  const al = await q1("select id, canais from vigia_alertas where chave = $1", ["piora:" + vB]);
  ok("alerta passa pelo gancho de WhatsApp (sem provedor = não envia)", ["sem-destino", "sem-provedor"].includes(al.canais?.whatsapp), JSON.stringify(al.canais));
  ok("cada alerta vai pro audit_log", (await nAudit("vigia_alerta", al.id)) === 1, "");
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '66 minutes') r", [T0]);
  ok("próximo ciclo não repete o alerta", (await nAlerta("piora:" + vB)) === 1 && (await nAudit("vigia_alerta_piora", String(vB))) === 1, r.v?.acao ?? curto(r.erro));

  // C · modo reverter: mesma piora → volta pra última boa (vA), marca ruim, alerta
  r = await como(adm, `select admin_vigia_config('{"modo": "reverter"}'::jsonb) r`);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '71 minutes') r", [T0]);
  const c2 = await ver(vB);
  const vNova = await ver(await maxVer());
  ok("modo reverter: config volta pra última versão boa", r.v?.acao === "revertida" && Number(await cfgVal("cascata_exclusiva_s")) === x + 3, `${r.v?.acao ?? curto(r.erro)} · valor ${await cfgVal("cascata_exclusiva_s")} (boa = ${x + 3})`);
  ok("modo reverter: versão que piorou marcada 'ruim'", c2.status === "ruim" && (c2.avaliacao?.motivos ?? []).length > 0, `${c2.status}`);
  ok("modo reverter: nova versão = restauração de vA, boa", vNova.origem === "restauracao" && Number(vNova.restaurada_de) === vA && vNova.status === "boa", `${vNova.origem} de v${vNova.restaurada_de} ${vNova.status}`);
  ok("modo reverter: rollback no audit_log + alerta", (await nAudit("vigia_rollback", String(vB))) === 1 && (await nAlerta("rollback:" + vB)) === 1 && (await nAudit("config_restaurada", String(vA))) === 1, "");
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '76 minutes') r", [T0]);
  ok("depois do rollback não reverte de novo", (await nAudit("vigia_rollback", String(vB))) === 1 && Number(await cfgVal("cascata_exclusiva_s")) === x + 3, r.v?.acao ?? curto(r.erro));

  // D · mudança que não piora → versão boa
  const T2 = "2020-04-06T12:00:00Z";
  const vD = (await mudaCfg("cascata_exclusiva_s", x + 4, T2)).v;
  await lote("2020-04-06T02:00:00Z", 25, 10, 40);
  await lote("2020-04-06T12:01:00Z", 25, 2, 45);
  r = await pg_("select vigia_ciclo($1::timestamptz + interval '61 minutes') r", [T2]);
  ok("mudança que não piora vira versão 'boa'", r.v?.acao === "boa" && (await ver(vD)).status === "boa" && Number(await cfgVal("cascata_exclusiva_s")) === x + 4, `${r.v?.acao ?? curto(r.erro)} · ${(await ver(vD)).status}`);
  ok("aprovação da versão no audit_log", (await nAudit("vigia_versao_boa", String(vD))) === 1, "");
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

  await pg_("update pedidos set buscando_desde = now() - interval '15 minutes' where id = $1", [p]);
  const fila = async () => Number((await q1("select count(*) n from net.http_request_queue where convert_from(body, 'utf8') like '%\"vigia\"%'")).n);
  const fila0 = await fila();
  r = await pg_("select vigia_ciclo() r");
  ok("pedido > 10 min sem entregador gera alerta", (await nAlerta("sem-entregador:" + p)) === 1, r.v ? `alertas ${r.v.alertas}` : curto(r.erro));
  const temUrl = !!(await q1("select push_dispatch_url u from config where id = 1")).u;
  ok("alerta dispara o push pros admins (pg_net enfileirado, some no ROLLBACK)", !temUrl || (await fila()) > fila0, temUrl ? `${(await fila()) - fila0} na fila` : "sem push_dispatch_url: no-op");
  r = await pg_("select vigia_ciclo() r");
  ok("o mesmo pedido não alerta 2 vezes", (await nAlerta("sem-entregador:" + p)) === 1, "");
  const aid = (await q1("select id from vigia_alertas where chave = $1", ["sem-entregador:" + p])).id;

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
} catch (e) {
  falhas++;
  console.log("ERRO · " + e.message);
} finally {
  await c.query("rollback");
  await c.end();
  console.log(`\n${falhas === 0 ? "OK" : "FALHAS: " + falhas} · ROLLBACK feito, nada gravado`);
  process.exit(falhas ? 1 : 0);
}
