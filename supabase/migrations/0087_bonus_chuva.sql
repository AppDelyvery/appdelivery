-- 0087 · Bônus chuva
-- Fonte: Open-Meteo (precipitação "current" = soma dos 15 min anteriores, em mm; × config.clima_fator_mm_h = mm/h).
-- pg_cron a cada 10 min roda clima_ciclo(): lê a resposta pedida no ciclo anterior (pg_net é assíncrono),
-- grava a leitura e pede a próxima. A URL leva só latitude/longitude do centro da região e o campo pedido.
-- Liga com N leituras seguidas acima do limite (clima_liga_n), desliga com M abaixo (clima_desliga_n).
-- Fonte fora por clima_fonte_fora_min: o automático não liga, e o que estava ligado no automático desliga
-- (sem leitura não há como provar chuva, e quem paga é o lojista). Admin pleno pode forçar.
-- Valor: travado no INSERT do pedido (= confirmação da loja), soma em preco_total e preco_entregador,
-- NÃO entra no 80/20 (preco_plataforma intocado). 100% do entregador, pago pela loja.

-- ───────────── config ─────────────
alter table public.config
  add column if not exists chuva_leve_mm_h numeric(6,2) not null default 1,
  add column if not exists chuva_forte_mm_h numeric(6,2) not null default 5,
  add column if not exists bonus_chuva_leve numeric(10,2) not null default 1.50,
  add column if not exists bonus_chuva_forte numeric(10,2) not null default 3.00,
  add column if not exists clima_liga_n int not null default 2,
  add column if not exists clima_desliga_n int not null default 3,
  add column if not exists clima_fonte_fora_min int not null default 30,
  add column if not exists clima_fator_mm_h numeric(6,2) not null default 4;
alter table public.config drop constraint if exists config_chuva_ok;
alter table public.config add constraint config_chuva_ok check (
  chuva_leve_mm_h > 0 and chuva_forte_mm_h >= chuva_leve_mm_h
  and bonus_chuva_leve >= 0 and bonus_chuva_forte >= bonus_chuva_leve and bonus_chuva_forte <= 50
  and clima_liga_n between 1 and 12 and clima_desliga_n between 1 and 12
  and clima_fonte_fora_min between 10 and 720 and clima_fator_mm_h > 0);

-- ───────────── regiões e leituras ─────────────
create table if not exists public.clima_regioes (
  id serial primary key,
  nome text not null,
  lat double precision not null,
  lng double precision not null,
  raio_m int not null default 40000,
  ativo boolean not null default true,
  modo text not null default 'auto' check (modo in ('auto', 'ligado', 'desligado')),
  chuva_estado text not null default 'seco' check (chuva_estado in ('seco', 'leve', 'forte')),
  estado_desde timestamptz not null default now(),
  ultima_leitura_ok_at timestamptz,
  ultimo_request_id bigint,
  ultimo_request_at timestamptz
);
create table if not exists public.clima_leituras (
  id bigserial primary key,
  regiao_id int not null references public.clima_regioes(id) on delete cascade,
  lida_at timestamptz not null default now(),
  mm_h numeric(8,2),
  ok boolean not null default true,
  erro text
);
create index if not exists clima_leituras_regiao_idx on public.clima_leituras (regiao_id, id desc);

alter table public.clima_regioes enable row level security;
alter table public.clima_leituras enable row level security;
revoke all on public.clima_regioes, public.clima_leituras from anon, authenticated;
grant select on public.clima_regioes, public.clima_leituras to authenticated;
drop policy if exists clima_regioes_admin_sel on public.clima_regioes;
create policy clima_regioes_admin_sel on public.clima_regioes for select using (is_admin());
drop policy if exists clima_leituras_admin_sel on public.clima_leituras;
create policy clima_leituras_admin_sel on public.clima_leituras for select using (is_admin());

insert into public.clima_regioes (nome, lat, lng, raio_m)
select 'Palmas-TO', -10.18, -48.33, 40000
where not exists (select 1 from public.clima_regioes where nome = 'Palmas-TO');

-- ───────────── estado efetivo e valor ─────────────
create or replace function public.clima_nivel_efetivo(p_modo text, p_estado text)
 returns text language sql immutable
