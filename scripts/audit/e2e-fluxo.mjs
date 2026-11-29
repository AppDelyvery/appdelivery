// E2E do fluxo real (loja → entregador → cliente) pela API pública, como o app faz: supabase-js + anon key + cadastro de contas temporárias.
// Roda em PRODUÇÃO: cria 2 contas de teste pelo cadastro público + 1 pedido; no fim apaga SÓ o que criou.
//   node scripts/audit/e2e-fluxo.mjs
import { readFileSync } from "node:fs";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { cpfFalso } from "../doc-falso.mjs";

const env = Object.fromEntries(readFileSync(new URL("../../.env.local", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const m = env.DATABASE_URL.match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^:/]+):(\d+)\/(.+)$/);
const db = new pg.Client({ user: m[1], password: m[2], host: m[3], port: +m[4], database: m[5], ssl: { rejectUnauthorized: false } });
await db.connect();
const novo = () => createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const SENHA = "E2e-" + Math.random().toString(36).slice(2) + "!9";
const TS = Date.now();

let falhas = 0;
const ok = (nome, cond, det = "") => { if (!cond) falhas++; console.log(`${cond ? "PASSA" : "FALHA"} · ${nome}${det ? " → " + det : ""}`); };
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// apaga uma linha e tudo que aponta para ela (só o que este teste criou)
async function apagar(tabela, col, valor, prof = 0) {
  if (prof > 6) return;
  const fks = (await db.query(`select conrelid::regclass::text t, a.attname c, af.attname cref from pg_constraint k
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
    join pg_attribute af on af.attrelid = k.confrelid and af.attnum = k.confkey[1]
    where k.confrelid = $1::regclass and k.contype = 'f'`, [tabela])).rows;
  const linhas = (await db.query(`select * from ${tabela} where ${col} = $1`, [valor])).rows;
  for (const l of linhas) for (const f of fks) if (l[f.cref] != null) await apagar(f.t, f.c, l[f.cref], prof + 1);
  await db.query(`delete from ${tabela} where ${col} = $1`, [valor]);
}

