// Prova do MFA do admin (0076) pela API pública do Supabase Auth. Cria 1 conta temporária, vira admin
// só durante o teste (como postgres), cadastra TOTP, e apaga tudo no fim.   node scripts/audit/mfa-admin.mjs
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
const BASE = process.argv[2]; // opcional: testa também a tela (gate do /admin) contra esse servidor

const env = Object.fromEntries(readFileSync(new URL("../../.env.local", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const m = env.DATABASE_URL.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const db = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await db.connect();
const novo = () => createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } });

function totp(secret) {
  const al = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) bits += al.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac("sha1", key).update(ctr).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}

let falhas = 0, uid = null;
const ok = (n, c, d = "") => { if (!c) falhas++; console.log(`${c ? "PASSA" : "FALHA"} · ${n}${d ? " → " + d : ""}`); };
const ehAdmin = async (cl) => (await cl.rpc("is_admin")).data === true;
try {
  const email = `e2e.mfa.${Date.now()}@appdelyvery-teste.com`, senha = "E2e-" + Math.random().toString(36).slice(2) + "!9";
  const a = novo();
  const su = await a.auth.signUp({ email, password: senha, options: { data: { role: "admin", nome: "E2E mfa" } } });
  if (su.error || !su.data.session) throw new Error(su.error?.message ?? "sem sessão");
  uid = su.data.user.id;
  await db.query("insert into profiles (id, role, nome) values ($1, 'admin', 'E2E mfa') on conflict (id) do update set role = 'admin'", [uid]);
  ok("0079: admin sem o código cadastrado NÃO é admin no banco", !(await ehAdmin(a)));
  if (BASE) {
    const jar0 = new Map();
    const c0 = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
      cookies: { getAll: () => [...jar0].map(([name, value]) => ({ name, value })), setAll: (l) => l.forEach(({ name, value }) => jar0.set(name, value)) },
    });
    await c0.auth.signInWithPassword({ email, password: senha });
    const r0 = await fetch(`${BASE}/admin/financeiro`, { headers: { cookie: [...jar0].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ") }, redirect: "manual" });
    const h0 = await r0.text();
    ok("tela: sem código cadastrado, /admin/financeiro só mostra o cadastro da 2ª etapa", r0.status === 200 && h0.includes("Segurança da conta") && h0.includes("Verificação em 2 etapas"), `${r0.status}`);
  }

  const en = await a.auth.mfa.enroll({ factorType: "totp", friendlyName: "teste" });
  if (en.error) throw new Error("enroll: " + en.error.message);
  ok("cadastro do TOTP devolve QR", !!en.data.totp?.qr_code);
  const v = await a.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: totp(en.data.totp.secret) });
  ok("código do app autenticador confirma o cadastro", !v.error, v.error?.message);
  ok("sessão aal2 é admin", await ehAdmin(a));

  const b = novo();
  await b.auth.signInWithPassword({ email, password: senha });
  const aal = (await b.auth.mfa.getAuthenticatorAssuranceLevel()).data;
  ok("login só com senha fica em aal1 e pede a 2ª etapa", aal?.currentLevel === "aal1" && aal?.nextLevel === "aal2", `${aal?.currentLevel}→${aal?.nextLevel}`);
  ok("só com senha NÃO é admin no banco", !(await ehAdmin(b)));
  const errado = await b.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: "000000" });
  ok("código errado recusado", !!errado.error, errado.error?.message ?? "aceitou!");
  const certo = await b.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: totp(en.data.totp.secret) });
  ok("com o código certo volta a ser admin", !certo.error && (await ehAdmin(b)), certo.error?.message);

  if (BASE) {
    const jar = new Map();
    const c = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
      cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (l) => l.forEach(({ name, value }) => jar.set(name, value)) },
    });
    await c.auth.signInWithPassword({ email, password: senha });
    const cookie = () => [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const r1 = await fetch(`${BASE}/admin`, { headers: { cookie: cookie() }, redirect: "manual" });
    ok("tela: só com senha, /admin manda para /verificar", r1.status === 307 && /\/verificar/.test(r1.headers.get("location") ?? ""), `${r1.status} ${r1.headers.get("location")}`);
    await c.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: totp(en.data.totp.secret) });
    const r2 = await fetch(`${BASE}/admin`, { headers: { cookie: cookie() }, redirect: "manual" });
    ok("tela: com o código, /admin abre", r2.status === 200, `${r2.status} ${r2.headers.get("location") ?? ""}`);
    const r3 = await fetch(`${BASE}/verificar`, { headers: { cookie: cookie() }, redirect: "manual" });
    ok("tela: /verificar carrega", r3.status === 200, `${r3.status}`);
  }
} catch (e) { falhas++; console.log("FALHA · " + e.message); }
finally {
  if (uid) {
    await db.query("delete from consentimentos where profile_id = $1", [uid]).catch(() => {});
    await db.query("delete from profiles where id = $1", [uid]);
    await db.query("delete from auth.users where id = $1", [uid]);
    const n = (await db.query("select (select count(*) from auth.users where id = $1) + (select count(*) from auth.mfa_factors where user_id = $1) n", [uid])).rows[0].n;
    console.log(`# limpeza: conta e fator apagados (${n === "0" ? "confirmado no banco" : "SOBROU " + n}) `);
  }
  await db.end();
  console.log(`# ${falhas ? falhas + " FALHA(S)" : "TUDO PASSOU"}`);
}