as $$
  select case p_modo when 'desligado' then 'seco'
                     when 'ligado' then case when p_estado = 'forte' then 'forte' else 'leve' end
                     else p_estado end
$$;

-- bônus que vale agora num ponto (região ativa mais próxima que cobre o ponto). 0 = sem bônus.
create or replace function public.bonus_chuva_vigente(p_lat double precision, p_lng double precision)
 returns numeric language plpgsql stable security definer set search_path to 'public'
as $function$
declare v_nivel text; v_leve numeric; v_forte numeric;
begin
  if p_lat is null or p_lng is null then return 0; end if;
  select clima_nivel_efetivo(r.modo, r.chuva_estado) into v_nivel
    from clima_regioes r
   where r.ativo
     and st_dwithin(st_setsrid(st_makepoint(r.lng, r.lat), 4326)::geography,
                    st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography, r.raio_m)
   order by st_distance(st_setsrid(st_makepoint(r.lng, r.lat), 4326)::geography,
                        st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography)
   limit 1;
  if v_nivel is null or v_nivel = 'seco' then return 0; end if;
  select bonus_chuva_leve, bonus_chuva_forte into v_leve, v_forte from config where id = 1;
  return case v_nivel when 'forte' then coalesce(v_forte, 0) else coalesce(v_leve, 0) end;
end;
$function$;
revoke all on function public.bonus_chuva_vigente(double precision, double precision) from public, anon;
grant execute on function public.bonus_chuva_vigente(double precision, double precision) to authenticated;

-- ───────────── histerese ─────────────
create or replace function public.clima_avaliar(p_regiao int)
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare r clima_regioes; c config; v_ult numeric[]; v_novo text; v_fora boolean;
        v_liga_leve boolean; v_liga_forte boolean; v_desl boolean; v_desl_forte boolean; v_n int; v_m int;
begin
  select * into r from clima_regioes where id = p_regiao for update;
  if not found then return null; end if;
  select * into c from config where id = 1;
  v_n := c.clima_liga_n; v_m := c.clima_desliga_n;
  v_fora := r.ultima_leitura_ok_at is null
            or r.ultima_leitura_ok_at < now() - make_interval(mins => c.clima_fonte_fora_min);

  select array_agg(mm_h order by id desc) into v_ult
    from (select id, mm_h from clima_leituras where regiao_id = p_regiao and ok and mm_h is not null
          order by id desc limit greatest(v_n, v_m)) s;
  v_ult := coalesce(v_ult, '{}');

  v_liga_leve  := cardinality(v_ult) >= v_n and (select bool_and(x >= c.chuva_leve_mm_h)  from unnest(v_ult[1:v_n]) x);
  v_liga_forte := cardinality(v_ult) >= v_n and (select bool_and(x >= c.chuva_forte_mm_h) from unnest(v_ult[1:v_n]) x);
  v_desl       := cardinality(v_ult) >= v_m and (select bool_and(x <  c.chuva_leve_mm_h)  from unnest(v_ult[1:v_m]) x);
  v_desl_forte := cardinality(v_ult) >= v_m and (select bool_and(x <  c.chuva_forte_mm_h) from unnest(v_ult[1:v_m]) x);

  v_novo := r.chuva_estado;
  if v_fora then
    v_novo := 'seco';
  elsif r.chuva_estado = 'seco' then
    v_novo := case when v_liga_forte then 'forte' when v_liga_leve then 'leve' else 'seco' end;
  elsif r.chuva_estado = 'leve' then
    v_novo := case when v_desl then 'seco' when v_liga_forte then 'forte' else 'leve' end;
  else
    v_novo := case when v_desl then 'seco' when v_desl_forte then 'leve' else 'forte' end;
  end if;

  if v_novo is distinct from r.chuva_estado then
    update clima_regioes set chuva_estado = v_novo, estado_desde = now() where id = p_regiao;
    perform auditar('clima_bonus_auto', 'clima_regiao:' || p_regiao, jsonb_build_object(
      'regiao', r.nome, 'de', r.chuva_estado, 'para', v_novo, 'modo', r.modo,
      'efetivo_antes', clima_nivel_efetivo(r.modo, r.chuva_estado),
      'efetivo_depois', clima_nivel_efetivo(r.modo, v_novo),
      'mm_h', v_ult[1], 'fonte_fora', v_fora, 'por', 'auto', 'at', now()));
  end if;
  return v_novo;
