// Prova que uma sessão logada atravessa o proxy.ts e abre a área da loja (e que sem sessão volta ao /login).
// Cria 1 conta temporária pelo cadastro público e apaga no fim.   node scripts/audit/proxy-sessao.mjs [baseUrl]
import { readFileSync } from "node:fs";
import pg from "pg";
import { createServerClient } from "@supabase/ssr";

const BASE = process.argv[2] || "http://localhost:3917";
const env = Object.fromEntries(readFileSync(new URL("../../.env.local", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const m = env.DATABASE_URL.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const db = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await db.connect();

const jar = new Map();
const sb = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
  cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (l) => l.forEach(({ name, value }) => jar.set(name, value)) },
});
let falhas = 0, uid = null;
const ok = (n, c, d = "") => { if (!c) falhas++; console.log(`${c ? "PASSA" : "FALHA"} · ${n}${d ? " → " + d : ""}`); };
try {
  const email = `e2e.proxy.${Date.now()}@appdelyvery-teste.com`;
  const { data, error } = await sb.auth.signUp({ email, password: "E2e-" + Math.random().toString(36).slice(2) + "!9", options: { data: { role: "estabelecimento", nome: "E2E proxy" } } });
  if (error || !data.session) throw new Error(error?.message ?? "sem sessão");
  uid = data.user.id;
  await sb.from("profiles").insert({ id: uid, role: "estabelecimento", nome: "E2E proxy" });
  await sb.from("estabelecimentos").insert({ profile_id: uid, razao_social: "E2E proxy" });
  const cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const r = await fetch(`${BASE}/negocio/novo-pedido`, { headers: { cookie }, redirect: "manual" });
  ok("logado: /negocio/novo-pedido abre", r.status === 200, `${r.status} ${r.headers.get("location") ?? ""}`);
  const r2 = await fetch(`${BASE}/admin`, { headers: { cookie }, redirect: "manual" });
  ok("logado como loja: /admin devolve para a área da loja", r2.status === 307 && !/login/.test(r2.headers.get("location") ?? ""), `${r2.status} ${r2.headers.get("location")}`);
  const r3 = await fetch(`${BASE}/negocio/novo-pedido`, { redirect: "manual" });
  ok("sem sessão: volta ao /login", r3.status === 307 && /login/.test(r3.headers.get("location") ?? ""), `${r3.status}`);
} catch (e) { falhas++; console.log("FALHA · " + e.message); }
finally {
  if (uid) {
    await db.query("delete from consentimentos where profile_id = $1", [uid]).catch(() => {});
    await db.query("delete from estabelecimento_membros where profile_id = $1", [uid]).catch(() => {});
    await db.query("delete from estabelecimentos where profile_id = $1", [uid]);
    await db.query("delete from profiles where id = $1", [uid]);
    await db.query("delete from auth.users where id = $1", [uid]);
    const n = (await db.query("select count(*) n from auth.users where id = $1", [uid])).rows[0].n;
    console.log(`# limpeza: conta temporária apagada (${n === "0" ? "confirmado no banco" : "AINDA EXISTE"})`);
  }
  await db.end();
  console.log(`# ${falhas ? falhas + " FALHA(S)" : "TUDO PASSOU"}`);
}
