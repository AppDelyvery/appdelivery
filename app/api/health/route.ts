// Health check público — usado pelo keep-alive (migration 0069) pra manter app e banco
// com atividade enquanto o projeto está pausado comercialmente. Faz uma leitura trivial
// na REST do Supabase (não expõe dado: só confirma que o banco respondeu).
import { SUPABASE_ANON_KEY, SUPABASE_URL, hasSupabase } from "@/lib/integracoes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const ts = new Date().toISOString();
  if (!hasSupabase()) return Response.json({ ok: false, db: false, msg: "sem supabase", ts }, { status: 503 });

  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/config?select=id&limit=1`, {
      headers: { apikey: SUPABASE_ANON_KEY, Accept: "application/json" },
      cache: "no-store",
    });
    return Response.json({ ok: r.ok, db: r.ok, status: r.status, ts }, { status: r.ok ? 200 : 503 });
  } catch {
    return Response.json({ ok: false, db: false, msg: "banco nao respondeu", ts }, { status: 503 });
  }
}