end;
$function$;
revoke all on function public.clima_avaliar(int) from public, anon, authenticated;

-- toda leitura gravada (cron ou teste) atualiza a saúde da fonte e reavalia a região
create or replace function public.clima_leitura_after()
 returns trigger language plpgsql security definer set search_path to 'public'
as $function$
begin
  if new.ok and new.mm_h is not null then
    update clima_regioes set ultima_leitura_ok_at = new.lida_at
     where id = new.regiao_id and (ultima_leitura_ok_at is null or ultima_leitura_ok_at < new.lida_at);
  end if;
  perform clima_avaliar(new.regiao_id);
  return new;
end;
$function$;
drop trigger if exists trg_clima_leitura on public.clima_leituras;
create trigger trg_clima_leitura after insert on public.clima_leituras
  for each row execute function public.clima_leitura_after();

-- ───────────── ciclo do cron ─────────────
create or replace function public.clima_ciclo()
 returns int language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare r record; v_resp record; v_mm numeric; v_fator numeric; v_req bigint; n int := 0;
begin
  select coalesce(clima_fator_mm_h, 4) into v_fator from config where id = 1;
  for r in select * from clima_regioes where ativo order by id loop
    if r.ultimo_request_id is not null then
      select * into v_resp from net._http_response where id = r.ultimo_request_id;
      if found then
        begin
          if v_resp.status_code = 200 and not coalesce(v_resp.timed_out, false) then
            v_mm := (v_resp.content::jsonb -> 'current' ->> 'precipitation')::numeric;
            if v_mm is null then raise exception 'resposta sem precipitation'; end if;
            insert into clima_leituras (regiao_id, mm_h, ok) values (r.id, round(v_mm * v_fator, 2), true);
          else
            insert into clima_leituras (regiao_id, ok, erro)
              values (r.id, false, left(coalesce(v_resp.error_msg, 'http ' || coalesce(v_resp.status_code::text, '?')), 200));
          end if;
        exception when others then
          insert into clima_leituras (regiao_id, ok, erro) values (r.id, false, left(sqlerrm, 200));
        end;
        update clima_regioes set ultimo_request_id = null where id = r.id;
      elsif r.ultimo_request_at < now() - interval '5 minutes' then
        insert into clima_leituras (regiao_id, ok, erro) values (r.id, false, 'sem resposta');
        update clima_regioes set ultimo_request_id = null where id = r.id;
      else
        perform clima_avaliar(r.id);
        continue; -- ainda esperando a resposta pedida
      end if;
    else
      perform clima_avaliar(r.id);
    end if;

    v_req := net.http_get(
      url := 'https://api.open-meteo.com/v1/forecast?latitude=' || round(r.lat::numeric, 2)
             || '&longitude=' || round(r.lng::numeric, 2) || '&current=precipitation',
      timeout_milliseconds := 8000);
    update clima_regioes set ultimo_request_id = v_req, ultimo_request_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$function$;
revoke all on function public.clima_ciclo() from public, anon, authenticated;

select cron.schedule('clima-chuva', '*/10 * * * *', $$select clima_ciclo()$$);

-- ───────────── admin ─────────────
create or replace function public.admin_clima_modo(p_regiao int, p_modo text)
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare r clima_regioes;
begin
  if not is_admin_pleno() then
    raise exception 'so-admin: so admin pleno muda o bonus chuva' using errcode = '42501';
  end if;
  if p_modo not in ('auto', 'ligado', 'desligado') then raise exception 'modo-invalido'; end if;
  select * into r from clima_regioes where id = p_regiao for update;
  if not found then return 'regiao-inexistente'; end if;
  if r.modo = p_modo then return 'ok'; end if;
  update clima_regioes set modo = p_modo where id = p_regiao;
  perform auditar('clima_bonus_modo', 'clima_regiao:' || p_regiao, jsonb_build_object(
    'regiao', r.nome, 'modo_de', r.modo, 'modo_para', p_modo, 'estado', r.chuva_estado,
    'efetivo_antes', clima_nivel_efetivo(r.modo, r.chuva_estado),
    'efetivo_depois', clima_nivel_efetivo(p_modo, r.chuva_estado),
    'mm_h', (select mm_h from clima_leituras where regiao_id = p_regiao and ok order by id desc limit 1),
    'por', auth.uid(), 'at', now()));
  return 'ok';
