// Suíte da 0077 · limite de requisições no banco. Banco REAL, SEMPRE ROLLBACK (now() é fixo na transação,
// então todas as chamadas caem na mesma janela de 60 s).
//   node scripts/audit/ataques/onda2-ratelimit.mjs --com-migration  → pré-voo   ·  sem flag → prova pós-aplicação
import { readFileSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d ? " → " + d : ""}`); };
// roda N vezes; devolve quantas passaram e a 1ª mensagem de erro
async function rajada(sql, params, n) {
  let passou = 0, erro = null;
  for (let i = 0; i < n; i++) {
    await c.query("savepoint s");
    try { await c.query(sql, params); passou++; await c.query("release savepoint s"); }
    catch (e) { erro ??= e.message; await c.query("rollback to savepoint s"); }
  }
  return { passou, erro };
}
try {
  await c.query("begin");
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  if (process.argv.includes("--com-migration")) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0077_onda2_rate_limit.sql", import.meta.url), "utf8"));
    console.log("# 0077 aplicada DENTRO da transação\n");
  }
  const est = (await c.query("select id from estabelecimentos where ativo order by created_at limit 1")).rows[0];
  const ped = (await c.query(`insert into pedidos (estabelecimento_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma)
    values ($1,'buscando','a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,10,8,2) returning id, tracking_token`, [est.id])).rows[0];
  const chave = "appdly_live_teste_rl_" + Date.now();
  await c.query("insert into chaves_api (estabelecimento_id, key_hash, prefixo, nome) values ($1, hash_chave($2), 'appdly_live_tes', 'teste rl')", [est.id, chave]);
  await c.query("set local role anon");

  const tk = ped.tracking_token;
  const ras = await rajada("select * from get_rastreio_publico($1)", [tk], 121);
  ok("rastreio: 120 leituras por minuto passam", ras.passou === 120 || ras.passou === 121, `${ras.passou}`);
  ok("rastreio: a 121ª é barrada", ras.passou === 120 && /limite/.test(ras.erro ?? ""), ras.erro ?? "passou tudo");
  const outro = await rajada("select * from get_rastreio_publico($1)", ["00000000-0000-0000-0000-000000000001"], 1);
  ok("rastreio: o limite é por link (outro link segue livre)", outro.passou === 1, outro.erro ?? "");

  const av = await rajada("select avaliar_por_token($1, 9, null)", [tk], 6);
  ok("avaliação: 6ª tentativa no minuto é barrada", av.passou === 5 && /limite/.test(av.erro ?? ""), `${av.passou} · ${av.erro}`);
  const msg = await rajada("select enviar_mensagem_rastreio($1, 'oi')", [tk], 11);
  ok("chat: 11ª mensagem no minuto é barrada", msg.passou === 10 && /limite/.test(msg.erro ?? ""), `${msg.passou} · ${msg.erro}`);

  const st = await rajada("select status_via_api($1, $2)", [chave, ped.id], 121);
  ok("API status: 120/min passam e a 121ª é barrada", st.passou === 120 && /limite/.test(st.erro ?? ""), `${st.passou} · ${st.erro}`);
  const pre1 = (await c.query("select checar_chave_api($1) v", [chave])).rows[0]?.v;
  const pre2 = (await c.query("select checar_chave_api($1) v", ["appdly_live_inventada"])).rows[0]?.v;
  ok("pré-checagem: chave válida true, inventada false (antes do Mapbox)", pre1 === true && pre2 === false, `${pre1}/${pre2}`);
  const grande = await rajada("select criar_pedido_via_api($1, $2::jsonb)", [chave, JSON.stringify({ descricao: "x".repeat(40000) })], 1);
  ok("API pedido: payload gigante recusado", grande.passou === 0 && /grandes/.test(grande.erro ?? ""), grande.erro ?? "aceitou");

  const direto = await rajada("select rl_consumir('ras:x', 999999, 60)", [], 1);
  ok("anônimo não chama o contador direto", direto.passou === 0, direto.erro ?? "chamou!");
  const tabela = await rajada("delete from rate_limit", [], 1);
  ok("anônimo não apaga o contador", tabela.passou === 0, tabela.erro ?? "apagou!");
} catch (e) { falhas++; console.log("FALHA · " + e.message); }
finally {
  await c.query("rollback"); await c.end();
  console.log(`\n# ROLLBACK feito · ${falhas ? falhas + " FALHA(S)" : "TUDO PASSOU"}`);
  process.exit(falhas ? 1 : 0);
}
