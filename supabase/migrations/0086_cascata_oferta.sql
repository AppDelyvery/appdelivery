-- 0086 · Oferta em cascata (motor fase agora · item 1)
--
-- Como o pedido procura entregador, contado a partir de pedidos.buscando_desde (zera toda vez que o
-- pedido volta pra 'buscando', ex.: entregador cancelou e a corrida voltou pro pool):
--   estágio 1 · 0 a cascata_exclusiva_s (20 s)          → oferta EXCLUSIVA a 1 entregador
--   estágio 2 · até + cascata_paralela_s (30 s)         → oferta a até cascata_paralela_n (3) ao mesmo tempo
--   estágio 3 · depois disso                            → lista aberta pra todo entregador no raio
-- O raio cresce por estágio: cascata_raio_degraus (5 → 8 → 12 km) e, no estágio 3, sobe um degrau a cada
-- cascata_raio_passo_s até chegar em raio_aceite_max_m (15 km). Nenhum degrau passa do teto.
-- Ordem dos candidatos: ETA até a coleta (distância em linha reta × fator_tortuosidade ÷ velocidade do
-- veículo). Dentro da mesma faixa de cascata_eta_empate_s, desempata nota (maior primeiro), depois
-- confiabilidade (menos abandono/cancelamento) e por fim o ETA exato.
-- Ficam as regras de antes: online, aprovado, não pausado (0082), mesmo veículo, GPS de até 3 min,
-- sem oferta ativa em outro pedido, sem corrida em andamento. Cada entregador recebe no máximo 1
-- oferta por ciclo de 'buscando' do pedido (recusou/expirou → não volta a ser ofertado nesse ciclo).
-- Sai o fallback da 0068 (oferta pro mais próximo FORA do raio): agora quem está longe vê a corrida na
-- lista aberta quando o raio chegar nele.
-- Aceite atômico: o pedido é travado (FOR UPDATE) antes de ler; quem chega depois recebe 'ja-aceita'.
-- A 1ª oferta continua saindo na criação do pedido (trg_pedido_dispatch → ofertar_proximo).
-- O cron processar_ofertas (15 s) é quem passa de estágio: a virada pode atrasar até 15 s.

-- ── config ───────────────────────────────────────────────────────────────────────────────────
alter table public.config
  add column if not exists cascata_exclusiva_s int not null default 20,
  add column if not exists cascata_paralela_s int not null default 30,
  add column if not exists cascata_paralela_n int not null default 3,
  add column if not exists cascata_raio_degraus int[] not null default '{5000,8000,12000}',
  add column if not exists cascata_raio_passo_s int not null default 60,
  add column if not exists cascata_eta_empate_s int not null default 30,
  add column if not exists fator_tortuosidade numeric not null default 1.3,
  add column if not exists velocidade_moto_kmh numeric not null default 25,
  add column if not exists velocidade_carro_kmh numeric not null default 20,
  add column if not exists velocidade_van_kmh numeric not null default 18,
  add column if not exists velocidade_bike_kmh numeric not null default 12;

do $$ begin
  alter table public.config add constraint config_cascata_ok check (
    cascata_exclusiva_s between 5 and 300 and cascata_paralela_s between 5 and 600
    and cascata_paralela_n between 1 and 20 and cascata_raio_passo_s between 10 and 3600
    and cascata_eta_empate_s between 1 and 600 and fator_tortuosidade between 1 and 3
    and array_length(cascata_raio_degraus, 1) between 1 and 10
    and velocidade_moto_kmh > 0 and velocidade_carro_kmh > 0 and velocidade_van_kmh > 0 and velocidade_bike_kmh > 0);
exception when duplicate_object then null; end $$;

-- ── pedidos.buscando_desde ──────────────────────────────────────────────────────────────────
alter table public.pedidos add column if not exists buscando_desde timestamptz;
update public.pedidos set buscando_desde = coalesce(created_at, now())
 where status = 'buscando' and buscando_desde is null;