end;
$function$;
revoke all on function public.admin_clima_modo(int, text) from public, anon;
grant execute on function public.admin_clima_modo(int, text) to authenticated;

create or replace function public.admin_clima_status()
 returns jsonb language plpgsql stable security definer set search_path to 'public'
as $function$
declare v_fora_min int; v_leve numeric; v_forte numeric;
begin
  if not is_admin() then raise exception 'so-admin' using errcode = '42501'; end if;
  select clima_fonte_fora_min, bonus_chuva_leve, bonus_chuva_forte into v_fora_min, v_leve, v_forte from config where id = 1;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', r.id, 'nome', r.nome, 'modo', r.modo, 'estado', r.chuva_estado,
      'efetivo', clima_nivel_efetivo(r.modo, r.chuva_estado),
      'bonus', case clima_nivel_efetivo(r.modo, r.chuva_estado) when 'forte' then v_forte when 'leve' then v_leve else 0 end,
      'mm_h', (select l.mm_h from clima_leituras l where l.regiao_id = r.id and l.ok order by l.id desc limit 1),
      'ultima_leitura_ok_at', r.ultima_leitura_ok_at,
      'fonte_fora', r.ultima_leitura_ok_at is null or r.ultima_leitura_ok_at < now() - make_interval(mins => v_fora_min),
      'pode_mudar', is_admin_pleno()) order by r.id)
    from clima_regioes r where r.ativo), '[]'::jsonb);
end;
$function$;
revoke all on function public.admin_clima_status() from public, anon;
grant execute on function public.admin_clima_status() to authenticated;

-- ───────────── pedido ─────────────
alter table public.pedidos add column if not exists bonus_chuva_valor numeric(10,2) not null default 0;
-- o bônus que a loja VIU na tela ao confirmar. Regra: a loja paga o que viu. Se o vigente no INSERT
-- for outro (ex.: chuva passou de leve pra forte no meio), o guard aborta com 'bonus-mudou:<novo>'
-- e nada é cobrado. O app sempre manda; na API é opcional (sem ele vale o vigente, a cotação já informa).
alter table public.pedidos add column if not exists bonus_chuva_esperado numeric(10,2);
grant select (bonus_chuva_valor, bonus_chuva_esperado) on public.pedidos to authenticated;

-- guard: corpo de produção (0072/0084) + bônus travado no INSERT, fora do 80/20
create or replace function public.guard_pedido_status()
 returns trigger language plpgsql set search_path to 'public'
