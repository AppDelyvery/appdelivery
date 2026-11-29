// Suíte da 0074 · rastreio público mínimo e com validade. Banco REAL, SEMPRE ROLLBACK.
//   node scripts/audit/ataques/onda2-rastreio.mjs --com-migration  → pré-voo   ·  sem flag → prova pós-aplicação
import { readFileSync } from "node:fs";
import pg from "pg";
const env = readFileSync(new URL("../../../.env.local", import.meta.url), "utf8");
const m = (env.match(/DATABASE_URL=(.+)/) || [])[1]?.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const c = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await c.connect();
let falhas = 0;
const ok = (n, cond, d = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${n}${d ? " → " + d : ""}`); };
try {
  await c.query("begin");
  if (process.env.PRE_MIG) await c.query(readFileSync(process.env.PRE_MIG, "utf8")); // roda a suíte sobre uma migration futura
  if (process.argv.includes("--com-migration")) {
    await c.query(readFileSync(new URL("../../../supabase/migrations/0074_onda2_rastreio_minimo.sql", import.meta.url), "utf8"));
    console.log("# 0074 aplicada DENTRO da transação\n");
  }
  const est = (await c.query("select id from estabelecimentos where ativo order by created_at limit 1")).rows[0];
  const ent = (await c.query("select id from entregadores where placa is not null order by created_at limit 1")).rows[0]
           ?? (await c.query("select id from entregadores order by created_at limit 1")).rows[0];
  const novo = async (status, entregueHa) => (await c.query(`insert into pedidos (estabelecimento_id, entregador_id, status, coleta_endereco, coleta_lat, coleta_lng,
      entrega_endereco, entrega_lat, entrega_lng, vehicle_type, distancia_km, preco_total, preco_entregador, preco_plataforma, entregue_at)
    values ($1,$2,$3,'a',-10.18,-48.33,'b',-10.2,-48.34,'moto',2,10,8,2, case when $4::int is null then null else now() - make_interval(hours => $4::int) end)
    returning id, tracking_token`, [est.id, ent.id, status, entregueHa])).rows[0];
  const andando = await novo("a_caminho_entrega", null), recente = await novo("entregue", 2), velho = await novo("entregue", 72);
  await c.query("update entregadores set placa = coalesce(placa, 'TST0A00') where id = $1", [ent.id]);
  await c.query("insert into rastreios (pedido_id, lat, lng) values ($1,-10.19,-48.335), ($2,-10.19,-48.335)", [andando.id, recente.id]);
  await c.query("set local role anon");
  const ler = async (t) => (await c.query("select * from get_rastreio_publico($1)", [t])).rows[0];
  const a = await ler(andando.tracking_token), r = await ler(recente.tracking_token), v = await ler(velho.tracking_token);
  ok("em andamento: mostra código, placa e GPS", !!a?.codigo_entrega && !!a?.entregador_placa && a?.lat != null);
  ok("em andamento: foto/assinatura fora do público", a && a.comprovante_foto === null && a.comprovante_assinatura === null);
  ok("entregue há 2 h: link abre (avaliação)", !!r && r.status === "entregue");
  ok("entregue há 2 h: sem código, sem placa, sem GPS", r && r.codigo_entrega === null && r.entregador_placa === null && r.lat === null);
  ok("entregue há 72 h: link expirou", !v);
  ok("token inventado: nada", !(await ler("00000000-0000-0000-0000-000000000000")));
} catch (e) { falhas++; console.log("FALHA · " + e.message); }
finally {
  await c.query("rollback"); await c.end();
  console.log(`\n# ROLLBACK feito · ${falhas ? falhas + " FALHA(S)" : "TUDO PASSOU"}`);
  process.exit(falhas ? 1 : 0);
}
