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