as $function$
declare v_preco jsonb; v_reta numeric; v_ativo boolean; v_bonus numeric;
begin
  if tg_op = 'INSERT' then
    select ativo into v_ativo from estabelecimentos where id = new.estabelecimento_id;
    if v_ativo is false then raise exception 'negocio-suspenso'; end if;

    -- campos de sistema: o cliente nunca escolhe (status, entregador, código, token, risco)
    if not eh_sistema() then
      new.status := 'buscando';
      new.entregador_id := null;
      new.aceito_at := null; new.coletado_at := null; new.entregue_at := null;
      new.codigo_entrega := lpad(floor(random() * 10000)::int::text, 4, '0');
      new.codigo_tentativas := 0;
      new.tracking_token := gen_random_uuid();
      new.em_risco := false; new.risco_at := null; new.risco_motivo := null;
      new.created_at := now();
    end if;

    -- preço: SEMPRE recalculado aqui (vale para app, API e admin). Extras com teto, distância com piso físico.
    new.paradas_extras := least(5, greatest(0, coalesce(new.paradas_extras, 0)));
    new.minutos_espera := least(60, greatest(0, coalesce(new.minutos_espera, 0)));
    if new.coleta_lat is not null and new.coleta_lng is not null
       and new.entrega_lat is not null and new.entrega_lng is not null then
      v_reta := 2 * 6371 * asin(sqrt(
        power(sin(radians(new.entrega_lat - new.coleta_lat) / 2), 2)
        + cos(radians(new.coleta_lat)) * cos(radians(new.entrega_lat))
          * power(sin(radians(new.entrega_lng - new.coleta_lng) / 2), 2)));
    end if;
    new.distancia_km := round(greatest(coalesce(new.distancia_km, 0), coalesce(v_reta, 0))::numeric, 3);
    v_preco := preco_por_config(coalesce(new.vehicle_type, 'moto'), new.distancia_km,
                                new.paradas_extras, new.minutos_espera);
    -- bônus chuva: vale o do momento da confirmação, no ponto de coleta. 100% entregador, a loja paga.
    v_bonus := round(coalesce(bonus_chuva_vigente(new.coleta_lat, new.coleta_lng), 0)::numeric, 2);
    -- a loja paga o que viu: esperado informado e diferente do vigente = aborta (nenhum débito sai)
    if new.bonus_chuva_esperado is not null and round(new.bonus_chuva_esperado, 2) <> v_bonus then
      raise exception 'bonus-mudou:%', to_char(v_bonus, 'FM999990.00')
        using detail = 'o bonus chuva mudou para R$ ' || to_char(v_bonus, 'FM999990.00') || '; confirme de novo';
    end if;
    new.bonus_chuva_valor := v_bonus;
    new.preco_total      := (v_preco->>'total')::numeric + new.bonus_chuva_valor;
    new.preco_entregador := (v_preco->>'entregador')::numeric + new.bonus_chuva_valor;
    new.preco_plataforma := (v_preco->>'plataforma')::numeric;
    return new;
  end if;

  -- UPDATE
  if is_admin() then return new; end if;
  if not eh_sistema() then
    raise exception 'pedido so muda pelas funcoes do sistema';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'rascunho'          and new.status = 'cancelado')   -- rascunho→buscando pularia a cobrança (DIN-05)
    or (old.status = 'buscando'          and new.status in ('aceito', 'cancelado'))
    or (old.status = 'aceito'            and new.status in ('a_caminho_coleta', 'coletado', 'buscando', 'cancelado'))
    or (old.status = 'a_caminho_coleta'  and new.status in ('coletado', 'buscando', 'cancelado'))
    or (old.status = 'coletado'          and new.status in ('a_caminho_entrega', 'entregue', 'cancelado'))
    or (old.status = 'a_caminho_entrega' and new.status in ('entregue', 'cancelado'))
  ) then
    -- entregue e cancelado são terminais: não reabre, não repete entrega (replay), não refaz estorno
    raise exception 'transicao-invalida % -> %', old.status, new.status;
  end if;
  return new;
end; $function$;

-- operador (admin não pleno) não mexe no bônus: corpo de produção + bonus_chuva_valor
create or replace function public.guard_dinheiro_pleno()
 returns trigger language plpgsql set search_path to 'public'
as $function$
declare v_cols text[]; v_c text;
begin
  if eh_sistema() or not is_admin() or is_admin_pleno() then return new; end if;
  v_cols := case tg_table_name
    when 'pedidos' then array['preco_total','preco_entregador','preco_plataforma','espera_extra_min','espera_extra_valor',
                              'valor_declarado','minutos_espera','paradas_extras','distancia_km','vehicle_type','estabelecimento_id',
                              'bonus_chuva_valor','bonus_chuva_esperado']
    when 'estabelecimentos' then array['saldo_carteira','asaas_customer_id']
    when 'entregadores' then array['saldo','asaas_subconta_id']
    else array[]::text[] end;
  foreach v_c in array v_cols loop
    if (to_jsonb(new) -> v_c) is distinct from (to_jsonb(old) -> v_c) then
      raise exception 'so-admin: operador nao altera %', v_c using errcode = '42501';
    end if;
  end loop;
  -- status e entregador também são dinheiro: 'entregue' dispara creditar_entregador, 'cancelado'
  -- dispara estornar_pedido, e trocar o entregador muda quem recebe. Operador usa as RPCs do
  -- despacho (admin_reatribuir_pedido / admin_cancelar_pedido), que rodam como sistema.
  if tg_table_name = 'pedidos' then
    if new.entregador_id is distinct from old.entregador_id then
      raise exception 'so-admin: operador nao troca o entregador (use reatribuir)' using errcode = '42501';
    end if;
    if new.status is distinct from old.status and new.status::text in ('entregue', 'cancelado') then
      raise exception 'so-admin: operador nao marca % direto', new.status using errcode = '42501';
    end if;
  end if;
  return new;
end; $function$;

