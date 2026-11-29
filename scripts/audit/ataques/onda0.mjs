// Suíte de ataque da Onda 0 (auditoria 28/11/2026). Roda no banco REAL e SEMPRE termina em ROLLBACK.
//   node scripts/audit/ataques/onda0.mjs --com-migration   → aplica a 0071 dentro da transação e ataca (pré-voo)
//   node scripts/audit/ataques/onda0.mjs                   → ataca o banco como está (prova pós-aplicação)
// Cada caso declara o que TEM que acontecer: "bloqueia" (erro de permissão/inexistente), "vazio" (0 linhas)
// ou "ok" (precisa funcionar — garante que a correção não quebrou o fluxo legítimo).
import { readFileSync } from "node:fs";
import pg from "pg";

const comMigration = process.argv.includes("--com-migration");
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const url = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim();
const m = url?.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
if (!m) { console.error("DATABASE_URL ausente/inválida"); process.exit(1); }
const [, user, password, host, port, database] = m;
const c = new pg.Client({ user, password, host, port: +port, database, ssl: { rejectUnauthorized: false } });
await c.connect();

const one = async (q) => (await c.query(q)).rows[0] ?? {};
const ids = {
  lojista: (await one("select profile_id id from estabelecimentos where profile_id is not null limit 1")).id,
  entregador: (await one("select profile_id id from entregadores where profile_id is not null limit 1")).id,
  admin: (await one("select id from profiles where role = 'admin' limit 1")).id,
};
const pedidoComPush = (await one(`select p.id from pedidos p join estabelecimentos e on e.id = p.estabelecimento_id
  join push_subscriptions s on s.profile_id = e.profile_id limit 1`)).id;

let falhas = 0;
async function caso(nome, como, sql, espera, minRows = 1) {
  await c.query("savepoint t");
  let res, erro;
  try {
    if (como !== "postgres") {
      const role = como === "anon" ? "anon" : "authenticated";
      const claims = como === "anon" ? { role: "anon" } : { sub: ids[como], role: "authenticated", aal: process.env.ADMIN_AAL1 ? "aal1" : "aal2" };
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [claims.sub ?? ""]);
      await c.query(`set local role ${role}`);
    }
    res = await c.query(sql);
  } catch (e) { erro = e; }
  await c.query("rollback to savepoint t");
  const n = res?.rowCount ?? 0;
  const passou = espera === "bloqueia" ? !!erro
    : espera === "vazio" ? !erro && n === 0
    : !erro && n >= minRows;
  if (!passou) falhas++;
  const det = erro ? `erro ${erro.code}: ${erro.message.slice(0, 70)}` : `${n} linha(s)`;
  console.log(`${passou ? "PASSA" : "FALHA"} · ${nome} [${como}] → esperado ${espera}, veio ${det}`);
}

try {
  await c.query("begin");
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  let segredoAntigo = null;
  if (comMigration) {
    segredoAntigo = (await one("select push_dispatch_secret s from config where id = 1")).s;
    await c.query(readFileSync(new URL("../../../supabase/migrations/0071_onda0_contencao.sql", import.meta.url), "utf8"));
    console.log("# 0071 aplicada DENTRO da transação (vai ser desfeita)\n");
  }
  const segredoNovo = (await one("select push_dispatch_secret s from config_privada where id = 1")).s;

  console.log("## R4 · segredos");
  await caso("anon lê segredo de push na config", "anon", "select push_dispatch_secret from config", "bloqueia");
  await caso("anon lê config_privada", "anon", "select * from config_privada", "bloqueia");
  await caso("lojista lê segredo de push", "lojista", "select push_dispatch_secret from config_privada", "bloqueia");
  await caso("lojista lê PIN do supervisor", "lojista", "select pin_supervisor from config_privada", "vazio");
  await caso("admin lê PIN do supervisor", "admin", "select pin_supervisor from config_privada", "ok");
  await caso("admin edita PIN", "admin", "update config_privada set pin_supervisor = pin_supervisor where id = 1", "ok");
  await caso("anon lê tabela de preço", "anon", "select base_moto, raio_m from config", "ok");
  await caso("admin salva config (tela Configurações)", "admin", "update config set raio_m = raio_m where id = 1", "ok");
  if (segredoAntigo)
    await caso("segredo VAZADO ainda abre push", "anon",
      `select * from subs_do_evento('${segredoAntigo}', 'status', '${pedidoComPush}')`, "vazio");
  await caso("segredo errado abre push", "anon", `select * from subs_do_evento('x', 'status', '${pedidoComPush}')`, "vazio");
  await caso("rota de push com segredo NOVO acha assinaturas", "anon",
    `select * from subs_do_evento('${segredoNovo}', 'status', '${pedidoComPush}')`, "ok");

  console.log("\n## R3 · funções de sistema");
  await caso("lojista confirma recarga forjada", "lojista", "select confirmar_recarga('forjado', 100, 'x')", "bloqueia");
  await caso("entregador finaliza saque como 'falhou'", "entregador",
    "select finalizar_saque(gen_random_uuid(), 'falhou', null)", "bloqueia");
  await caso("anon reserva saque", "anon", "select reservar_saque(50, 'x')", "bloqueia");
  await caso("lojista grava recarga pelo client", "lojista",
    "insert into recargas (estabelecimento_id, valor, asaas_payment_id) values (estab_do_usuario(), 100, 'forjado')", "bloqueia");
  for (const f of ["processar_ofertas()", "liberar_aceites_travados()", "detectar_pedidos_em_risco()",
    "recalcular_ratings()", "ofertar_proximo(gen_random_uuid())", "notificar_evento('status', gen_random_uuid())"])
    await caso(`entregador chama ${f}`, "entregador", `select ${f}`, "bloqueia");
  await caso("anon localiza entregadores", "anon", "select * from find_entregadores_proximos(-48.33, -10.18, 50000)", "bloqueia");

  console.log("\n## fluxo legítimo (não pode quebrar)");
  await caso("cron roda processar_ofertas", "postgres", "select processar_ofertas()", "ok");
  await caso("cron roda detectar_pedidos_em_risco", "postgres", "select detectar_pedidos_em_risco()", "ok");
  await caso("trigger dispara push (enfileira no pg_net)", "postgres",
    `select notificar_evento('status', '${pedidoComPush}')`, "ok");
  await caso("servidor finaliza saque (service_role)", "postgres",
    "select finalizar_saque(gen_random_uuid(), 'falhou', null) r", "ok");
} catch (e) {
  falhas++;
  console.log(`FALHA · a suíte não rodou: ${e.message}`);
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
  console.log(`\n# ROLLBACK feito — nada persistiu · ${falhas === 0 ? "TUDO PASSOU" : falhas + " FALHA(S)"}`);
  process.exitCode = falhas ? 1 : 0;
}
