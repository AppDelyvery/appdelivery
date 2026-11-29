"use server";

import { getServerSupabase } from "@/lib/supabase/server";
import { conferirPin, motivoPin } from "@/lib/config";

export type ModResult = { ok: true } | { ok: false; motivo: string };

// Admin suspende / reativa um negócio (com PIN). Negócio inativo não cria pedido.
export async function definirAtivoNegocio(id: string, ativo: boolean, pin: string): Promise<ModResult> {
  const sb = await getServerSupabase();
  if (!sb) return { ok: false, motivo: "supabase-nao-configurado" };
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return { ok: false, motivo: "nao-autenticado" };
  const pinR = await conferirPin(sb, pin);
  if (pinR !== "ok") return { ok: false, motivo: motivoPin(pinR) };
  const { error } = await sb.from("estabelecimentos").update({ ativo }).eq("id", id);
  if (error) return { ok: false, motivo: error.message };
  return { ok: true };
}