-- ───────────── extrato da loja ─────────────
alter table public.carteira_transacoes add column if not exists descricao text;

-- débito: frete e bônus em linhas separadas (mesmo total, mesmo saldo checado)
create or replace function public.cobrar_pedido()
 returns trigger language plpgsql security definer set search_path = public
as $function$
declare v_saldo numeric; v_ativa boolean; v_bonus numeric;
begin
  select cobranca_ativa into v_ativa from config where id = 1;
  if v_ativa is not true then return new; end if;
  if new.status <> 'buscando' then return new; end if;
  select coalesce(saldo_carteira, 0) into v_saldo from estabelecimentos where id = new.estabelecimento_id for update;
  if v_saldo < new.preco_total then
    raise exception 'saldo-insuficiente';
  end if;
  v_bonus := least(greatest(coalesce(new.bonus_chuva_valor, 0), 0), new.preco_total);
  update estabelecimentos set saldo_carteira = saldo_carteira - new.preco_total where id = new.estabelecimento_id;
  insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id, descricao)
    values (new.estabelecimento_id, 'debito', new.preco_total - v_bonus, new.id, 'Entrega');
  if v_bonus > 0 then
    insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id, descricao)
      values (new.estabelecimento_id, 'debito', v_bonus, new.id, 'Bônus chuva');
  end if;
  return new;
end; $function$;

-- estorno: mesmo cálculo da 0058; a parte do bônus volta numa linha própria
create or replace function public.estornar_pedido()
 returns trigger language plpgsql security definer set search_path = public
as $function$
declare v_ativa boolean; v_liq numeric; v_por text; v_fee numeric := 0; v_taxa numeric; v_bonus numeric; v_volta numeric;
begin
  select cobranca_ativa into v_ativa from config where id = 1;
  if v_ativa is not true then return new; end if;

  if new.status = 'cancelado' and old.status is distinct from 'cancelado' then
    select coalesce(sum(case when tipo = 'debito' then valor else -valor end), 0) into v_liq
      from carteira_transacoes where pedido_id = new.id;

    if v_liq > 0 then
      -- taxa só quando QUEM cancelou foi o lojista e havia entregador designado
      select por into v_por from cancelamentos where pedido_id = new.id order by created_at desc limit 1;
      if v_por = 'estabelecimento' and old.entregador_id is not null
         and old.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega') then
        select coalesce(taxa_cancelamento, 0) into v_taxa from config where id = 1;
        v_fee := least(greatest(v_taxa, 0), v_liq);
      end if;

      -- estorna o lojista (líquido menos a taxa); o bônus cobrado volta inteiro e com rótulo próprio
      v_volta := v_liq - v_fee;
      if v_volta > 0 then
        select coalesce(sum(valor), 0) into v_bonus from carteira_transacoes
         where pedido_id = new.id and tipo = 'debito' and descricao = 'Bônus chuva';
        v_bonus := least(v_bonus, v_volta);
        update estabelecimentos set saldo_carteira = saldo_carteira + v_volta where id = new.estabelecimento_id;
        if v_volta - v_bonus > 0 then
          insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id, descricao)
            values (new.estabelecimento_id, 'credito', v_volta - v_bonus, new.id, 'Estorno de entrega');
        end if;
        if v_bonus > 0 then
          insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id, descricao)
            values (new.estabelecimento_id, 'credito', v_bonus, new.id, 'Estorno bônus chuva');
        end if;
      end if;

      -- compensa o entregador deslocado
      if v_fee > 0 then
        update entregadores set saldo = coalesce(saldo, 0) + v_fee where id = old.entregador_id;
        insert into pagamentos (pedido_id, metodo, valor, taxa, status, pago_at)
          values (new.id, 'compensacao', v_fee, 0, 'pago', now());
      end if;
    end if;
  end if;
  return new;
end; $function$;

drop function if exists public.minhas_transacoes_carteira();
create function public.minhas_transacoes_carteira()
 returns table(tipo text, valor numeric, pedido_id uuid, created_at timestamptz, descricao text)
 language sql stable security definer set search_path to 'public'
as $function$
  select t.tipo, t.valor, t.pedido_id, t.created_at, t.descricao
  from carteira_transacoes t
  where estab_pleno() and t.estabelecimento_id = estab_do_usuario()
  order by t.created_at desc
  limit 100;
