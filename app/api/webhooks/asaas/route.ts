// Webhook do Asaas (Onda 3 · 0078). Fail-closed: sem token configurado, sem chave da API ou sem banco → 503.
// O corpo do webhook NÃO é prova: o pagamento/transferência é relido na API do Asaas antes de mexer em dinheiro.
// Erro no banco → 500 (o Asaas reenvia). Idempotência fica no banco (FOR UPDATE + status).
import { createHash, timingSafeEqual } from "node:crypto";
import { getAdminSupabase } from "@/lib/supabase/admin";
import { buscarPagamento, buscarTransferencia } from "@/lib/asaas";
import { hasAsaas } from "@/lib/integracoes";

const PAGO = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);
const EV_PAGO = new Set(["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"]);
const EV_ESTORNO = new Set(["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_DELETED"]);
const EV_TRANSFER = new Set(["TRANSFER_DONE", "TRANSFER_FAILED", "TRANSFER_CANCELLED"]);

const h = (s: string) => createHash("sha256").update(s).digest();
const tokenOk = (recebido: string | null, esperado: string) => !!recebido && timingSafeEqual(h(recebido), h(esperado));
const resp = (status: number, extra: Record<string, unknown> = {}) => Response.json({ ok: status === 200, ...extra }, { status });

export async function POST(req: Request) {
  const esperado = process.env.ASAAS_WEBHOOK_TOKEN;
  if (!esperado) return resp(503);
  if (!tokenOk(req.headers.get("asaas-access-token"), esperado)) return resp(401);
  const sb = getAdminSupabase();
  if (!sb || !hasAsaas()) return resp(503);

  const body = await req.json().catch(() => null);
  const evento = String(body?.event ?? "");

  if (EV_PAGO.has(evento) || EV_ESTORNO.has(evento)) {
    const id = body?.payment?.id;
    if (typeof id !== "string" || !id) return resp(400);
    const pay = await buscarPagamento(id).catch(() => null);
    if (!pay) return resp(502); // Asaas fora: pede reenvio

    if (EV_PAGO.has(evento)) {
      if (!PAGO.has(pay.status)) return resp(200, { ignorado: "nao-pago" });
      const { data, error } = await sb.rpc("confirmar_recarga", { p_asaas_id: pay.id, p_valor: pay.value, p_ref: pay.externalReference });
      if (error) return resp(500);
      if (data === "valor-divergente" || data === "referencia-divergente") console.error("[asaas] recarga recusada", pay.id, data);
      return resp(200, { r: data });
    }
    if (pay.status !== "REFUNDED" && !evento.includes("CHARGEBACK") && !(evento === "PAYMENT_DELETED" && pay.status === "PENDING"))
      return resp(200, { ignorado: "status-" + pay.status });
    const { data, error } = await sb.rpc("estornar_recarga", { p_asaas_id: pay.id });
    if (error) return resp(500);
    return resp(200, { r: data });
  }

  if (EV_TRANSFER.has(evento)) {
    const id = body?.transfer?.id;
    if (typeof id !== "string" || !id) return resp(400);
    const tr = await buscarTransferencia(id).catch(() => null);
    if (!tr) return resp(502);
    const st = tr.status === "DONE" ? "pago" : tr.status === "FAILED" || tr.status === "CANCELLED" ? "falhou" : null;
    if (!st) return resp(200, { ignorado: "status-" + tr.status });
    const { data, error } = await sb.rpc("finalizar_saque_por_transfer", { p_transfer_id: tr.id, p_status: st });
    if (error) return resp(500);
    return resp(200, { r: data });
  }

  return resp(200, { ignorado: "evento" });
}