-- O app não escolhe o relógio da cascata: só o banco marca quando o pedido entra em 'buscando'.
-- (o sistema/cron pode gravar à vontade; nome com zz_ pra rodar depois do trg_guard_pedido_status)
create or replace function public.marcar_buscando_desde()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if eh_sistema() and new.buscando_desde is not null then return new; end if;
    new.buscando_desde := case when new.status = 'buscando' then now() else null end;
    return new;
  end if;
  if new.status = 'buscando' and old.status is distinct from 'buscando' then
    new.buscando_desde := now();
  elsif not eh_sistema() then
    new.buscando_desde := old.buscando_desde;
  end if;
  return new;
end; $$;
drop trigger if exists trg_zz_buscando_desde on public.pedidos;
create trigger trg_zz_buscando_desde before insert or update on public.pedidos
  for each row execute function public.marcar_buscando_desde();

-- ── estado da cascata: estágio (1, 2, 3) e raio atual em metros ──────────────────────────────
create or replace function public.cascata_estado(p_desde timestamptz)
returns table(estagio int, raio_m int, fim_estagio timestamptz)
language plpgsql stable security definer set search_path = public as $$
declare cf record; v_seg numeric; v_degraus int[]; v_idx int; v_n int;
begin
  select * into cf from config where id = 1;
  v_seg := extract(epoch from (now() - coalesce(p_desde, now())));
  v_degraus := coalesce(cf.cascata_raio_degraus, '{5000,8000,12000}') || coalesce(cf.raio_aceite_max_m, 15000);
  v_n := array_length(v_degraus, 1);
  if v_seg < cf.cascata_exclusiva_s then
    estagio := 1; v_idx := 1;
    fim_estagio := p_desde + make_interval(secs => cf.cascata_exclusiva_s);
  elsif v_seg < cf.cascata_exclusiva_s + cf.cascata_paralela_s then
    estagio := 2; v_idx := 2;
    fim_estagio := p_desde + make_interval(secs => cf.cascata_exclusiva_s + cf.cascata_paralela_s);
  else
    estagio := 3;
    v_idx := 3 + floor((v_seg - cf.cascata_exclusiva_s - cf.cascata_paralela_s) / cf.cascata_raio_passo_s)::int;
    fim_estagio := null;
  end if;
  raio_m := least(v_degraus[least(v_idx, v_n)], coalesce(cf.raio_aceite_max_m, 15000));
  return next;
end; $$;
revoke all on function public.cascata_estado(timestamptz) from public, anon, authenticated;

-- ── despacho ─────────────────────────────────────────────────────────────────────────────────
-- Devolve a 1ª oferta criada nesta chamada (ou null). Pode criar várias no estágio 2.
create or replace function public.ofertar_proximo(p_pedido_id uuid)
 returns uuid language plpgsql security definer set search_path to 'public'
as $function$
declare
  v_lat double precision; v_lng double precision; v_veic vehicle_type; v_status text; v_desde timestamptz;
  v_est int; v_raio int; v_cap int; v_ativas int; v_dur int; v_vel numeric; v_tort numeric; v_emp int;
  v_ent uuid; v_oferta uuid; v_primeira uuid; cf record;
  v_ponto geography;
