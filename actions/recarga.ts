"use server";

import { getServerSupabase } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/supabase/admin";
import { criarCobrancaPix } from "@/lib/asaas";

export type RecargaResult =
  | { ok: true; pixCopiaCola?: string; qrBase64?: string }
  | { naoConfigurado: true }
  | { erro: string };

// Lojista gera uma cobrança Pix pra recarregar a carteira. O crédito só acontece
// quando o Asaas confirmar o pagamento (webhook -> confirmar_recarga). Mínimo R$ 50.
export async function criarRecarga(valor: number): Promise<RecargaResult> {
  if (!Number.isFinite(valor) || valor < 50) return { erro: "Recarga mínima de R$ 50." };
  const sb = await getServerSupabase();
  if (!sb) return { erro: "Sistema indisponível." };

  const { data: auth } = await sb.auth.getUser();
  const user = auth?.user;
  if (!user) return { erro: "Faça login para recarregar." };

  // resolve o negócio pelo papel (dono ou gerente) — operador não passa na RLS de recarga
  const { data: estId } = await sb.rpc("estab_do_usuario");
  if (!estId) return { erro: "Estabelecimento não encontrado." };
  // o insert agora é service_role (bypassa RLS): a regra "só dono/gerente recarrega" vira checagem aqui
  const { data: pleno } = await sb.rpc("estab_pleno");
  if (!pleno) return { erro: "Só o dono ou o gerente pode recarregar a carteira." };

  // registro só pelo servidor desde a 0071 (o client não insere mais em recargas).
  // Checa ANTES de gerar o Pix pra nunca existir cobrança sem registro.
  const admin = getAdminSupabase();
  if (!admin) return { naoConfigurado: true };

  // 0078: grava a recarga ANTES e manda o id dela como externalReference. O webhook só credita
  // se o pagamento (relido no Asaas) apontar para esta recarga e tiver o mesmo valor.
  const { data: rec, error } = await admin.from("recargas").insert({ estabelecimento_id: estId, valor }).select("id").single();
  if (error || !rec?.id) return { erro: "Não consegui registrar a recarga." };

  const cob = await criarCobrancaPix({ valor, descricao: "Recarga de carteira APPDELYVERY", externalRef: rec.id });
  if (!cob.configurado || cob.erro || !cob.id) {
    await admin.from("recargas").delete().eq("id", rec.id).eq("status", "pendente").is("asaas_payment_id", null);
    if (!cob.configurado) return { naoConfigurado: true };
    return { erro: cob.erro ?? "Falha ao gerar o Pix." };
  }
  const { error: e2 } = await admin.from("recargas").update({ asaas_payment_id: cob.id }).eq("id", rec.id);
  if (e2) return { erro: "Não consegui registrar a recarga." };

  return { ok: true, pixCopiaCola: cob.pixCopiaCola, qrBase64: cob.qrBase64 };
}