$function$;
revoke all on function public.minhas_transacoes_carteira() from public, anon;
grant execute on function public.minhas_transacoes_carteira() to authenticated;

-- ───────────── oferta e push mostram o bônus ─────────────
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
           'bonus_chuva', p.bonus_chuva_valor,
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

-- push da oferta: corpo de produção (0083) + menção ao bônus
create or replace function public.subs_do_evento(p_secret text, p_tipo text, p_id uuid)
 returns table(endpoint text, p256dh text, auth text, titulo text, corpo text, url text)
 language plpgsql security definer set search_path to 'public'
as $function$
declare v_secret text; v_status text; v_preco numeric; v_bonus numeric; v_estab uuid; v_ent_profile uuid; v_tol int;
begin
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_secret is null or p_secret is null or p_secret <> v_secret then return; end if;

  if p_tipo = 'oferta' then
    select e.profile_id, p.preco_entregador, p.bonus_chuva_valor
      into v_ent_profile, v_preco, v_bonus
      from ofertas o join entregadores e on e.id = o.entregador_id
                     join pedidos p on p.id = o.pedido_id
     where o.id = p_id;
    if v_ent_profile is null then return; end if;
    return query
      select s.endpoint, s.p256dh, s.auth,
             'Nova entrega pra você'::text,
             ('Você recebe R$ ' || to_char(coalesce(v_preco,0), 'FM999990D00')
               || case when coalesce(v_bonus, 0) > 0
                       then ' (inclui bônus chuva R$ ' || to_char(v_bonus, 'FM999990D00') || ')' else '' end
               || ' — toque pra aceitar')::text,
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
end; $function$;

-- ───────────── API ─────────────
-- cotação: mesma conta do pedido (preço + bônus do ponto de coleta; sem ponto, o da loja)
drop function if exists public.cotar_via_api(text, numeric);
create or replace function public.cotar_via_api(p_key text, p_dist numeric,
                                                p_lat double precision default null, p_lng double precision default null)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare v_est uuid; v_lat double precision; v_lng double precision; v_bonus numeric; v_m jsonb; v_c jsonb; v_v jsonb;
begin
  perform public.rl_consumir('cot:' || md5(coalesce(p_key, '')), 60, 60);
  select c.estabelecimento_id into v_est from chaves_api c
   where c.key_hash = hash_chave(p_key) and c.ativa = true;
  if v_est is null then raise exception 'chave invalida'; end if;
  v_lat := p_lat; v_lng := p_lng;
  if v_lat is null or v_lng is null then
    select lat, lng into v_lat, v_lng from estabelecimentos where id = v_est;
  end if;
  v_bonus := coalesce(bonus_chuva_vigente(v_lat, v_lng), 0);
  v_m := preco_por_config('moto', p_dist, 0, 0); v_c := preco_por_config('carro', p_dist, 0, 0); v_v := preco_por_config('van', p_dist, 0, 0);
  return jsonb_build_object(
    'distancia_km', p_dist,
    'bonus_chuva', v_bonus,
    'moto',  v_m || jsonb_build_object('total', (v_m->>'total')::numeric + v_bonus, 'entregador', (v_m->>'entregador')::numeric + v_bonus),
    'carro', v_c || jsonb_build_object('total', (v_c->>'total')::numeric + v_bonus, 'entregador', (v_c->>'entregador')::numeric + v_bonus),
    'van',   v_v || jsonb_build_object('total', (v_v->>'total')::numeric + v_bonus, 'entregador', (v_v->>'entregador')::numeric + v_bonus)
  );
end;
$function$;
revoke all on function public.cotar_via_api(text, numeric, double precision, double precision) from public;
grant execute on function public.cotar_via_api(text, numeric, double precision, double precision) to anon, authenticated, service_role;

