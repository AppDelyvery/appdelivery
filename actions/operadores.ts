"use server";

import { getServerSupabase } from "@/lib/supabase/server";
import { conferirPin, motivoPin } from "@/lib/config";

export type OpResult = { ok: true } | { ok: false; motivo: string };

// Admin promove/rebaixa um usuário a operador (por e-mail, com PIN).
export async function promoverOperador(email: string, ativar: boolean, pin: string): Promise<OpResult> {
  const sb = await getServerSupabase();
  if (!sb) return { ok: false, motivo: "supabase-nao-configurado" };
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return { ok: false, motivo: "nao-autenticado" };
  const pinR = await conferirPin(sb, pin);
  if (pinR !== "ok") return { ok: false, motivo: motivoPin(pinR) };
  const { data, error } = await sb.rpc("definir_operador", { p_email: email, p_ativar: ativar });
  if (error) return { ok: false, motivo: error.message };
  if (data === "ok") return { ok: true };
  const MSG: Record<string, string> = {
    "usuario-nao-encontrado": "Usuário não encontrado (ele precisa ter conta).",
    "so-admin": "Só admin.",
    "sem-perfil": "Essa conta ainda não tem perfil.",
    "papel-incompativel": "Só uma conta de negócio pode virar operador.",
    "nao-e-operador": "Essa conta não é operador.",
  };
  return { ok: false, motivo: MSG[String(data)] ?? String(data) };
}
