-- 0083 · Espera na coleta com tolerância grátis + cobrança por minuto (padrão 99 Entrega / Lalamove /
-- Uber Flash: "tempo de espera"). Como funciona:
--   · o entregador marca "Cheguei na coleta" (RPC cheguei_na_coleta) e o banco confere que ele está
--     a até 300 m do ponto. O relógio começa ali e só ele marca (uma vez; repetir não reinicia).
--   · tolerância grátis: config.espera_tolerancia_min (padrão 10 min, igual ao protótipo B aprovado)
--   · os minutos_espera que a loja já declarou no pedido contam como espera PAGA ADIANTADA
--   · passou disso: cobra por minuto = valor_espera_bloco / espera_bloco_min (hoje R$4/10 min = R$0,40/min)
--   · teto: declarado + extra ≤ 60 min (mesmo teto do guard_pedido_status)
--   · o extra é calculado NO BANCO na hora da coleta (registrar_coleta), soma em preco_total e divide
--     pelo take_rate (entregador recebe 80%). Com cobranca_ativa, debita a carteira da loja com
--     carteira_transacoes ligada ao pedido → estorno (0058), disputa (0072) e crédito (0072) já enxergam.
--   · saldo da loja não trava a coleta: a encomenda já está na mão do entregador. O débito pode deixar
--     o saldo negativo e a próxima recarga cobre (escolha: o mais comum, cobrar depois e não prender o entregador).

alter table public.config add column if not exists espera_tolerancia_min int not null default 10;

alter table public.pedidos add column if not exists chegou_coleta_at timestamptz;
alter table public.pedidos add column if not exists espera_extra_min int not null default 0;
alter table public.pedidos add column if not exists espera_extra_valor numeric(10,2) not null default 0;

-- SELECT em pedidos é por coluna (0072): coluna nova precisa de grant
grant select (chegou_coleta_at, espera_extra_min, espera_extra_valor) on public.pedidos to authenticated;

-- campo de sistema: no INSERT o cliente não escolhe (o guard_pedido_status já recalcula preço)
create or replace function public.guard_espera_insert() returns trigger
language plpgsql security invoker set search_path to 'public' as $$
begin
  if not (eh_sistema() or is_admin()) then
    new.chegou_coleta_at := null; new.espera_extra_min := 0; new.espera_extra_valor := 0;
  end if;
  return new;
end $$;
drop trigger if exists trg_guard_espera_insert on public.pedidos;
create trigger trg_guard_espera_insert before insert on public.pedidos
  for each row execute function public.guard_espera_insert();

create or replace function public.cheguei_na_coleta(p_pedido_id uuid, p_lng double precision, p_lat double precision)
 returns timestamptz language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_ent uuid; p record; v_dist double precision;
begin
  select e.id into v_ent from entregadores e join pedidos x on x.entregador_id = e.id
   where x.id = p_pedido_id and e.profile_id = auth.uid();
  if v_ent is null then raise exception 'nao-e-sua-corrida'; end if;
  select status, coleta_lat, coleta_lng, chegou_coleta_at into p from pedidos where id = p_pedido_id for update;
  if p.status not in ('aceito', 'a_caminho_coleta') then raise exception 'status-invalido'; end if;
  if p.chegou_coleta_at is not null then return p.chegou_coleta_at; end if; -- idempotente: não reinicia o relógio
  if p_lng is null or p_lat is null then raise exception 'sem-gps'; end if;
  -- sem coordenada da coleta não há como provar a chegada: recusa (sem relógio = sem cobrança)
  if p.coleta_lat is null or p.coleta_lng is null then raise exception 'sem-coordenada-coleta'; end if;
  v_dist := st_distance(st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography,
                        st_setsrid(st_makepoint(p.coleta_lng, p.coleta_lat), 4326)::geography);
  if v_dist > 300 then raise exception 'longe-da-coleta % m', round(v_dist::numeric); end if;
  update entregadores set posicao = st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography,
         ultima_posicao_at = now() where id = v_ent;
  update pedidos set chegou_coleta_at = now() where id = p_pedido_id;
  perform notificar_evento('espera', p_pedido_id); -- push pra loja: o relógio de espera ligou
  return now();
