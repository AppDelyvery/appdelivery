-- 0071 · Onda 0 da auditoria 28/11/2026 (docs/auditoria-2026-11/00-CONSOLIDADO.md) — CONTENÇÃO
-- Escopo: R3 (funções de sistema abertas) + R4 (segredos legíveis) + escrita de recargas pelo client.
-- Regressão: scripts/audit/ataques/onda0.mjs (cada ataque provado tem que FALHAR).

-- ── 1. Segredos saem da `config` (que é legível por anon: config_read using(true)) ──────────────
create table if not exists public.config_privada (
  id int primary key default 1 check (id = 1),
  pin_supervisor text,
  push_dispatch_secret text,
  updated_at timestamptz not null default now()
);
alter table public.config_privada enable row level security;
revoke all on public.config_privada from public, anon, authenticated;
-- admin lê/edita SÓ o PIN; o segredo de push só é lido pelas funções SECURITY DEFINER (dono postgres)
grant select (id, pin_supervisor, updated_at) on public.config_privada to authenticated;
grant update (pin_supervisor, updated_at) on public.config_privada to authenticated;
drop policy if exists config_privada_admin_sel on public.config_privada;
create policy config_privada_admin_sel on public.config_privada for select to authenticated using (is_admin());
drop policy if exists config_privada_admin_upd on public.config_privada;
create policy config_privada_admin_upd on public.config_privada for update to authenticated
  using (is_admin()) with check (is_admin());

insert into public.config_privada (id, pin_supervisor, push_dispatch_secret)
select 1, pin_supervisor, push_dispatch_secret from public.config where id = 1
on conflict (id) do nothing;

-- ROTAÇÃO: o segredo antigo foi exposto ao anon; gera um novo (a rota /api/notify/dispatch só repassa o header)
update public.config_privada
   set push_dispatch_secret = encode(extensions.gen_random_bytes(32), 'hex'), updated_at = now()
 where id = 1;

create or replace function public.notificar_evento(p_tipo text, p_id uuid)
 returns void language plpgsql security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_url text; v_secret text;
begin
  select push_dispatch_url into v_url from config where id = 1;
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_url is null or v_url = '' then return; end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('tipo', p_tipo, 'id', p_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', coalesce(v_secret, '')),
    timeout_milliseconds := 4000
  );
end; $function$;

create or replace function public.limpar_push_mortas(p_secret text, p_endpoints text[])
 returns void language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_secret text;
begin
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_secret is null or p_secret is null or p_secret <> v_secret then return; end if;
  delete from push_subscriptions where endpoint = any(p_endpoints);
end; $function$;

create or replace function public.subs_do_evento(p_secret text, p_tipo text, p_id uuid)
 returns table(endpoint text, p256dh text, auth text, titulo text, corpo text, url text)
 language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_secret text; v_status text; v_preco numeric; v_estab uuid; v_ent_profile uuid;
begin
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_secret is null or p_secret is null or p_secret <> v_secret then return; end if;

  if p_tipo = 'oferta' then
    select e.profile_id, p.preco_entregador
      into v_ent_profile, v_preco
      from ofertas o join entregadores e on e.id = o.entregador_id
                     join pedidos p on p.id = o.pedido_id
     where o.id = p_id;
    if v_ent_profile is null then return; end if;
    return query
      select s.endpoint, s.p256dh, s.auth,
             'Nova entrega pra você'::text,
             ('Você recebe R$ ' || to_char(coalesce(v_preco,0), 'FM999990D00') || ' — toque pra aceitar')::text,
             '/entregador'::text
      from push_subscriptions s where s.profile_id = v_ent_profile;

  elsif p_tipo = 'status' then
    select p.status, p.estabelecimento_id into v_status, v_estab from pedidos p where p.id = p_id;
    if v_estab is null then return; end if;
    return query
      select s.endpoint, s.p256dh, s.auth,
             'Atualização da entrega'::text,
             (case v_status
                when 'aceito'    then 'Um entregador aceitou sua entrega'
                when 'coletado'  then 'Encomenda coletada pelo entregador'
                when 'entregue'  then 'Encomenda entregue ao destinatário'
                when 'cancelado' then 'A entrega foi cancelada'
                else 'Status: ' || v_status end)::text,
             '/negocio/historico'::text
      from push_subscriptions s
      where s.profile_id in (
        select profile_id from estabelecimentos where id = v_estab
        union
        select profile_id from estabelecimento_membros where estabelecimento_id = v_estab and ativo
      );
  end if;
end; $function$;

alter table public.config drop column if exists pin_supervisor;
alter table public.config drop column if exists push_dispatch_secret;

-- ── 2. Funções de SISTEMA: só cron/triggers (dono postgres) e service_role ─────────────────────
-- (chamadores internos são SECURITY DEFINER do postgres → continuam funcionando)
revoke execute on function public.confirmar_recarga(text)                  from public, anon, authenticated;
revoke execute on function public.finalizar_saque(uuid, text, text)        from public, anon, authenticated;
revoke execute on function public.ofertar_proximo(uuid)                    from public, anon, authenticated;
revoke execute on function public.processar_ofertas()                      from public, anon, authenticated;
revoke execute on function public.liberar_aceites_travados()               from public, anon, authenticated;
revoke execute on function public.detectar_pedidos_em_risco()              from public, anon, authenticated;
revoke execute on function public.recalcular_ratings()                     from public, anon, authenticated;
revoke execute on function public.notificar_evento(text, uuid)             from public, anon, authenticated;
revoke execute on function public.find_entregadores_proximos(double precision, double precision, integer)
                                                                           from public, anon, authenticated;
-- finalizar_saque agora é chamado pelo servidor (service_role, auth.uid() nulo): sai o filtro por dono,
-- entra lock de linha (duas finalizações simultâneas não estornam duas vezes) e search_path fixo
create or replace function public.finalizar_saque(p_saque_id uuid, p_status text, p_transfer_id text)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_saque saques%rowtype;
begin
  if p_status not in ('pago', 'falhou') then return 'status-invalido'; end if;
  select * into v_saque from saques where id = p_saque_id for update;
  if v_saque.id is null then return 'saque-nao-encontrado'; end if;
  if v_saque.status <> 'processando' then return 'ja-finalizado'; end if;
  if p_status = 'pago' then
    update saques set status = 'pago', asaas_transfer_id = p_transfer_id where id = p_saque_id;
  else
    update entregadores set saldo = saldo + v_saque.valor where id = v_saque.entregador_id;  -- estorna
    update saques set status = 'falhou' where id = p_saque_id;
  end if;
  return 'ok';
end; $function$;
revoke execute on function public.finalizar_saque(uuid, text, text) from public, anon, authenticated;

grant execute on function public.confirmar_recarga(text)           to service_role;
grant execute on function public.finalizar_saque(uuid, text, text) to service_role;
-- o saque continua iniciado pelo próprio entregador (debita o próprio saldo), mas nunca por anon
revoke execute on function public.reservar_saque(numeric, text) from public, anon;

-- ── 3. Recarga: o registro passa a ser feito só pelo servidor (service_role) ───────────────────
drop policy if exists recargas_own_ins on public.recargas;
