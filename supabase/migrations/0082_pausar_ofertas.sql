-- 0082 · Pausar novas ofertas (padrão 99 Entrega / Uber "pausar pedidos"): o entregador segue
-- ONLINE (GPS, chat, corrida em andamento), mas o despacho não manda oferta nova pra ele.
-- Regras (escolha do padrão de mercado mais comum):
--   · a pausa vale até ele despausar; ao DESCONECTAR ela é zerada (próximo login entra recebendo)
--   · oferta que já estava na tela continua valendo (pausa barra só as próximas)
--   · aceitar manualmente da lista de corridas continua permitido (a escolha é dele)
--   · a contagem "entregadores na praça" mostrada à loja não conta quem está pausado
-- A coluna só muda pela RPC: o guard_entregador_update (0072) já desfaz update direto do app.

alter table public.entregadores add column if not exists ofertas_pausadas boolean not null default false;

create or replace function public.pausar_ofertas(p_pausar boolean)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_ent uuid; v_online boolean;
begin
  select id, is_online into v_ent, v_online from entregadores where profile_id = auth.uid();
  if v_ent is null then raise exception 'sem cadastro de entregador'; end if;
  if p_pausar and not coalesce(v_online, false) then raise exception 'fique online para pausar'; end if;
  update entregadores set ofertas_pausadas = coalesce(p_pausar, false) where id = v_ent;
  return case when p_pausar then 'pausado' else 'recebendo' end;
end; $function$;
revoke all on function public.pausar_ofertas(boolean) from public, anon;
grant execute on function public.pausar_ofertas(boolean) to authenticated;

-- desconectar zera a pausa (mesmo corpo da 0016 + a linha da pausa)
create or replace function public.definir_disponibilidade(p_online boolean, p_lng double precision default null, p_lat double precision default null)
returns text
language plpgsql security definer
set search_path = public
as $$
declare v_ent uuid; v_status text;
begin
  select id, status into v_ent, v_status
    from entregadores where profile_id = auth.uid();
  if v_ent is null then
    raise exception 'sem cadastro de entregador';
  end if;
  if p_online and v_status <> 'aprovado' then
    raise exception 'cadastro nao aprovado';
  end if;

  update entregadores
     set is_online = p_online,
         ofertas_pausadas = case when p_online then ofertas_pausadas else false end,
         posicao = case when p_lng is not null and p_lat is not null
                        then st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography
                        else posicao end,
         ultima_posicao_at = case when p_lng is not null then now() else ultima_posicao_at end
   where id = v_ent;
  return 'ok';
end;
$$;

-- despacho: mesmo corpo da 0068 + "and not e.ofertas_pausadas" nas duas buscas
create or replace function public.ofertar_proximo(p_pedido_id uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_lat double precision; v_lng double precision; v_veic vehicle_type; v_status text;
  v_raio int; v_ent uuid; v_oferta uuid;
  v_fresco interval := interval '3 minutes';
begin
  select coleta_lat, coleta_lng, vehicle_type, status
    into v_lat, v_lng, v_veic, v_status
    from pedidos where id = p_pedido_id;
  if v_status <> 'buscando' then return null; end if;

  select coalesce(raio_m, 5000) into v_raio from config where id = 1;

  -- 1) preferência: melhor ranqueado DENTRO do raio, com GPS fresco
  select e.id into v_ent
  from entregadores e
  where e.is_online = true
    and not e.ofertas_pausadas
    and e.status = 'aprovado'
    and e.vehicle_type = v_veic
    and e.posicao is not null
    and e.ultima_posicao_at >= now() - v_fresco
    and st_dwithin(e.posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, coalesce(v_raio, 5000))
    and not exists (select 1 from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id and o.status = 'aceita')
    and not exists (select 1 from ofertas o where o.entregador_id = e.id and o.status = 'ofertada' and o.expira_at > now())
    and not exists (select 1 from pedidos p2 where p2.entregador_id = e.id and p2.status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega'))
    and (
      (select count(*) from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id) < 3
      or (select max(o.ofertada_at) from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id) <= now() - interval '2 minutes'
    )
  order by st_distance(e.posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography)
           * (1 - 0.04 * coalesce(e.rating, 4))
           * (1 + 0.12 * (coalesce(e.abandonos, 0) + coalesce(e.cancel_pos_aceite, 0))) asc
  limit 1;

  -- 2) FALLBACK: ninguém no raio → o mais próximo disponível (mesmas regras)
  if v_ent is null then
    select e.id into v_ent
    from entregadores e
    where e.is_online = true
      and not e.ofertas_pausadas
      and e.status = 'aprovado'
      and e.vehicle_type = v_veic
      and e.posicao is not null
      and e.ultima_posicao_at >= now() - v_fresco
      and not exists (select 1 from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id and o.status = 'aceita')
      and not exists (select 1 from ofertas o where o.entregador_id = e.id and o.status = 'ofertada' and o.expira_at > now())
      and not exists (select 1 from pedidos p2 where p2.entregador_id = e.id and p2.status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega'))
      and (
        (select count(*) from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id) < 3
        or (select max(o.ofertada_at) from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id) <= now() - interval '2 minutes'
      )
    order by st_distance(e.posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography) asc
    limit 1;
  end if;

  if v_ent is null then return null; end if;

  insert into ofertas (pedido_id, entregador_id, status, ofertada_at, expira_at)
    values (p_pedido_id, v_ent, 'ofertada', now(), now() + interval '30 seconds')
    returning id into v_oferta;
  return v_oferta;
end;
$function$;

create or replace function public.qtd_entregadores_praca(p_pedido_id uuid)
 returns int
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_veic vehicle_type; v_n int;
begin
  select vehicle_type into v_veic from pedidos where id = p_pedido_id;
  if v_veic is null then return 0; end if;
  select count(*) into v_n
    from entregadores e
   where e.is_online = true
     and not e.ofertas_pausadas
     and e.status = 'aprovado'
     and e.vehicle_type = v_veic
     and e.posicao is not null
     and e.ultima_posicao_at >= now() - interval '3 minutes';
  return coalesce(v_n, 0);
end;
$function$;
