import { redirect } from "next/navigation";
import { getServerSupabase } from "@/lib/supabase/server";
import { rotaPorPapel } from "@/lib/papel";
import SegurancaAdmin from "@/components/admin/SegurancaAdmin";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // Gate por papel: só admin/operador. Outro papel volta pra sua home (não pro /login).
  const sb = await getServerSupabase();
  if (sb) {
    const {
      data: { user },
    } = await sb.auth.getUser();
    if (!user) redirect("/login");
    const { data: perfil } = await sb.from("profiles").select("role").eq("id", user.id).single();
    const role = (perfil as { role?: string } | null)?.role;
    if (role !== "admin" && role !== "operador") redirect(rotaPorPapel(role));
    // 2ª etapa (0076): quem ativou o código do celular só entra com a sessão verificada
    const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal?.nextLevel === "aal2" && aal.currentLevel !== "aal2") redirect("/verificar");
    // 0079: obrigatória. Quem ainda não cadastrou o código só vê o cadastro (o banco já nega admin em aal1).
    if (aal?.currentLevel !== "aal2") return <SegurancaAdmin obrigatorio />;
  }
  return <>{children}</>;
}
