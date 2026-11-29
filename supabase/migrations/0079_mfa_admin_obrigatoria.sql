-- Verificação em 2 etapas OBRIGATÓRIA para admin e operador (Eduardo, 29/11/2026).
-- Antes (0076): quem não tinha cadastrado o código seguia admin só com a senha.
-- Agora: sem sessão aal2 (senha + código do app autenticador) não há poder de admin em nenhuma policy/RPC.
-- Quem ainda não cadastrou entra no painel e só vê a tela de cadastro do código (app/admin/layout.tsx).
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(auth_role() in ('admin', 'operador'), false)
     and coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2';
$$;
