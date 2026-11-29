// Suíte de ataque da Onda 2 · storage de comprovantes. Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda2.mjs --com-migration   → aplica a 0073 dentro da transação (pré-voo)
//   node scripts/audit/ataques/onda2.mjs                   → prova pós-aplicação
// O upload do Storage API é um INSERT em storage.objects com o JWT do usuário; aqui o mesmo INSERT roda com o mesmo role/claims.
import { readFileSync } from "node:fs";
import pg from "pg";

const comMigration = process.argv.includes("--com-migration");
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
const one = async (q, p) => (await c.query(q, p)).rows[0] ?? {};

let falhas = 0;
const ids = {};
async function caso(nome, como, sql, espera) {
  await c.query("savepoint t");
  let res, erro;
  try {
    if (como !== "postgres") {
      const claims = como === "anon" ? { role: "anon" } : { sub: ids[como], role: "authenticated", aal: process.env.ADMIN_AAL1 ? "aal1" : "aal2" };
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [claims.sub ?? ""]);
      await c.query(`set local role ${como === "anon" ? "anon" : "authenticated"}`);
    }
    res = await c.query(sql);
    if (Array.isArray(res)) res = res[res.length - 1];
  } catch (e) { erro = e; }
  await c.query("rollback to savepoint t");
  const n = res?.rowCount ?? 0;
  const passou = espera === "bloqueia" ? !!erro : espera === "vazio" ? !erro && n === 0 : espera === "nada" ? !!erro || n === 0 : !erro && n >= 1;
  if (!passou) falhas++;
  console.log(`${passou ? "PASSA" : "FALHA"} · ${nome} [${como}] → esperado ${espera}, veio ${erro ? `erro ${erro.code}: ${erro.message.slice(0, 70)}` : `${n} linha(s)`}`);
}

try {
  await c.query("begin");
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  if (comMigration) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0073_onda2_comprovantes_privados.sql", import.meta.url), "utf8"));
    console.log("# 0073 aplicada DENTRO da transação (vai ser desfeita)\n");
  }
  // fixture: loja, entregador da corrida, outro entregador, um pedido aceito e um entregue
  const est = await one(`select e.id, e.profile_id from estabelecimentos e where e.profile_id is not null and e.ativo
    and not exists (select 1 from entregadores x where x.profile_id = e.profile_id) order by e.created_at limit 1`);
  const ents = (await c.query(`select en.id, en.profile_id from entregadores en where en.profile_id is not null
    and not exists (select 1 from estabelecimentos x where x.profile_id = en.profile_id) order by en.created_at limit 2`)).rows;
  ids.lojista = est.profile_id; ids.entregador = ents[0].profile_id; ids.outro = ents[1].profile_id;
  const novoPedido = async (status) => (await one(`insert into pedidos (estabelecimento_id, entregador_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1, $2, $3, 'a', -10.18, -48.33, 'b', -10.2, -48.34, 'moto', 2, 10, 8, 2) returning id`, [est.id, ents[0].id, status])).id;
  const pAce = await novoPedido("aceito"), pEnt = await novoPedido("entregue");
  const up = (pasta, nome = "coleta-1.jpg") => `insert into storage.objects (bucket_id, name, owner, metadata)
    values ('comprovantes', '${pasta}/${nome}', auth.uid(), '{"mimetype":"image/jpeg","size":1000}')`;
  await c.query(`insert into storage.objects (bucket_id, name, metadata) values ('comprovantes', '${pAce}/fixture.jpg', '{}')`);
  console.log("# fixture pronta\n");

  console.log("── bucket");
  await caso("bucket comprovantes é privado e tem limite", "postgres",
    `select 1 from storage.buckets where id = 'comprovantes' and not public and file_size_limit = 5242880`, "ok");

  console.log("── upload (ataques)");
  await caso("anon sobe arquivo", "anon", up(pAce), "bloqueia");
  await caso("lojista sobe na pasta do pedido", "lojista", up(pAce), "bloqueia");
  await caso("outro entregador sobe na pasta da corrida alheia", "outro", up(pAce), "bloqueia");
  await caso("entregador sobe fora de pasta de pedido", "entregador", up("qualquer-coisa"), "bloqueia");
  await caso("entregador sobe na raiz do bucket", "entregador", `insert into storage.objects (bucket_id, name, owner) values ('comprovantes', 'x.jpg', auth.uid())`, "bloqueia");
  await caso("entregador sobe em corrida já entregue", "entregador", up(pEnt), "bloqueia");

  console.log("── leitura (ataques)");
  await caso("anon lista comprovantes", "anon", `select 1 from storage.objects where bucket_id = 'comprovantes'`, "vazio");
  await caso("outro entregador lê comprovante alheio", "outro", `select 1 from storage.objects where bucket_id = 'comprovantes' and name like '${pAce}/%'`, "vazio");

  console.log("── URL gravada no comprovante");
  await caso("URL de fora vira null", "postgres",
    `insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta', 'https://evil.example/x.jpg') returning foto_url`, "ok");
  await caso("…e confere que ficou null", "postgres",
    `with i as (insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta', 'https://evil.example/x.jpg') returning foto_url)
     select 1 from i where foto_url is not null`, "vazio");
  await caso("URL do storage mas de OUTRO pedido vira null", "postgres",
    `with i as (insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta',
       'https://cqmxjzrukbagvkznrunt.supabase.co/storage/v1/object/public/comprovantes/${pEnt}/a.jpg') returning foto_url)
     select 1 from i where foto_url is not null`, "vazio");
  await caso("path traversal vira null", "postgres",
    `with i as (insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta',
       'https://cqmxjzrukbagvkznrunt.supabase.co/storage/v1/object/public/comprovantes/${pAce}/../${pEnt}/a.jpg') returning foto_url)
     select 1 from i where foto_url is not null`, "vazio");

  console.log("── fluxo legítimo");
  await caso("entregador da corrida sobe a foto", "entregador", up(pAce), "ok");
  await caso("entregador da corrida lê o comprovante", "entregador", `select 1 from storage.objects where bucket_id = 'comprovantes' and name like '${pAce}/%'`, "ok");
  await caso("loja do pedido lê o comprovante", "lojista", `select 1 from storage.objects where bucket_id = 'comprovantes' and name like '${pAce}/%'`, "ok");
  await caso("URL certa do próprio pedido é mantida", "postgres",
    `with i as (insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta',
       'https://cqmxjzrukbagvkznrunt.supabase.co/storage/v1/object/public/comprovantes/${pAce}/coleta-1.jpg') returning foto_url)
     select 1 from i where foto_url is not null`, "ok");
  await caso("comprovante sem foto (lenient do demo) continua valendo", "postgres",
    `insert into comprovantes (pedido_id, tipo, foto_url) values ('${pAce}', 'coleta', '') returning id`, "ok");
} finally {
  await c.query("rollback");
  await c.end();
  console.log(`\n# ROLLBACK feito · ${falhas === 0 ? "TUDO PASSOU" : falhas + " FALHA(S)"}`);
  process.exit(falhas ? 1 : 0);
}
