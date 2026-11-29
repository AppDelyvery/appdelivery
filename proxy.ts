import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

// Renova a sessão do Supabase a cada navegação nas áreas logadas (padrão @supabase/ssr).
// Sem isto o token expira e os Server Components (que não podem gravar cookie) leem sessão velha.
// Não é a autorização: o gate por papel continua nos layouts e o banco continua com RLS.
export async function proxy(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return NextResponse.next();

  let response = NextResponse.next({ request });
  const sb = createServerClient(url, anon, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (toSet) => {
        toSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        toSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  // getUser() valida o JWT no Auth e dispara o refresh quando precisa.
  await sb.auth.getUser();
  return response;
}

export const config = {
  // só as áreas com sessão; API, rastreio público, vitrine e estáticos ficam fora
  matcher: ["/negocio/:path*", "/entregador/:path*", "/admin/:path*", "/login", "/verificar", "/cadastro/:path*"],
};