begin
  select coleta_lat, coleta_lng, vehicle_type, status, coalesce(buscando_desde, created_at)
    into v_lat, v_lng, v_veic, v_status, v_desde
    from pedidos where id = p_pedido_id and entregador_id is null for update;
  if v_status is distinct from 'buscando' or v_lat is null or v_lng is null then return null; end if;

  select * into cf from config where id = 1;
  select e.estagio, e.raio_m into v_est, v_raio from cascata_estado(v_desde) e;
  if v_est >= 3 then return null; end if;   -- lista aberta: não há mais oferta dirigida

  v_cap := case when v_est = 1 then 1 else greatest(cf.cascata_paralela_n, 1) end;
  v_dur := case when v_est = 1 then cf.cascata_exclusiva_s else cf.cascata_paralela_s end;
  v_vel := case v_veic when 'moto' then cf.velocidade_moto_kmh when 'carro' then cf.velocidade_carro_kmh
                       when 'van' then cf.velocidade_van_kmh else cf.velocidade_bike_kmh end;
  v_tort := coalesce(cf.fator_tortuosidade, 1.3);
  v_emp := greatest(coalesce(cf.cascata_eta_empate_s, 30), 1);
  v_ponto := st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography;

  select count(*) into v_ativas from ofertas
   where pedido_id = p_pedido_id and status = 'ofertada' and expira_at > now();

  while v_ativas < v_cap loop
    select e.id into v_ent
      from entregadores e
     where e.is_online = true
       and not e.ofertas_pausadas
       and e.status = 'aprovado'
       and e.vehicle_type = v_veic
       and e.posicao is not null
       and e.ultima_posicao_at >= now() - interval '3 minutes'
       and st_dwithin(e.posicao, v_ponto, v_raio)
       and not exists (select 1 from ofertas o where o.pedido_id = p_pedido_id and o.entregador_id = e.id
                         and (o.ofertada_at >= v_desde or o.status = 'aceita'))
       and not exists (select 1 from ofertas o where o.entregador_id = e.id and o.status = 'ofertada' and o.expira_at > now())
       and not exists (select 1 from pedidos p2 where p2.entregador_id = e.id
                         and p2.status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega'))
     order by floor(st_distance(e.posicao, v_ponto) * v_tort / (v_vel / 3.6) / v_emp) asc,
              coalesce(e.rating, 4) desc,
              coalesce(e.abandonos, 0) + coalesce(e.cancel_pos_aceite, 0) asc,
              st_distance(e.posicao, v_ponto) asc
     limit 1
     for update of e skip locked;
    exit when v_ent is null;

    insert into ofertas (pedido_id, entregador_id, status, ofertada_at, expira_at)
      values (p_pedido_id, v_ent, 'ofertada', now(), now() + make_interval(secs => v_dur))
      returning id into v_oferta;
    v_primeira := coalesce(v_primeira, v_oferta);
    v_ativas := v_ativas + 1;
    v_ent := null;
  end loop;
  return v_primeira;
end;
$function$;
revoke all on function public.ofertar_proximo(uuid) from public, anon, authenticated;

-- Aceite da oferta dirigida. Trava o pedido antes de ler: 2 aceites ao mesmo tempo → 1 'ok', o outro 'ja-aceita'.
create or replace function public.aceitar_oferta(p_oferta_id uuid)
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped uuid; v_ped_veic vehicle_type; v_of_status oferta_status; v_exp timestamptz;
        v_posicao geography; v_pos_at timestamptz; v_lat double precision; v_lng double precision; v_max int;
        v_p_status text; v_p_ent uuid;
begin
  select id, vehicle_type, posicao, ultima_posicao_at into v_ent, v_ent_veic, v_posicao, v_pos_at
    from entregadores where profile_id = auth.uid() and status = 'aprovado' for update;
  if v_ent is null then return 'nao-aprovado'; end if;
  if exists (select 1 from pedidos where entregador_id = v_ent
             and status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')) then
    return 'ocupado';
  end if;

  select o.pedido_id into v_ped from ofertas o where o.id = p_oferta_id and o.entregador_id = v_ent;
  if v_ped is null then return 'expirada'; end if;
  select status, entregador_id, vehicle_type, coleta_lat, coleta_lng into v_p_status, v_p_ent, v_ped_veic, v_lat, v_lng
    from pedidos where id = v_ped for update;
  if v_p_ent is not null or v_p_status <> 'buscando' then
    return case when v_p_ent is not null and v_p_ent <> v_ent then 'ja-aceita' else 'indisponivel' end;
  end if;
  select status, expira_at into v_of_status, v_exp from ofertas where id = p_oferta_id;
  if v_of_status <> 'ofertada' or v_exp <= now() then return 'expirada'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;
  if v_posicao is null or v_pos_at is null or v_pos_at < now() - interval '5 minutes' then return 'sem-gps'; end if;
  select coalesce(raio_aceite_max_m, 15000) into v_max from config where id = 1;
  if v_lat is not null and v_lng is not null
     and not st_dwithin(v_posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, coalesce(v_max, 15000)) then
    return 'longe-da-coleta';
  end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = v_ped and status = 'buscando' and entregador_id is null;
  if not found then return 'ja-aceita'; end if;

  update ofertas set status = 'aceita', respondida_at = now() where id = p_oferta_id;
  update ofertas set status = 'expirada', respondida_at = now()
   where pedido_id = v_ped and status = 'ofertada' and id <> p_oferta_id;
  return 'ok';
end; $function$;
revoke all on function public.aceitar_oferta(uuid) from public, anon;
grant execute on function public.aceitar_oferta(uuid) to authenticated;

-- Aceite pela lista aberta: só no estágio 3 e dentro do raio atual da cascata
-- (quem tem oferta ativa daquele pedido pode aceitar por aqui também, com o teto do aceite).
create or replace function public.aceitar_corrida(p_pedido_id uuid)
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped_veic vehicle_type; v_online boolean; v_pos timestamptz;
        v_posicao geography; v_lat double precision; v_lng double precision; v_raio int; v_est int;
        v_p_status text; v_p_ent uuid; v_desde timestamptz; v_tem_oferta boolean;
begin
  select id, vehicle_type, is_online, ultima_posicao_at, posicao into v_ent, v_ent_veic, v_online, v_pos, v_posicao
    from entregadores where profile_id = auth.uid() and status = 'aprovado' for update;
  if v_ent is null then return 'nao-aprovado'; end if;
  if not coalesce(v_online, false) then return 'offline'; end if;
  if v_pos is null or v_pos < now() - interval '5 minutes' or v_posicao is null then return 'sem-gps'; end if;

  if exists (select 1 from pedidos where entregador_id = v_ent
             and status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')) then
    return 'ocupado';
  end if;

  select status, entregador_id, vehicle_type, coleta_lat, coleta_lng, coalesce(buscando_desde, created_at)
    into v_p_status, v_p_ent, v_ped_veic, v_lat, v_lng, v_desde
    from pedidos where id = p_pedido_id for update;
  if v_p_status is null then return 'indisponivel'; end if;
  if v_p_ent is not null then return case when v_p_ent <> v_ent then 'ja-aceita' else 'indisponivel' end; end if;
  if v_p_status <> 'buscando' then return 'indisponivel'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;

  v_tem_oferta := exists (select 1 from ofertas where pedido_id = p_pedido_id and entregador_id = v_ent
                           and status = 'ofertada' and expira_at > now());
  select e.estagio, e.raio_m into v_est, v_raio from cascata_estado(v_desde) e;
  if v_tem_oferta then
    select coalesce(raio_aceite_max_m, 15000) into v_raio from config where id = 1;
  elsif v_est < 3 then
    return 'em-oferta';   -- ainda na fase dirigida: só quem recebeu a oferta pega
  end if;
  if v_lat is not null and v_lng is not null
     and not st_dwithin(v_posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, v_raio) then
    return 'longe-da-coleta';
  end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = p_pedido_id and status = 'buscando' and entregador_id is null;
  if not found then return 'ja-aceita'; end if;

  update ofertas set status = 'aceita', respondida_at = now()
    where pedido_id = p_pedido_id and entregador_id = v_ent and status = 'ofertada';
  update ofertas set status = 'expirada', respondida_at = now()
    where pedido_id = p_pedido_id and status = 'ofertada';
  return 'ok';
end; $function$;
revoke all on function public.aceitar_corrida(uuid) from public, anon;
grant execute on function public.aceitar_corrida(uuid) to authenticated;

-- Lista aberta: só pedidos no estágio 3, do mesmo veículo, dentro do raio atual a partir do GPS do
-- entregador (online, GPS de até 5 min). Pausado continua vendo a lista (regra da 0082).
create or replace function public.listar_corridas_disponiveis()
 returns table(id uuid, coleta_endereco text, entrega_endereco text, coleta_lat double precision, coleta_lng double precision,
               distancia_km numeric, duracao_min integer, preco_entregador numeric, vehicle_type vehicle_type,
               created_at timestamp with time zone)
 language sql stable security definer set search_path to 'public'
as $function$
  select p.id, p.coleta_endereco, p.entrega_endereco, p.coleta_lat, p.coleta_lng,
         p.distancia_km, p.duracao_min, p.preco_entregador, p.vehicle_type, p.created_at
    from entregadores e
    join pedidos p on p.status = 'buscando' and p.entregador_id is null and p.vehicle_type = e.vehicle_type
    cross join lateral cascata_estado(coalesce(p.buscando_desde, p.created_at)) ce
   where e.profile_id = auth.uid() and e.status = 'aprovado' and e.is_online
     and e.posicao is not null and e.ultima_posicao_at >= now() - interval '5 minutes'
     and ce.estagio >= 3
     and p.coleta_lat is not null and p.coleta_lng is not null
     and st_dwithin(e.posicao, st_setsrid(st_makepoint(p.coleta_lng, p.coleta_lat), 4326)::geography, ce.raio_m)
   order by st_distance(e.posicao, st_setsrid(st_makepoint(p.coleta_lng, p.coleta_lat), 4326)::geography) asc;
$function$;
revoke all on function public.listar_corridas_disponiveis() from public, anon;
grant execute on function public.listar_corridas_disponiveis() to authenticated;

-- Oferta atual. 'duracao_s' = tempo real da oferta (20 s no estágio 1, 30 s no 2) pro contador da tela.
-- Sem oferta ativa, avisa quando a última oferta (até 20 s atrás) foi pega por outro: {"perdida": true}.
create or replace function public.minha_oferta_atual()
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare v_ent uuid; v_res jsonb;
begin
  select id into v_ent from entregadores where profile_id = auth.uid();
  if v_ent is null then return null; end if;

  update ofertas set status = 'expirada', respondida_at = now()
   where entregador_id = v_ent and status = 'ofertada' and expira_at <= now();

  select jsonb_build_object(
           'oferta_id', o.id,
           'pedido_id', p.id,
           'expira_at', o.expira_at,
           'segundos', greatest(0, round(extract(epoch from (o.expira_at - now())))),
           'duracao_s', greatest(1, round(extract(epoch from (o.expira_at - o.ofertada_at)))),
           'preco_entregador', p.preco_entregador,
           'vehicle_type', p.vehicle_type,
           'coleta_endereco', p.coleta_endereco,
           'coleta_lat', p.coleta_lat, 'coleta_lng', p.coleta_lng,
           'entrega_endereco', p.entrega_endereco,
           'entrega_lat', p.entrega_lat, 'entrega_lng', p.entrega_lng,
           'distancia_km', p.distancia_km, 'duracao_min', p.duracao_min
         )
    into v_res
  from ofertas o join pedidos p on p.id = o.pedido_id
  where o.entregador_id = v_ent and o.status = 'ofertada' and o.expira_at > now()
  order by o.ofertada_at desc limit 1;
  if v_res is not null then return v_res; end if;

  select jsonb_build_object('perdida', true, 'pedido_id', o.pedido_id)
    into v_res
    from ofertas o join pedidos p on p.id = o.pedido_id
   where o.entregador_id = v_ent and o.status = 'expirada' and o.respondida_at > now() - interval '20 seconds'
     and p.entregador_id is not null and p.entregador_id <> v_ent
   order by o.respondida_at desc limit 1;
  return v_res;
end;
$function$;
revoke all on function public.minha_oferta_atual() from public, anon;
grant execute on function public.minha_oferta_atual() to authenticated;

-- Cron (15 s): expira o que venceu e passa a cascata adiante em todo pedido 'buscando'.
create or replace function public.processar_ofertas()
 returns integer language plpgsql security definer set search_path to 'public'
as $function$
declare r record; n int := 0;
begin
  update ofertas set status = 'expirada', respondida_at = now()
   where status = 'ofertada' and expira_at <= now();
  for r in select p.id from pedidos p where p.status = 'buscando' and p.entregador_id is null loop
    if ofertar_proximo(r.id) is not null then n := n + 1; end if;
  end loop;
  return n;
end;
$function$;
revoke all on function public.processar_ofertas() from public, anon, authenticated;
