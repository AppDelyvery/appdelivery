-- Onda 2 · limite de requisições (auditoria R5/R7: API por chave e RPCs por token sem rate limit;
-- o Mapbox era chamado antes de validar a chave). O limite fica NO BANCO: vale também para quem chama
-- o PostgREST direto com a anon key, sem passar pelas rotas do Next. Janela fixa de 60 s por balde.

create table if not exists public.rate_limit (
  chave text not null,
  janela timestamptz not null,
  n int not null default 0,
  primary key (chave, janela)
);
alter table public.rate_limit enable row level security;
revoke all on public.rate_limit from public, anon, authenticated;

create or replace function public.rl_consumir(p_chave text, p_limite int, p_janela_s int)
returns void language plpgsql volatile security definer set search_path = public as $$
declare
  v_j timestamptz := to_timestamp(floor(extract(epoch from now()) / p_janela_s) * p_janela_s);
  v_n int;
begin
  insert into rate_limit as r (chave, janela, n) values (p_chave, v_j, 1)
  on conflict (chave, janela) do update set n = r.n + 1
  returning n into v_n;
  if v_n > p_limite then
    raise exception 'limite de requisicoes excedido' using errcode = 'P0429';
  end if;
  if random() < 0.01 then
    delete from rate_limit where janela < now() - interval '1 hour';
  end if;
end;
$$;
revoke all on function public.rl_consumir(text, int, int) from public, anon, authenticated;

-- pré-checagem das rotas /api/v1: valida a chave (e conta) ANTES de gastar Mapbox
create or replace function public.checar_chave_api(p_key text)
returns boolean language plpgsql volatile security definer set search_path = public, extensions as $$
begin
  perform rl_consumir('pre:' || md5(coalesce(p_key, '')), 120, 60);
  return exists (select 1 from chaves_api c where c.key_hash = hash_chave(p_key) and c.ativa = true);
end;
$$;
revoke all on function public.checar_chave_api(text) from public;
grant execute on function public.checar_chave_api(text) to anon, authenticated;

