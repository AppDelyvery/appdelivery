import { createClient } from "@supabase/supabase-js";
import { fetchDirections } from "@/lib/mapbox";
import { geoDist } from "@/lib/rota";

// API DE INTEGRAÇÃO — POST /api/v1/pedidos
// O sistema do lojista (ex.: app/loja virtual) cria uma entrega que dispara o
// despacho automático. Autentica pela chave do estabelecimento.
//
// Header:  Authorization: Bearer appdly_live_xxx   (ou X-Api-Key: appdly_live_xxx)
// Body JSON: { coleta_endereco, coleta_lat, coleta_lng, entrega_endereco,
//   entrega_lat, entrega_lng, vehicle_type?, descricao?, valor_declarado?,
//   cliente_final_nome?, cliente_final_telefone?, bonus_chuva_esperado? }
// bonus_chuva_esperado (opcional, R$): o bônus chuva que o seu sistema mostrou (vem da cotação).
//   Se vier e o bônus vigente for outro, 409 sem criar nem cobrar (a resposta traz o bônus atual).
//   Se não vier, vale o bônus vigente no momento da criação (já informado na cotação e na resposta).

function lerChave(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return req.headers.get("x-api-key");
}

function erro(status: number, msg: string) {
  return Response.json({ ok: false, erro: msg }, { status });
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v));

export async function POST(req: Request) {
  const chave = lerChave(req);
  if (!chave) return erro(401, "Informe a chave de API (Authorization: Bearer …).");

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return erro(400, "Body JSON inválido.");
  }

  const obrig = ["coleta_endereco", "coleta_lat", "coleta_lng", "entrega_endereco", "entrega_lat", "entrega_lng"];
  for (const k of obrig) {
    if (body[k] === undefined || body[k] === null || body[k] === "") return erro(400, `Campo obrigatório ausente: ${k}.`);
  }

  let bonusEsperado: number | null = null;
  if (body.bonus_chuva_esperado !== undefined && body.bonus_chuva_esperado !== null) {
    const b = num(body.bonus_chuva_esperado);
    if (!Number.isFinite(b) || b < 0 || b > 1000) return erro(400, "bonus_chuva_esperado inválido (número em R$, ex.: 1.5).");
    bonusEsperado = Math.round(b * 100) / 100;
  }

  const cLng = num(body.coleta_lng), cLat = num(body.coleta_lat);
  const eLng = num(body.entrega_lng), eLat = num(body.entrega_lat);
  if ([cLng, cLat, eLng, eLat].some((n) => !Number.isFinite(n))) return erro(400, "Coordenadas inválidas.");

  // chave validada (e contada) ANTES de gastar Mapbox · 0077
  const sbPre = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "", process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "");
  const pre = await sbPre.rpc("checar_chave_api", { p_key: chave });
  if (pre.error) return (pre.error.message || "").includes("limite") ? erro(429, "Muitas requisições. Aguarde 1 minuto.") : erro(500, "Erro interno. Tente de novo em instantes.");
  if (pre.data !== true) return erro(401, "Chave de API inválida.");

  // distância/duração reais (Mapbox); fallback = linha reta
  const rota = await fetchDirections([cLng, cLat], [eLng, eLat]);
  const distancia_km = rota ? rota.distKm : +(geoDist([cLng, cLat], [eLng, eLat]) / 1000).toFixed(2);
  const duracao_min = rota ? rota.durMin : Math.max(1, Math.round((distancia_km / 25) * 60));

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return erro(500, "Backend não configurado.");
  const sb = createClient(url, anon);

  const dados = {
    coleta_endereco: body.coleta_endereco,
    coleta_lat: cLat, coleta_lng: cLng,
    entrega_endereco: body.entrega_endereco,
    entrega_lat: eLat, entrega_lng: eLng,
    vehicle_type: body.vehicle_type ?? "moto",
    descricao: body.descricao ?? null,
    valor_declarado: body.valor_declarado ?? null,
    cliente_final_nome: body.cliente_final_nome ?? null,
    cliente_final_telefone: body.cliente_final_telefone ?? null,
    retornar: body.retornar === true,
    distancia_km, duracao_min,
    ...(bonusEsperado !== null ? { bonus_chuva_esperado: bonusEsperado } : {}),
  };

  const { data, error } = await sb.rpc("criar_pedido_via_api", { p_key: chave, p_dados: dados });
  if (error) {
    const m = error.message || "";
    if (m.includes("chave invalida")) return erro(401, "Chave de API inválida ou revogada.");
    if (m.includes("suspenso")) return erro(403, "Estabelecimento suspenso.");
    if (m.includes("grandes")) return erro(413, "Dados grandes demais.");
    if (m.includes("limite")) return erro(429, "Muitas requisições. Aguarde 1 minuto.");
    const mudou = m.match(/bonus-mudou:(\d+(?:\.\d+)?)/);
    if (mudou) {
      const atual = Number(mudou[1]);
      return Response.json({ ok: false, erro: `O bônus chuva mudou para R$ ${atual.toFixed(2)}. Cote de novo e confirme.`,
        codigo: "bonus-mudou", bonus_chuva: atual }, { status: 409 });
    }
    console.error("[api/v1]", error.code, error.message);
    return erro(500, "Erro interno. Tente de novo em instantes.");
  }

  const r = data as { pedido_id: string; tracking_token: string; preco_total: number; bonus_chuva?: number; vehicle_type: string };
  const origem = new URL(req.url).origin;
  return Response.json({
    ok: true,
    pedido_id: r.pedido_id,
    tracking_token: r.tracking_token,
    rastreio_url: `${origem}/rastreio/${r.tracking_token}`,
    veiculo: r.vehicle_type,
    preco_total: r.preco_total,
    bonus_chuva: Number(r.bonus_chuva ?? 0), // já incluso no preco_total (0087)
    distancia_km,
  }, { status: 201 });
}