end; $function$;
revoke all on function public.cheguei_na_coleta(uuid, double precision, double precision) from public, anon;
grant execute on function public.cheguei_na_coleta(uuid, double precision, double precision) to authenticated;

-- Relógio de espera é do entregador que chegou. Se a corrida volta pro pool (cancelamento do
-- entregador, abandono pelo cron, reatribuição, cancelamento da loja) ou troca de entregador,
-- zera tudo: o próximo não herda o relógio e a loja não paga a espera de quem saiu.
create or replace function public.reset_espera_coleta() returns trigger
language plpgsql security invoker set search_path to 'public' as $$
begin
  if (new.status = 'buscando' and old.status is distinct from 'buscando')
     or new.entregador_id is distinct from old.entregador_id then
    new.chegou_coleta_at := null; new.espera_extra_min := 0; new.espera_extra_valor := 0;
  end if;
  return new;
end $$;
drop trigger if exists trg_reset_espera_coleta on public.pedidos;
-- ordem alfabética: roda DEPOIS do trg_guard_dinheiro_pleno (0084), que assim só vê o que o
-- chamador mudou, não o zeramento feito aqui
create trigger trg_reset_espera_coleta before update on public.pedidos
  for each row execute function public.reset_espera_coleta();

-- Push "o relógio de espera ligou" pra loja: mesma rota/assinaturas do push de status (0045).
create or replace function public.subs_do_evento(p_secret text, p_tipo text, p_id uuid)
returns table(endpoint text, p256dh text, auth text, titulo text, corpo text, url text)
language plpgsql security definer set search_path = public as $$
declare v_secret text; v_status text; v_preco numeric; v_estab uuid; v_ent_profile uuid; v_tol int;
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

  elsif p_tipo in ('status', 'espera') then
    select p.status, p.estabelecimento_id into v_status, v_estab from pedidos p where p.id = p_id;
    if v_estab is null then return; end if;
    select espera_tolerancia_min into v_tol from config where id = 1;
    return query
      select s.endpoint, s.p256dh, s.auth,
             (case when p_tipo = 'espera' then 'Entregador chegou pra coletar' else 'Atualização da entrega' end)::text,
             (case when p_tipo = 'espera' then
                'Ele já está no local. Depois de ' || coalesce(v_tol, 10) || ' min de espera, cobra-se o tempo extra.'
              else case v_status
                when 'aceito'    then 'Um entregador aceitou sua entrega'
                when 'coletado'  then 'Encomenda coletada pelo entregador'
                when 'entregue'  then 'Encomenda entregue ao destinatário'
                when 'cancelado' then 'A entrega foi cancelada'
                else 'Status: ' || v_status end end)::text,
             '/negocio/historico'::text
      from push_subscriptions s
      where s.profile_id in (
        select profile_id from estabelecimentos where id = v_estab
        union
        select profile_id from estabelecimento_membros where estabelecimento_id = v_estab and ativo
      );
  end if;
end; $$;

-- cálculo puro (usado na coleta e nos testes): minutos de espera reais → {min, valor, entregador, plataforma}
create or replace function public.espera_extra_calc(p_espera_min int, p_declarado int)
 returns jsonb language sql stable set search_path to 'public' as $$
  with c as (
    select coalesce(espera_tolerancia_min, 10) tol,
           coalesce(valor_espera_bloco, 4)::numeric / greatest(coalesce(espera_bloco_min, 10), 1) vpm,
           coalesce(take_rate, 0.2) tr
      from config where id = 1
  ), m as (
    select least(greatest(0, 60 - coalesce(p_declarado, 0)),
                 greatest(0, coalesce(p_espera_min, 0) - tol - coalesce(p_declarado, 0))) mins, vpm, tr from c
  ), v as (select mins, round(mins * vpm, 2) valor, tr from m)
  select jsonb_build_object('min', mins, 'valor', valor,
           'entregador', round(valor * (1 - tr), 2), 'plataforma', valor - round(valor * (1 - tr), 2)) from v