-- criar via API: devolve o preço GRAVADO (com bônus), não o pré-cálculo
create or replace function public.criar_pedido_via_api(p_key text, p_dados jsonb)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare v_est uuid; v_id uuid; v_tok uuid; v_ativo boolean; v_veh vehicle_type; v_dist numeric;
        v_preco jsonb; v_paradas int; v_espera int; v_total numeric; v_bonus numeric;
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
    preco_total, preco_entregador, preco_plataforma, bonus_chuva_esperado, status
  ) values (
    v_est,
    p_dados->>'coleta_endereco', (p_dados->>'coleta_lat')::float8, (p_dados->>'coleta_lng')::float8,
    p_dados->>'entrega_endereco', (p_dados->>'entrega_lat')::float8, (p_dados->>'entrega_lng')::float8,
    p_dados->>'cliente_final_nome', p_dados->>'cliente_final_telefone', p_dados->>'descricao',
    nullif(p_dados->>'valor_declarado','')::numeric,
    v_veh, v_dist, nullif(p_dados->>'duracao_min','')::int, v_paradas, v_espera,
    (v_preco->>'total')::numeric, (v_preco->>'entregador')::numeric, (v_preco->>'plataforma')::numeric,
    nullif(p_dados->>'bonus_chuva_esperado', '')::numeric, -- opcional: diferente do vigente = 'bonus-mudou' (409)
    'buscando'
  ) returning id, tracking_token, preco_total, bonus_chuva_valor into v_id, v_tok, v_total, v_bonus;

  return jsonb_build_object('pedido_id', v_id, 'tracking_token', v_tok,
    'preco_total', v_total, 'bonus_chuva', v_bonus, 'vehicle_type', v_veh);
end;
$function$;

-- ───────────── margem do financeiro (corpo da 0053) ─────────────
-- o bônus chuva é repasse 100% (loja → entregador): sai do denominador da margem, senão a chuva
-- "derruba" a margem sem a plataforma ter ganho ou perdido nada. fretes_entregues segue o bruto movimentado.
create or replace function public.composicao_financeira() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_passivo_loja numeric; v_passivo_ent numeric; v_take numeric; v_fretes numeric; v_bonus numeric; v_n_entregue int;
  v_n_recargas int; v_recargas_total numeric; v_n_saques int; v_saques_total numeric; v_saques_proc numeric;
  v_taxa_recarga numeric; v_taxa_rec_total numeric; v_base_margem numeric;
begin
  if not is_admin() then return null; end if;
  select coalesce(taxa_recarga_asaas, 1.99) into v_taxa_recarga from config where id = 1;

  select coalesce(sum(saldo_carteira), 0) into v_passivo_loja from estabelecimentos;
  select coalesce(sum(saldo), 0)          into v_passivo_ent  from entregadores;
  select coalesce(sum(preco_plataforma), 0), coalesce(sum(preco_total), 0), coalesce(sum(bonus_chuva_valor), 0), count(*)
    into v_take, v_fretes, v_bonus, v_n_entregue from pedidos where status = 'entregue';
  select count(*), coalesce(sum(valor), 0) into v_n_recargas, v_recargas_total from recargas where status = 'pago';
  select count(*), coalesce(sum(valor), 0) into v_n_saques, v_saques_total from saques;
  select coalesce(sum(valor), 0) into v_saques_proc from saques where status = 'processando';
  v_taxa_rec_total := v_n_recargas * v_taxa_recarga;
  v_base_margem := v_fretes - v_bonus;                                                        -- frete sem o repasse

  return jsonb_build_object(
    'passivo_lojistas',     v_passivo_loja,
    'passivo_entregadores', v_passivo_ent,
    'caixa_liquido',        round((v_take - v_taxa_rec_total)::numeric, 2),
    'total_em_conta',       round((v_passivo_loja + v_passivo_ent + (v_take - v_taxa_rec_total))::numeric, 2),
    'take_bruto',           round(v_take::numeric, 2),
    'taxa_recargas',        round(v_taxa_rec_total::numeric, 2),
    'margem_pct',           case when v_base_margem > 0 then round(((v_take - v_taxa_rec_total) / v_base_margem * 100)::numeric, 1) else 0 end,
    'fretes_entregues',     round(v_fretes::numeric, 2),
    'bonus_chuva_repassado', round(v_bonus::numeric, 2),
    'n_entregues',          v_n_entregue,
    'recargas_total',       round(v_recargas_total::numeric, 2),
    'n_recargas',           v_n_recargas,
    'saques_total',         round(v_saques_total::numeric, 2),
    'n_saques',             v_n_saques,
    'saques_processando',   round(v_saques_proc::numeric, 2),
    'taxa_recarga_unit',    v_taxa_recarga
  );
end; $$;
grant execute on function public.composicao_financeira() to authenticated;