-- cotar_via_api: 60/min por chave
CREATE OR REPLACE FUNCTION public.cotar_via_api(p_key text, p_dist numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
  declare v_est uuid;
  begin
    perform public.rl_consumir('cot:' || md5(coalesce(p_key, '')), 60, 60);
    select c.estabelecimento_id into v_est from chaves_api c
     where c.key_hash = hash_chave(p_key) and c.ativa = true;
    if v_est is null then raise exception 'chave invalida'; end if;
    return jsonb_build_object(
      'distancia_km', p_dist,
      'moto', preco_por_config('moto', p_dist),
      'carro', preco_por_config('carro', p_dist),
      'van', preco_por_config('van', p_dist)
    );
  end;
  $function$;

-- criar_pedido_via_api: 30/min por chave
CREATE OR REPLACE FUNCTION public.criar_pedido_via_api(p_key text, p_dados jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare v_est uuid; v_id uuid; v_tok uuid; v_ativo boolean; v_veh vehicle_type; v_dist numeric;
        v_preco jsonb; v_paradas int; v_espera int;
begin
  perform public.rl_consumir('ped:' || md5(coalesce(p_key, '')), 30, 60);
  if pg_column_size(p_dados) > 16384 then raise exception 'dados grandes demais'; end if;
  select c.estabelecimento_id into v_est from chaves_api c
   where c.key_hash = hash_chave(p_key) and c.ativa = true;
  if v_est is null then raise exception 'chave invalida'; end if;

  select ativo into v_ativo from estabelecimentos where id = v_est;
  if v_ativo is false then raise exception 'estabelecimento suspenso'; end if;

  update chaves_api set last_used_at = now() where key_hash = hash_chave(p_key);

  v_veh := coalesce((p_dados->>'vehicle_type')::vehicle_type, 'moto');
  v_dist := nullif(p_dados->>'distancia_km','')::numeric;
  v_paradas := coalesce(nullif(p_dados->>'paradas_extras','')::int, 0);
  v_espera := coalesce(nullif(p_dados->>'minutos_espera','')::int, 0);
  v_preco := preco_por_config(v_veh, v_dist, v_paradas, v_espera);

  insert into pedidos (
    estabelecimento_id, coleta_endereco, coleta_lat, coleta_lng,
    entrega_endereco, entrega_lat, entrega_lng,
    cliente_final_nome, cliente_final_telefone, descricao, valor_declarado,
    vehicle_type, distancia_km, duracao_min, paradas_extras, minutos_espera,
    preco_total, preco_entregador, preco_plataforma, status
  ) values (
    v_est,
    p_dados->>'coleta_endereco', (p_dados->>'coleta_lat')::float8, (p_dados->>'coleta_lng')::float8,
    p_dados->>'entrega_endereco', (p_dados->>'entrega_lat')::float8, (p_dados->>'entrega_lng')::float8,
    p_dados->>'cliente_final_nome', p_dados->>'cliente_final_telefone', p_dados->>'descricao',
    nullif(p_dados->>'valor_declarado','')::numeric,
    v_veh, v_dist, nullif(p_dados->>'duracao_min','')::int, v_paradas, v_espera,
    (v_preco->>'total')::numeric, (v_preco->>'entregador')::numeric, (v_preco->>'plataforma')::numeric,
    'buscando'
  ) returning id, tracking_token into v_id, v_tok;

  return jsonb_build_object('pedido_id', v_id, 'tracking_token', v_tok,
    'preco_total', (v_preco->>'total')::numeric, 'vehicle_type', v_veh);
end;
$function$;

-- status_via_api: 120/min por chave
CREATE OR REPLACE FUNCTION public.status_via_api(p_key text, p_pedido_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare v_est uuid; v_res jsonb;
begin
  perform public.rl_consumir('st:' || md5(coalesce(p_key, '')), 120, 60);
  select c.estabelecimento_id into v_est from chaves_api c
   where c.key_hash = hash_chave(p_key) and c.ativa = true;
  if v_est is null then raise exception 'chave invalida'; end if;

  select jsonb_build_object(
           'pedido_id', p.id, 'status', p.status, 'tracking_token', p.tracking_token,
           'aceito_at', p.aceito_at, 'coletado_at', p.coletado_at, 'entregue_at', p.entregue_at,
           'entregador', case when en.id is null then null else jsonb_build_object(
             'nome', en.nome, 'vehicle_type', en.vehicle_type, 'placa', en.placa) end
         ) into v_res
  from pedidos p left join entregadores en on en.id = p.entregador_id
  where p.id = p_pedido_id and p.estabelecimento_id = v_est;
  if v_res is null then raise exception 'pedido nao encontrado'; end if;
  return v_res;
end;
$function$;

-- get_rastreio_publico: 120/min por link
CREATE OR REPLACE FUNCTION public.get_rastreio_publico(p_token uuid)
 RETURNS TABLE(status pedido_status, entregador_nome text, entregador_veiculo vehicle_type, entregador_placa text, entregador_rating numeric, entregador_verificado boolean, lat double precision, lng double precision, atualizado timestamp with time zone, codigo_entrega text, entregue_at timestamp with time zone, comprovante_foto text, comprovante_assinatura text, coleta_lat double precision, coleta_lng double precision, entrega_lat double precision, entrega_lng double precision)
 LANGUAGE sql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select public.rl_consumir('ras:' || p_token, 120, 60);
  with p as (
    select p.*,
           p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega') as em_andamento,
           case p.status
             when 'entregue' then coalesce(p.entregue_at, p.created_at)
             when 'cancelado' then coalesce((select max(c.created_at) from cancelamentos c where c.pedido_id = p.id), p.created_at)
           end as fim
      from pedidos p
     where p.tracking_token = p_token
  )
  select p.status, e.nome, e.vehicle_type,
         case when p.em_andamento then e.placa end,
         e.rating, (e.status = 'aprovado'),
         case when p.em_andamento then r.lat end, case when p.em_andamento then r.lng end,
         case when p.em_andamento then r.created_at end,
         case when p.em_andamento then p.codigo_entrega end,
         p.entregue_at,
         null::text, null::text,
         p.coleta_lat, p.coleta_lng, p.entrega_lat, p.entrega_lng
    from p
    left join entregadores e on e.id = p.entregador_id
    left join lateral (select lat, lng, created_at from rastreios where pedido_id = p.id order by created_at desc limit 1) r on true
   where p.fim is null or p.fim > now() - interval '48 hours';
$function$;

-- ler_mensagens_rastreio: 120/min por link
CREATE OR REPLACE FUNCTION public.ler_mensagens_rastreio(p_token uuid)
 RETURNS TABLE(autor_papel text, texto text, created_at timestamp with time zone)
 LANGUAGE sql
 VOLATILE SECURITY DEFINER
AS $function$
  select public.rl_consumir('msgl:' || p_token, 120, 60);
  select m.autor_papel, m.texto, m.created_at
  from mensagens m join pedidos p on p.id = m.pedido_id
  where p.tracking_token = p_token
  order by m.created_at;
$function$;

-- enviar_mensagem_rastreio: 10/min por link
CREATE OR REPLACE FUNCTION public.enviar_mensagem_rastreio(p_token uuid, p_texto text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
declare pid uuid;
begin
  perform public.rl_consumir('msge:' || p_token, 10, 60);
  select id into pid from pedidos where tracking_token = p_token;
  if pid is null then raise exception 'token invalido'; end if;
  if p_texto is null or length(p_texto) < 1 or length(p_texto) > 1000 then raise exception 'texto invalido'; end if;
  insert into mensagens (pedido_id, autor_papel, texto) values (pid, 'cliente_final', p_texto);
end;
$function$;

-- avaliar_por_token: 5/min por link
CREATE OR REPLACE FUNCTION public.avaliar_por_token(p_token uuid, p_nota integer, p_comentario text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_ped uuid; v_ent uuid; v_status text; v_media numeric;
begin
  perform public.rl_consumir('aval:' || p_token, 5, 60);
  if p_nota < 1 or p_nota > 5 then return 'nota-invalida'; end if;
  select id, entregador_id, status into v_ped, v_ent, v_status from pedidos where tracking_token = p_token;
  if v_ped is null then return 'pedido-nao-encontrado'; end if;
  if v_status <> 'entregue' then return 'status-invalido'; end if;
  if char_length(coalesce(p_comentario, '')) > 1000 then return 'texto-longo'; end if;
  insert into avaliacoes (pedido_id, nota, comentario, de_papel)
    values (v_ped, p_nota, nullif(trim(p_comentario), ''), 'cliente')
    on conflict (pedido_id, de_papel) do nothing;   -- avalia uma vez; o link não reescreve a nota
  if not found then return 'ja-avaliado'; end if;
  if v_ent is not null then
    select round(avg(a.nota)::numeric, 1) into v_media from avaliacoes a join pedidos p on p.id = a.pedido_id
      where p.entregador_id = v_ent and a.de_papel in ('estabelecimento', 'cliente') and a.created_at < current_date;
    update entregadores set rating = coalesce(v_media, 5.0) where id = v_ent;
  end if;
  return 'ok';
end; $function$;

-- abrir_disputa_rastreio: 5/min por link
CREATE OR REPLACE FUNCTION public.abrir_disputa_rastreio(p_token uuid, p_tipo text, p_descricao text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid; v_status text;
begin
  perform public.rl_consumir('disp:' || p_token, 5, 60);
  select id, status into pid, v_status from pedidos where tracking_token = p_token;
  if pid is null then return 'token-invalido'; end if;
  if v_status not in ('entregue', 'cancelado') then return 'status-invalido'; end if;
  if length(coalesce(btrim(p_descricao), '')) < 1 then return 'descricao-vazia'; end if;
  if char_length(p_descricao) > 2000 or char_length(coalesce(p_tipo, '')) > 40 then return 'texto-longo'; end if;
  if exists (select 1 from disputas where pedido_id = pid and status = 'aberta') then return 'ja-aberta'; end if;
  insert into disputas (pedido_id, papel, tipo, descricao) values (pid, 'cliente_final', p_tipo, p_descricao);
  return 'ok';
end; $function$;