$$;

-- COLETA: mesmo corpo da 0008 + cobrança da espera extra
create or replace function registrar_coleta(p_pedido_id uuid, p_foto_url text)
returns text language plpgsql security definer set search_path to 'public' as $$
declare v_ent uuid; v_p record; v_x jsonb; v_min int; v_ativa boolean;
begin
  select e.id into v_ent from entregadores e join pedidos p on p.entregador_id = e.id
   where p.id = p_pedido_id and e.profile_id = auth.uid();
  if v_ent is null then return 'nao-e-sua-corrida'; end if;
  perform set_config('app.via_registrar', 'on', true);
  select estabelecimento_id, chegou_coleta_at, minutos_espera into v_p from pedidos where id = p_pedido_id for update;
  v_min := case when v_p.chegou_coleta_at is null then 0
                else floor(extract(epoch from (now() - v_p.chegou_coleta_at)) / 60)::int end;
  v_x := espera_extra_calc(v_min, v_p.minutos_espera);
  update pedidos set status = 'coletado', coletado_at = now(),
         espera_extra_min   = (v_x->>'min')::int,
         espera_extra_valor = (v_x->>'valor')::numeric,
         preco_total        = preco_total + (v_x->>'valor')::numeric,
         preco_entregador   = preco_entregador + (v_x->>'entregador')::numeric,
         preco_plataforma   = preco_plataforma + (v_x->>'plataforma')::numeric
   where id = p_pedido_id and status in ('aceito','a_caminho_coleta');
  if not found then return 'status-invalido'; end if;
  insert into comprovantes (pedido_id, tipo, foto_url) values (p_pedido_id, 'coleta', p_foto_url);
  select cobranca_ativa into v_ativa from config where id = 1;
  if v_ativa is true and (v_x->>'valor')::numeric > 0 then
    update estabelecimentos set saldo_carteira = coalesce(saldo_carteira, 0) - (v_x->>'valor')::numeric
     where id = v_p.estabelecimento_id;
    insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id)
      values (v_p.estabelecimento_id, 'debito', (v_x->>'valor')::numeric, p_pedido_id);
  end if;
  return 'ok';
end;
$$;
grant execute on function registrar_coleta(uuid, text) to authenticated;

-- a loja acompanha a espera: mesmo corpo da 0042 (md5 igual ao de produção) + chegada, espera e preço
create or replace function status_pedido_negocio(p_pedido_id uuid)
returns jsonb language plpgsql security definer stable set search_path = public as $$
declare v_ok boolean; v_res jsonb;
begin
  select exists (
    select 1 from pedidos p where p.id = p_pedido_id and (estab_membro_de(p.estabelecimento_id) or is_admin())
  ) into v_ok;
  if not v_ok then raise exception 'pedido nao e seu'; end if;
  select jsonb_build_object(
           'status', p.status, 'tracking_token', p.tracking_token,
           'aceito_at', p.aceito_at, 'coletado_at', p.coletado_at, 'entregue_at', p.entregue_at,
           'chegou_coleta_at', p.chegou_coleta_at, 'minutos_espera', p.minutos_espera,
           'espera_extra_min', p.espera_extra_min, 'espera_extra_valor', p.espera_extra_valor,
           'preco_total', p.preco_total,
           'entregador', case when en.id is null then null else jsonb_build_object(
             'nome', en.nome, 'vehicle_type', en.vehicle_type, 'placa', en.placa, 'rating', en.rating) end
         ) into v_res
  from pedidos p left join entregadores en on en.id = p.entregador_id
  where p.id = p_pedido_id;
  return v_res;
end; $$;