const loja = novo(), ent = novo(), cli = novo();
const criados = [];
let pid = null;
try {
  // cadastro igual ao app (components/auth/Cadastro*.tsx)
  for (const [sb, papel] of [[loja, "estabelecimento"], [ent, "entregador"]]) {
    const email = `e2e.${papel}.${TS}@appdelyvery-teste.com`;
    const { data: su, error } = await sb.auth.signUp({ email, password: SENHA, options: { data: { role: papel, nome: "E2E " + papel } } });
    ok(`cadastro ${papel} (signUp)`, !error && !!su.session, error?.message ?? (su.session ? "" : "sem sessão"));
    if (error || !su.session) throw new Error("login");
    criados.push(su.user.id);
    const e2 = await sb.from("profiles").insert({ id: su.user.id, role: papel, nome: "E2E " + papel });
    const e3 = papel === "entregador"
      ? await sb.from("entregadores").insert({ profile_id: su.user.id, nome: "E2E entregador", cpf: cpfFalso(), vehicle_type: "moto" })
      : await sb.from("estabelecimentos").insert({ profile_id: su.user.id, razao_social: "E2E Loja Teste", lat: -10.184, lng: -48.3336 });
    ok(`cadastro ${papel} grava perfil`, !e2.error && !e3.error, e2.error?.message ?? e3.error?.message);
  }
  const { data: estId } = await loja.rpc("estab_do_usuario");
  const { data: eu } = await ent.from("entregadores").select("id,status,saldo").single();
  ok("entregador nasce em 'cadastro' (guard)", eu?.status === "cadastro", eu?.status);
  // papel do admin: aprovar entregador e a loja recarregar saldo (feito como sistema, como o painel/Asaas fariam)
  await db.query("update entregadores set status = 'aprovado' where id = $1", [eu.id]);
  await db.query("update estabelecimentos set saldo_carteira = 200 where id = $1", [estId]);

  // entregador fica online perto da coleta
  const C = { lat: -10.1840, lng: -48.3336 }, E = { lat: -10.2000, lng: -48.3400 };
  const disp = await ent.rpc("definir_disponibilidade", { p_online: true, p_lng: C.lng, p_lat: C.lat });
  ok("entregador fica online (RPC)", !disp.error, disp.error?.message);

  // loja cria o pedido igual ao actions/criarPedido.ts (insert pelo client do usuário)
  const ins = await loja.from("pedidos").insert({
    estabelecimento_id: estId, coleta_endereco: "E2E coleta", coleta_lat: C.lat, coleta_lng: C.lng,
    entrega_endereco: "E2E entrega", entrega_lat: E.lat, entrega_lng: E.lng, cliente_final_nome: "Teste E2E",
    vehicle_type: "moto", distancia_km: 2.2, paradas_extras: 0, minutos_espera: 0,
    preco_total: 1, preco_entregador: 1, preco_plataforma: 0, status: "buscando", descricao: "teste automatizado E2E",
  }).select("id").single();
  ok("loja cria pedido (criarPedido)", !ins.error, ins.error?.message);
  if (ins.error) throw new Error("insert");
  pid = ins.data.id;
  const { data: p } = await loja.from("pedidos").select("id,status,preco_total,preco_entregador,tracking_token").eq("id", pid).single();
  const { data: cot } = await loja.rpc("preco_por_config", { p_veh: "moto", p_dist: 2.2, p_paradas: 0, p_espera_min: 0 });
  ok("read-after-write: pedido existe em 'buscando'", p?.status === "buscando", p?.status);
  ok("preço gravado = tabela do banco (o R$1 forjado foi ignorado)", +p.preco_total === +cot.total && +p.preco_total > 1, `R$ ${p.preco_total}`);

  // loja escuta o status ao vivo (lib/realtime.ts)
  const vistos = [];
  const ch = loja.channel(`status:${pid}`).on("postgres_changes",
    { event: "UPDATE", schema: "public", table: "pedidos", filter: `id=eq.${pid}` },
    (pl) => { if (pl.new?.status) vistos.push(pl.new.status); });
  await new Promise((r) => ch.subscribe((s) => s === "SUBSCRIBED" && r()));
  await espera(1500);

  // entregador: oferta pelo despacho (cron 15 s) ou aceite direto
  let aceito = false;
  for (let i = 0; i < 8 && !aceito; i++) {
    const { data: of } = await ent.rpc("minha_oferta_atual");
    const o = Array.isArray(of) ? of[0] : of;
    if (o?.pedido_id === pid || o?.id) {
      const r = await ent.rpc("aceitar_oferta", { p_oferta_id: o.oferta_id ?? o.id });
      aceito = !r.error; console.log(`  · oferta recebida, aceite: ${JSON.stringify(r.data ?? r.error?.message)}`);
    } else await espera(5000);
  }
  if (!aceito) {
    const r = await ent.rpc("aceitar_corrida", { p_pedido_id: pid });
    console.log(`  · sem oferta em 40 s, aceite direto: ${JSON.stringify(r.data ?? r.error?.message)}`);
  }
  const { data: p2 } = await ent.from("pedidos").select("id,status,entregador_id,tracking_token,preco_entregador").eq("id", pid).single();
  ok("entregador aceitou e lê a corrida", p2?.status === "aceito" && p2?.entregador_id === eu.id, p2?.status);
  const cod = await ent.from("pedidos").select("codigo_entrega").eq("id", pid);
  ok("entregador NÃO lê o código", !!cod.error, cod.error?.message ?? "leu!");

  // GPS ao vivo: canal privado pedido:{token} (0075 + lib/realtime.ts)
  {
    const topic = `pedido:${p2.tracking_token}`;
    const atk = novo();
    const abrir = (cl, privado) => new Promise((res) => {
      const got = [];
      const ch = cl.channel(topic, { config: { private: privado, broadcast: { self: false } } })
        .on("broadcast", { event: "pos" }, (msg) => got.push(msg.payload));
      const t = setTimeout(() => res({ ch, got, st: "sem-resposta" }), 12000);
      ch.subscribe((st) => { if (st !== "CLOSED") { clearTimeout(t); res({ ch, got, st }); } });
    });
    const espera = (ms) => new Promise((r) => setTimeout(r, ms));
    const cE = await abrir(ent, true), cL = await abrir(loja, true), cC = await abrir(cli, true), cA = await abrir(atk, false);
    ok("entregador, loja e cliente entram no canal privado", [cE, cL, cC].every((x) => x.st === "SUBSCRIBED"), [cE, cL, cC].map((x) => x.st).join(","));
    await cE.ch.send({ type: "broadcast", event: "pos", payload: { lng: -48.3301, lat: -10.1801, de: "entregador" } });
    await espera(2500);
    ok("posição do entregador chega na loja e no cliente", cL.got.some((p) => p.de === "entregador") && cC.got.some((p) => p.de === "entregador"), `loja ${cL.got.length} · cliente ${cC.got.length}`);
    ok("canal público do mesmo tópico não escuta o GPS", !cA.got.some((p) => p.de === "entregador"), `atacante ouviu ${cA.got.length}`);
    await cC.ch.send({ type: "broadcast", event: "pos", payload: { lng: 0, lat: 0, de: "cliente-forjado" } });
    await cA.ch.send({ type: "broadcast", event: "pos", payload: { lng: 0, lat: 0, de: "publico-forjado" } });
    await espera(2500);
    ok("posição forjada (cliente no privado / atacante no público) não chega na loja", !cL.got.some((p) => /forjado/.test(p.de)), cL.got.map((p) => p.de).join(","));
    for (const cl of [ent, loja, cli, atk]) await cl.removeAllChannels();
  }

  // foto da coleta pela Storage API, como lib/entrega.ts (bucket privado desde a 0073)
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const path = `${pid}/coleta-${Date.now()}.png`;
  const upE = await ent.storage.from("comprovantes").upload(path, png, { upsert: false, contentType: "image/png" });
  ok("entregador sobe a foto da coleta (Storage API)", !upE.error, upE.error?.message);
  const upL = await loja.storage.from("comprovantes").upload(`${pid}/forjada.png`, png, { contentType: "image/png" });
  ok("loja NÃO consegue subir comprovante", !!upL.error, upL.error?.message ?? "subiu!");
  const fotoUrl = ent.storage.from("comprovantes").getPublicUrl(path).data.publicUrl;
  const pub = await fetch(fotoUrl);
  ok("URL pública não abre a foto (bucket privado)", pub.status >= 400, `HTTP ${pub.status}`);
  const assin = await loja.storage.from("comprovantes").createSignedUrl(path, 60);
  const viu = assin.data?.signedUrl ? (await fetch(assin.data.signedUrl)).status : 0;
  ok("loja do pedido abre a foto por URL assinada", viu === 200, `HTTP ${viu}`);

  const col = await ent.rpc("registrar_coleta", { p_pedido_id: pid, p_foto_url: fotoUrl });
  ok("registrar coleta", col.data === "ok", JSON.stringify(col.data ?? col.error?.message));
  const errado = await ent.rpc("registrar_entrega", { p_pedido_id: pid, p_foto_url: "", p_assinatura_url: "", p_codigo: "0000" });
  ok("código errado recusado", errado.data === "codigo-invalido", JSON.stringify(errado.data ?? errado.error?.message));

  // cliente final abre o rastreio (sem login) e vê o código
  const { data: ras } = await cli.rpc("get_rastreio_publico", { p_token: p.tracking_token });
  const r0 = Array.isArray(ras) ? ras[0] : ras;
  const codigo = r0 && Object.entries(r0).find(([k]) => k.includes("codigo"))?.[1];
  ok("rastreio público abre e mostra o código ao cliente", !!codigo, codigo ? "código visível" : JSON.stringify(Object.keys(r0 ?? {})));
  const ent2 = await ent.rpc("registrar_entrega", { p_pedido_id: pid, p_foto_url: "", p_assinatura_url: "", p_codigo: String(codigo) });
  ok("entrega com código certo", ent2.data === "ok", JSON.stringify(ent2.data ?? ent2.error?.message));
  const replay = await ent.rpc("registrar_entrega", { p_pedido_id: pid, p_foto_url: "", p_assinatura_url: "", p_codigo: String(codigo) });
  ok("replay da entrega recusado", replay.data !== "ok", JSON.stringify(replay.data ?? replay.error?.message));
  const fimGps = await new Promise((res) => {
    const ch = novo().channel(`pedido:${p2.tracking_token}`, { config: { private: true } });
    const t = setTimeout(() => res("sem-resposta"), 12000);
    ch.subscribe((st) => { if (st !== "CLOSED") { clearTimeout(t); res(st); } });
  });
  ok("corrida entregue: link não entra mais no canal do GPS", fimGps !== "SUBSCRIBED", fimGps);

  await espera(3000);
  // pedidos não está na publicação supabase_realtime (nunca esteve): a tela vive do polling de 5 s. Vira teste duro na Onda 2.
  console.log(`AVISO · realtime postgres_changes → ${vistos.join(" → ") || "nenhum evento (tabela fora da publicação; tela usa polling 5 s)"}`);
  await loja.removeChannel(ch);

  const fin = (await db.query(`select (select saldo from entregadores where id = $2) saldo,
      (select count(*) from pagamentos where pedido_id = $1 and metodo = 'carteira') pags,
      (select cobranca_ativa from config where id = 1) cob`, [pid, eu.id])).rows[0];
  const credito = +fin.saldo - +eu.saldo;
  ok("entregador recebeu UMA vez", fin.cob ? +fin.pags === 1 && Math.abs(credito - +p.preco_entregador) < 0.01 : +fin.pags === 0,
    `crédito R$ ${credito.toFixed(2)} · pagamentos ${fin.pags} · cobrança ${fin.cob ? "ligada" : "desligada"}`);
  const gan = await ent.from("pedidos").select("preco_entregador,status,entregue_at").eq("id", pid);
  ok("tela Ganhos lê a corrida entregue", !gan.error && gan.data?.[0]?.status === "entregue", gan.error?.message);
} catch (e) {
  if (e.message !== "login" && e.message !== "insert") { falhas++; console.log(`FALHA · o teste parou: ${e.message}`); }
} finally {
  // limpeza: só o que este teste criou
  if (pid) {
    const fotos = (await db.query("select name from storage.objects where bucket_id = 'comprovantes' and name like $1", [`${pid}/%`])).rows;
    // sem service_role não há delete pela Storage API; apaga a linha (o arquivo de 70 bytes fica órfão no S3)
    await db.query("begin");
    await db.query("set local storage.allow_delete_query = 'true'");
    await db.query("delete from storage.objects where bucket_id = 'comprovantes' and name like $1", [`${pid}/%`]);
    await db.query("commit");
    console.log(`  · ${fotos.length} foto(s) de teste removidas do storage`);
    await apagar("pedidos", "id", pid);
  }
  for (const uid of criados) {
    for (const [t, c] of [["entregadores", "profile_id"], ["estabelecimentos", "profile_id"], ["profiles", "id"]]) await apagar(t, c, uid);
    await apagar("auth.users", "id", uid);
  }
  const sobra = (await db.query("select (select count(*) from auth.users where email like $1) u, (select count(*) from pedidos where id = $2) p",
    [`e2e.%.${TS}@%`, pid])).rows[0];
  console.log(`
# limpeza: ${criados.length} contas e o pedido apagados · sobrou no banco: ${sobra.u} contas, ${sobra.p} pedido`);
  await db.end();
  console.log(`# ${falhas === 0 ? "TUDO PASSOU" : falhas + " FALHA(S)"}`);
  process.exit(falhas ? 1 : 0);
}
