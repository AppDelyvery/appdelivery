// Mantém o GPS do entregador do demo "fresco" no banco a cada 60s, pra o filtro de
// frescor (3min) não derrubá-lo do despacho quando o app não envia GPS (tela apagada).
// Band-aid de apresentação — NÃO mexe na lógica de despacho. Uso: node scripts/keep-fresh.mjs [min=124] [email]
import { readFileSync } from "node:fs";
import pg from "pg";

const MIN = Number(process.argv[2] || 124);
const EMAIL = process.argv[3] || "sim.ent.1@gmail.com";
const FIM = Date.now() + MIN * 60000;

const env = Object.fromEntries(
  readFileSync(new URL("../.env.local", import.meta.url), "utf8")
    .split(/\r?\n/).filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
);
const m = env.DATABASE_URL.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await c.connect();
console.log(`keep-fresh de ${EMAIL} por ${MIN} min`);
while (Date.now() < FIM) {
  try {
    await c.query(
      `update entregadores set ultima_posicao_at = now() where profile_id = (select id from auth.users where email=$1)`,
      [EMAIL],
    );
    console.log(`[${new Date().toISOString().slice(11, 19)}] GPS renovado`);
  } catch (e) { console.log("erro:", e.message); }
  await sleep(60000);
}
console.log("keep-fresh encerrado");
await c.end();
