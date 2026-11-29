// Prova de que o Supabase Auth EXIGE o captcha (Turnstile) no login.
// Faz 1 tentativa de login SEM captchaToken com um e-mail que não existe (não cria nada, não loga ninguém).
//   captcha ligado no painel  → erro "captcha_failed"      → PASSA
//   captcha desligado         → erro "invalid_credentials" → FALHA (robô tenta senha à vontade)
// Uso: node scripts/audit/captcha-auth.mjs
import { readFileSync } from "node:fs";
const env = readFileSync(new URL("../../.env.local", import.meta.url), "utf8");
const pega = (k) => (env.match(new RegExp(`^${k}=(.+)$`, "m")) || [])[1]?.trim();
const url = pega("NEXT_PUBLIC_SUPABASE_URL");
const anon = pega("NEXT_PUBLIC_SUPABASE_ANON_KEY");
if (!url || !anon) { console.error("faltam NEXT_PUBLIC_SUPABASE_URL / ANON_KEY no .env.local"); process.exit(1); }

const r = await fetch(`${url}/auth/v1/token?grant_type=password`, {
  method: "POST",
  headers: { apikey: anon, "content-type": "application/json" },
  body: JSON.stringify({ email: `nao-existe-${Date.now()}@exemplo.invalid`, password: "x-sem-captcha" }),
});
const j = await r.json().catch(() => ({}));
const codigo = j.error_code ?? j.code ?? j.error ?? "?";
const exige = /captcha/i.test(`${codigo} ${j.msg ?? j.message ?? j.error_description ?? ""}`);
console.log(`${exige ? "PASSA" : "FALHA"} · login sem captcha → HTTP ${r.status} ${codigo}`);
process.exit(exige ? 0 : 1);
