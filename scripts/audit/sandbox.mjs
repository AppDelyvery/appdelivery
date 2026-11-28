// Sandbox de auditoria: roda SQL no banco REAL do AppDelyvery fingindo ser um usuário
// (anon ou authenticated com um uid), dentro de uma transação que SEMPRE termina em ROLLBACK.
// Nada que rodar aqui persiste. Serve pra PROVAR falha de RLS/RPC sem tocar em dado.
//
// Uso:
//   node scripts/audit/sandbox.mjs --as anon "select * from config"
//   node scripts/audit/sandbox.mjs --as <uuid-do-auth.users> "update entregadores set saldo=9999 where user_id=auth.uid() returning saldo"
//   node scripts/audit/sandbox.mjs --as <uuid> --file ataque.sql
//   node scripts/audit/sandbox.mjs --as postgres "select ..."   (sem trocar de papel; só leitura de catálogo)
// Cada statement separado por ";\n" roda em sequência e imprime o resultado ou o erro.
// Depois de um erro a transação vira savepoint-safe (cada statement tem SAVEPOINT próprio).
import { readFileSync } from "node:fs";
import pg from "pg";

const args = process.argv.slice(2);
let as = "anon", file = null, sqlArg = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--as") as = args[++i];
  else if (args[i] === "--file") file = args[++i];
  else sqlArg = args[i];
}
const sql = file ? readFileSync(file, "utf8") : sqlArg;
if (!sql) {
  console.error('uso: node scripts/audit/sandbox.mjs --as <anon|uuid|postgres> "<sql>" | --file x.sql');
  process.exit(1);
}

const env = readFileSync(new URL("../../.env.local", import.meta.url), "utf8");
const url = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim();
const m = url?.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
if (!m) { console.error("✗ DATABASE_URL ausente/inválida"); process.exit(1); }
const [, user, password, host, port, database] = m;
const c = new pg.Client({ user, password, host, port: +port, database, ssl: { rejectUnauthorized: false } });
await c.connect();

const stmts = sql.split(/;\s*\n/).map((s) => s.trim()).filter((s) => s && !s.split("\n").every((l) => !l.trim() || l.trim().startsWith("--")));
try {
  await c.query("begin");
  if (as !== "postgres") {
    const role = as === "anon" ? "anon" : "authenticated";
    const claims = as === "anon" ? { role: "anon" } : { sub: as, role: "authenticated" };
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    if (as !== "anon") await c.query("select set_config('request.jwt.claim.sub', $1, true)", [as]);
    await c.query(`set local role ${role}`);
  }
  console.log(`# sandbox as=${as} (ROLLBACK garantido)`);
  for (const [i, s] of stmts.entries()) {
    await c.query(`savepoint s${i}`);
    try {
      const r = await c.query(s);
      const rows = Array.isArray(r) ? r.at(-1).rows : r.rows;
      console.log(`\n[${i + 1}] OK ${r.command ?? ""} rows=${r.rowCount ?? rows?.length}`);
      if (rows?.length) console.log(JSON.stringify(rows.slice(0, 20), null, 1));
    } catch (e) {
      console.log(`\n[${i + 1}] ERRO ${e.code ?? ""}: ${e.message}`);
      await c.query(`rollback to savepoint s${i}`);
    }
  }
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
  console.log("\n# ROLLBACK feito — nada persistiu");
}
