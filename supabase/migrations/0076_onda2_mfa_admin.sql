-- Onda 2 · MFA do admin (auditoria: conta admin só com senha controla dinheiro, aprovação e antecedentes).
-- Admin/operador que cadastrou o código do celular (TOTP verificado) só vale como admin com a sessão em aal2.
-- Quem ainda não cadastrou segue como hoje (não trava ninguém); tornar obrigatório é decisão separada.
-- Vale em TODA policy/RPC que usa is_admin(), não só na tela.

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(auth_role() in ('admin', 'operador'), false)
     and (
       coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
       or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
     );
$$;
