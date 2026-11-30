-- 0089 · Proteção (motor fase agora · item 4): o "auto-regenerativo" mínimo.
--
-- 1. Config versionada: toda mudança em `config` grava um retrato em `config_versoes`
--    (versão, json, quem, quando, status pendente | boa | ruim). config_restaurar(versao) volta
--    a config inteira para aquele retrato (nunca uma versão ruim): só admin pleno ou o sistema.
-- 2. Registro de ofertas: cada oferta da cascata (0086) vira uma linha em `oferta_eventos`
--    (pedido, entregador, estágio, raio, enviada_at, resposta e tempo até responder). Entra por
--    TRIGGER em `ofertas`: as funções da 0086 não mudam uma linha, e o log nunca derruba a oferta.
-- 3. Métricas por janela: vigia_metricas(ini, fim) → tempo até aceite (média e p90), pedidos sem
--    entregador além de X min, taxa de recusa e de expiração, cancelamentos.
-- 4. Vigia (pg_cron a cada 5 min, vigia_ciclo):
--    a) conserta o mecânico que os crons de hoje NÃO cobrem e alerta o que não dá pra consertar
--       sozinho. Já cobertos (não duplicar): processar_ofertas (15 s: expira oferta vencida e
--       passa a cascata), liberar_aceites_travados (1 min: aceite com GPS parado volta pro pool),
--       detectar_pedidos_em_risco (1 min: coleta atrasada / carga parada → em_risco).
--    b) julga cada mudança de config pendente: depois = da mudança até min(agora, +janela_max_min,
--       próxima mudança); antes = o MESMO horário nos base_dias dias anteriores. Piorou além do
--       limiar, com amostra mínima dos dois lados: no modo 'reverter' desfaz SÓ o que aquela versão
--       mudou, marca ruim e alerta; no modo 'alertar' (PADRÃO) só alerta.
--    Alerta = painel/faixa do Dashboard por alerta (dedupe por chave em dedupe_horas) + 1 push-resumo
--    por ciclo + gancho de WhatsApp SEM provedor (no-op). Toda ação e todo erro vão pro audit_log.
--    Chave geral vigia_config.ativo. Sentinela (job próprio) alerta se o vigia parar > 15 min.
-- Revisão Crivo (antes de aplicar): versão só nasce boa com núcleo igual à última boa; restaurar
-- recusa versão ruim e checa o portão antes do diff; ciclo em sub-blocos com erro no audit_log.

-- ═════════════════════════ 1. config versionada ═════════════════════════
create table if not exists public.config_versoes (
  versao        bigint generated always as identity primary key,
  at            timestamptz not null default now(),
  ator          uuid default auth.uid(),
  papel         text default auth_role()::text,
  origem        text not null default 'mudanca' check (origem in ('inicial', 'mudanca', 'restauracao')),
  restaurada_de bigint references public.config_versoes(versao),
  dados         jsonb not null,
  mudou         text[] not null default '{}',
  status        text not null default 'pendente' check (status in ('pendente', 'boa', 'ruim')),
  avaliada_at   timestamptz,
  alertada_at   timestamptz,
  avaliacao     jsonb,
  desfez        bigint references public.config_versoes(versao)   -- reversão do vigia: a versão que ela desfez
);
create index if not exists config_versoes_status_ix on public.config_versoes (status, versao desc);
alter table public.config_versoes enable row level security;
revoke all on public.config_versoes from anon, authenticated;
grant select on public.config_versoes to authenticated;
drop policy if exists config_versoes_sel on public.config_versoes;
create policy config_versoes_sel on public.config_versoes for select using (is_admin());

-- chaves que o retrato não guarda (identidade/relógio) e que a restauração nunca mexe:
-- cobranca_ativa liga/desliga cobrança de verdade e push_dispatch_url é infraestrutura.
create or replace function public.config_chaves_fora()
 returns text[] language sql immutable as $$
  select array['id', 'updated_at', 'push_dispatch_secret', 'cobranca_ativa', 'push_dispatch_url']
$$;

create or replace function public.config_retrato(p_cfg jsonb)
 returns jsonb language sql immutable as $$
  select p_cfg - 'id' - 'updated_at' - 'push_dispatch_secret'
$$;

-- o "núcleo" = o que o vigia julga e a restauração mexe (o retrato sem cobrança/infra)
create or replace function public.config_nucleo(p jsonb)
 returns jsonb language sql immutable as $$
  select p - config_chaves_fora()
$$;

create or replace function public.versionar_config() returns trigger
 language plpgsql security definer set search_path to 'public' as $$
declare v_mudou text[] := '{}'; k text; v_boa jsonb; v_status text := 'pendente';
begin
  for k in select jsonb_object_keys(config_retrato(to_jsonb(new))) loop
    if (to_jsonb(new) -> k) is distinct from (to_jsonb(old) -> k) then v_mudou := v_mudou || k; end if;
  end loop;
  if cardinality(v_mudou) = 0 then return new; end if;
  -- nasce boa SÓ se mudou apenas cobrança/infra E o resto da config é igual ao da última versão boa.
  -- (se tem mudança pendente embaixo, a nova versão carrega ela e também fica pendente)
  if v_mudou <@ config_chaves_fora() then
    select dados into v_boa from config_versoes where status = 'boa' order by versao desc limit 1;
    if v_boa is not null and config_nucleo(v_boa) = config_nucleo(config_retrato(to_jsonb(new))) then
      v_status := 'boa';
    end if;
  end if;
  insert into config_versoes (dados, mudou, status, avaliada_at)
  values (config_retrato(to_jsonb(new)), v_mudou, v_status, case when v_status = 'boa' then now() end);
  return new;
end $$;
drop trigger if exists trg_versionar_config on public.config;
create trigger trg_versionar_config after update on public.config
  for each row execute function public.versionar_config();

-- versão inicial = a config que está no ar (é a última boa conhecida)
insert into public.config_versoes (origem, dados, status, avaliada_at, ator, papel)
select 'inicial', config_retrato(to_jsonb(c)), 'boa', now(), null, null
  from public.config c
 where c.id = 1 and not exists (select 1 from public.config_versoes);

-- quem é "o sistema" dentro de função SECURITY DEFINER: sem usuário no JWT e sem papel de app
-- (cron e SQL direto não têm JWT; service role tem role=service_role). eh_sistema() da 0072 não
-- serve aqui porque dentro de DEFINER o current_user é sempre o dono.
create or replace function public.chamada_do_sistema()
 returns boolean language sql stable as $$
  select auth.uid() is null and coalesce(auth.jwt() ->> 'role', '') not in ('anon', 'authenticated')
$$;

-- interno: grava na config os valores de p_dados (só p_chaves, se vier) e devolve a versão que nasceu.
-- só colunas que existem hoje, que estão no retrato e que a restauração pode mexer.
create or replace function public.config_aplicar(p_dados jsonb, p_chaves text[] default null)
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_atual jsonb; v_cols text; v_antes bigint; v_nova bigint; v_mudou text[];
begin
  select to_jsonb(c) into v_atual from config c where id = 1 for update;
  select string_agg(quote_ident(k), ', ' order by k), array_agg(k order by k)
    into v_cols, v_mudou
    from jsonb_object_keys(p_dados) k
   where v_atual ? k and not (k = any(config_chaves_fora()))
     and (p_chaves is null or k = any(p_chaves))
     and (p_dados -> k) is distinct from (v_atual -> k);
  if v_cols is null then return jsonb_build_object('nova', null, 'mudou', '[]'::jsonb); end if;
  select coalesce(max(versao), 0) into v_antes from config_versoes;
  execute format('update config set (%1$s) = (select %1$s from jsonb_populate_record(null::config, $1)) where id = 1', v_cols)
    using v_atual || p_dados;
  select max(versao) into v_nova from config_versoes where versao > v_antes;
  return jsonb_build_object('nova', v_nova, 'mudou', to_jsonb(v_mudou));
end $$;
revoke all on function public.config_aplicar(jsonb, text[]) from public, anon, authenticated;

-- a versão que acabou de nascer de uma restauração/reversão é boa se o núcleo dela é o de uma versão boa
create or replace function public.config_versao_igual_boa(p_versao bigint)
 returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from config_versoes n, lateral (
             select dados from config_versoes b where b.status = 'boa' and b.versao < n.versao order by b.versao desc limit 1) b
          where n.versao = p_versao and config_nucleo(b.dados) = config_nucleo(n.dados))
$$;
revoke all on function public.config_versao_igual_boa(bigint) from public, anon, authenticated;

create or replace function public.config_restaurar(p_versao bigint)
 returns text language plpgsql security definer set search_path to 'public' as $$
declare v config_versoes; r jsonb; v_nova bigint;
begin
  -- portão ANTES de qualquer leitura/diff: quem não pode não descobre nem se a versão existe
  if not (is_admin_pleno() or chamada_do_sistema()) then return 'nao-autorizado'; end if;
  select * into v from config_versoes where versao = p_versao;
  if v.versao is null then return 'nao-encontrada'; end if;
  if v.status = 'ruim' then return 'versao-ruim'; end if;    -- versão que piorou a operação não volta

  r := config_aplicar(v.dados, null);
  v_nova := (r ->> 'nova')::bigint;
  if v_nova is null then return 'sem-mudanca'; end if;
  update config_versoes set origem = 'restauracao', restaurada_de = p_versao,
         status = case when v.status = 'boa' or config_versao_igual_boa(v_nova) then 'boa' else 'pendente' end,
         avaliada_at = case when v.status = 'boa' or config_versao_igual_boa(v_nova) then now() end
   where versao = v_nova;
  perform auditar('config_restaurada', p_versao::text,
    jsonb_build_object('nova_versao', v_nova, 'mudou', r -> 'mudou', 'por', case when chamada_do_sistema() then 'sistema' else 'admin' end));
  return 'ok';
end $$;
revoke all on function public.config_restaurar(bigint) from public, anon;
grant execute on function public.config_restaurar(bigint) to authenticated;

-- reversão do vigia: desfaz SÓ o que a versão ruim mudou (volta essas chaves pro valor da versão
-- anterior), e só as que ninguém mexeu depois. Mudanças posteriores em outras chaves ficam.
create or replace function public.vigia_desfazer(p_versao bigint)
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v config_versoes; v_prev config_versoes; v_atual jsonb; v_chaves text[]; r jsonb; v_nova bigint;
begin
  select * into v from config_versoes where versao = p_versao;
  -- "anterior" = a última versão abaixo que NÃO é ruim (nunca reinstala valor que já piorou a operação)
  select * into v_prev from config_versoes where versao < p_versao and status <> 'ruim' order by versao desc limit 1;
  if v.versao is null or v_prev.versao is null then return jsonb_build_object('res', 'sem-anterior'); end if;
  select to_jsonb(c) into v_atual from config c where id = 1;
  select array_agg(k) into v_chaves from unnest(v.mudou) k
   where not (k = any(config_chaves_fora())) and (v_atual -> k) is not distinct from (v.dados -> k);
  if v_chaves is null then return jsonb_build_object('res', 'ja-mudou-depois'); end if;
  r := config_aplicar(v_prev.dados, v_chaves);
  v_nova := (r ->> 'nova')::bigint;
  if v_nova is null then return jsonb_build_object('res', 'sem-mudanca'); end if;
  update config_versoes set origem = 'restauracao', restaurada_de = v_prev.versao, desfez = p_versao,
         status = case when config_versao_igual_boa(v_nova) then 'boa' else 'pendente' end,
         avaliada_at = case when config_versao_igual_boa(v_nova) then now() end
   where versao = v_nova;
  perform auditar('config_restaurada', v_prev.versao::text,
    jsonb_build_object('nova_versao', v_nova, 'mudou', r -> 'mudou', 'desfez', p_versao, 'por', 'sistema'));
  return jsonb_build_object('res', 'ok', 'nova', v_nova, 'chaves', to_jsonb(v_chaves), 'voltou_para', v_prev.versao);
end $$;
revoke all on function public.vigia_desfazer(bigint) from public, anon, authenticated;

-- ═════════════════════════ 2. registro de ofertas ═════════════════════════
create table if not exists public.oferta_eventos (
  id               bigint generated always as identity primary key,
  oferta_id        uuid not null unique references public.ofertas(id) on delete cascade,
  pedido_id        uuid not null references public.pedidos(id) on delete cascade,
  entregador_id    uuid not null,
  estagio          int,
  raio_m           int,
  config_versao    bigint,
  enviada_at       timestamptz not null,
  expira_at        timestamptz,
  resposta         text check (resposta in ('aceita', 'recusada', 'expirada', 'ja-aceita')),
  respondida_at    timestamptz,
  tempo_resposta_s numeric
);
create index if not exists oferta_eventos_enviada_ix on public.oferta_eventos (enviada_at);
create index if not exists oferta_eventos_pedido_ix on public.oferta_eventos (pedido_id);
alter table public.oferta_eventos enable row level security;
revoke all on public.oferta_eventos from anon, authenticated;
grant select on public.oferta_eventos to authenticated;
drop policy if exists oferta_eventos_sel on public.oferta_eventos;
create policy oferta_eventos_sel on public.oferta_eventos for select using (is_admin());

-- Só observa: qualquer erro aqui é engolido pra nunca mudar o resultado da oferta/aceite.
create or replace function public.registrar_oferta_evento() returns trigger
 language plpgsql security definer set search_path to 'public' as $$
declare v_desde timestamptz; v_ent_ped uuid; v_est int; v_raio int; v_resp text;
begin
  begin
    if tg_op = 'INSERT' then
      select coalesce(p.buscando_desde, p.created_at) into v_desde from pedidos p where p.id = new.pedido_id;
      select e.estagio, e.raio_m into v_est, v_raio from cascata_estado(v_desde) e;
      insert into oferta_eventos (oferta_id, pedido_id, entregador_id, estagio, raio_m, config_versao, enviada_at, expira_at)
      values (new.id, new.pedido_id, new.entregador_id, v_est, v_raio,
              (select max(versao) from config_versoes), coalesce(new.ofertada_at, now()), new.expira_at)
      on conflict (oferta_id) do nothing;
    elsif new.status is distinct from old.status and old.status = 'ofertada' then
      if new.status = 'aceita' then v_resp := 'aceita';
      elsif new.status = 'recusada' then v_resp := 'recusada';
      else
        -- expirou porque outro entregador pegou o pedido = 'ja-aceita'
        select entregador_id into v_ent_ped from pedidos where id = new.pedido_id;
        v_resp := case when v_ent_ped is not null and v_ent_ped <> new.entregador_id then 'ja-aceita' else 'expirada' end;
      end if;
      update oferta_eventos
         set resposta = v_resp,
             respondida_at = coalesce(new.respondida_at, now()),
             tempo_resposta_s = round(extract(epoch from (
               case when v_resp = 'expirada' and new.expira_at is not null
                    then least(coalesce(new.respondida_at, now()), new.expira_at)
                    else coalesce(new.respondida_at, now()) end - enviada_at))::numeric, 1)
       where oferta_id = new.id and resposta is null;
    end if;
  exception when others then
    null;
  end;
  return null;
end $$;
drop trigger if exists trg_oferta_evento on public.ofertas;
create trigger trg_oferta_evento after insert or update of status on public.ofertas
  for each row execute function public.registrar_oferta_evento();

-- ═════════════════════════ vigia: config própria (fora do versionamento) ═════════════════════════
create table if not exists public.vigia_config (
  id                      int primary key default 1 check (id = 1),
  ativo                   boolean not null default true,
  modo                    text not null default 'alertar' check (modo in ('alertar', 'reverter')),
  -- depois da mudança: julga a partir de janela_min e no máximo janela_max_min (ou até a próxima mudança)
  janela_min              int not null default 60    check (janela_min between 10 and 720),
  janela_max_min          int not null default 360   check (janela_max_min between 10 and 720),
  -- antes (base): o MESMO horário do dia nos base_dias dias anteriores (almoço compara com almoço)
  base_dias               int not null default 7     check (base_dias between 1 and 28),
  dedupe_horas            int not null default 6     check (dedupe_horas between 1 and 72),
  -- pedido zumbi: cada pedido escala no máximo N vezes; depois fica só no painel (sem push)
  alerta_max_por_pedido   int not null default 2     check (alerta_max_por_pedido between 1 and 50),
  amostra_min_pedidos     int not null default 20    check (amostra_min_pedidos between 5 and 10000),
  amostra_min_ofertas     int not null default 30    check (amostra_min_ofertas between 5 and 10000),
  sem_entregador_min      int not null default 10    check (sem_entregador_min between 1 and 240),
  piora_aceite_pct        numeric not null default 50 check (piora_aceite_pct between 5 and 1000),
  piora_aceite_min_s      int not null default 60    check (piora_aceite_min_s between 0 and 3600),
  piora_sem_entregador_pp numeric not null default 15 check (piora_sem_entregador_pp between 1 and 100),
  piora_recusa_pp         numeric not null default 20 check (piora_recusa_pp between 1 and 100),
  piora_cancel_pp         numeric not null default 10 check (piora_cancel_pp between 1 and 100),
  whatsapp_destino        text,
  updated_at              timestamptz not null default now(),
  -- quando o vigia foi instalado: a sentinela não acusa "parado" antes do 1º ciclo ter tido tempo de rodar
  instalado_at            timestamptz not null default now(),
  check (janela_max_min >= janela_min)
);
insert into public.vigia_config (id) values (1) on conflict (id) do nothing;
update public.vigia_config set instalado_at = now() where id = 1;   -- marcador da instalação (esta migration)
alter table public.vigia_config enable row level security;
revoke all on public.vigia_config from anon, authenticated;
grant select on public.vigia_config to authenticated;
drop policy if exists vigia_config_sel on public.vigia_config;
create policy vigia_config_sel on public.vigia_config for select using (is_admin());
-- mudança só pela RPC admin_vigia_config (admin pleno); trilha igual à da config
drop trigger if exists trg_auditar_config on public.vigia_config;
create trigger trg_auditar_config after update on public.vigia_config
  for each row execute function public.auditar_config();

-- ═════════════════════════ 3. métricas por janela ═════════════════════════
-- métricas sobre um conjunto de faixas de tempo (a base junta o mesmo horário de vários dias)
create or replace function public.vigia_metricas_faixas(p_faixas tstzrange[])
 returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare v_x int; r jsonb; o jsonb; ca jsonb;
begin
  select coalesce(sem_entregador_min, 10) into v_x from vigia_config where id = 1;
  v_x := coalesce(v_x, 10);

  with ped as (
    select p.id, p.status::text st, coalesce(p.buscando_desde, p.created_at) desde, p.aceito_at,
           (select upper(f) from unnest(p_faixas) f where coalesce(p.buscando_desde, p.created_at) <@ f limit 1) fim
      from pedidos p
     where coalesce(p.buscando_desde, p.created_at) <@ any(p_faixas)
  ), ace as (
    select extract(epoch from (p.aceito_at - coalesce(p.buscando_desde, p.created_at))) s
      from pedidos p
     where p.aceito_at <@ any(p_faixas) and p.aceito_at >= coalesce(p.buscando_desde, p.created_at)
  ), atr as (
    select count(*) filter (where
             (aceito_at is not null and aceito_at - desde > make_interval(mins => v_x))
          or (aceito_at is null and st = 'buscando' and fim - desde > make_interval(mins => v_x))
          or (aceito_at is null and st = 'cancelado' and coalesce(
               (select max(c.created_at) from cancelamentos c where c.pedido_id = ped.id), fim) - desde > make_interval(mins => v_x))
           ) n, count(*) t
      from ped
  )
  select jsonb_build_object(
    'pedidos', (select t from atr),
    'sem_entregador', (select n from atr),
    'taxa_sem_entregador', (select round(n::numeric / nullif(t, 0), 4) from atr),
    'aceites', (select count(*) from ace),
    'aceite_medio_s', (select round(avg(s)::numeric, 1) from ace),
    'aceite_p90_s', (select round((percentile_cont(0.9) within group (order by s))::numeric, 1) from ace))
  into r;

  select jsonb_build_object(
    'ofertas', count(*),
    'respondidas', count(resposta),
    'aceitas', count(*) filter (where resposta = 'aceita'),
    'recusadas', count(*) filter (where resposta = 'recusada'),
    'expiradas', count(*) filter (where resposta = 'expirada'),
    'ja_aceita', count(*) filter (where resposta = 'ja-aceita'),
    'taxa_recusa', round(count(*) filter (where resposta = 'recusada')::numeric / nullif(count(resposta), 0), 4),
    'taxa_expira', round(count(*) filter (where resposta = 'expirada')::numeric / nullif(count(resposta), 0), 4),
    'taxa_recusa_expira', round(count(*) filter (where resposta in ('recusada', 'expirada'))::numeric / nullif(count(resposta), 0), 4),
    'resposta_media_s', round(avg(tempo_resposta_s), 1))
  into o
  from oferta_eventos where enviada_at <@ any(p_faixas);

  -- cancelamentos: toda linha (inclui entregador que desistiu e o pedido voltou pro pool);
  -- pedidos_cancelados: só os que terminaram cancelados (denominador = pedidos da janela)
  select jsonb_build_object(
    'cancelamentos', count(*),
    'pedidos_cancelados', count(distinct c.pedido_id) filter (where p.status = 'cancelado'),
    'taxa_cancel', round((count(distinct c.pedido_id) filter (where p.status = 'cancelado'))::numeric
                         / nullif((r ->> 'pedidos')::int, 0), 4))
  into ca
  from cancelamentos c join pedidos p on p.id = c.pedido_id
  where c.created_at <@ any(p_faixas);

  return jsonb_build_object('faixas', cardinality(p_faixas), 'ini', (select min(lower(f)) from unnest(p_faixas) f),
                            'fim', (select max(upper(f)) from unnest(p_faixas) f), 'sem_entregador_min', v_x) || r || o || ca;
end $$;
revoke all on function public.vigia_metricas_faixas(tstzrange[]) from public, anon, authenticated;

create or replace function public.vigia_metricas(p_ini timestamptz, p_fim timestamptz)
 returns jsonb language sql stable security definer set search_path to 'public' as $$
  select vigia_metricas_faixas(array[tstzrange(p_ini, p_fim)])
$$;
revoke all on function public.vigia_metricas(timestamptz, timestamptz) from public, anon, authenticated;

-- ═════════════════════════ 4. alertas ═════════════════════════
create table if not exists public.vigia_alertas (
  id            uuid primary key default gen_random_uuid(),
  at            timestamptz not null default now(),
  ref_at        timestamptz not null default now(),   -- relógio do ciclo que gerou (dedupe por janela)
  tipo          text not null,
  titulo        text not null,
  texto         text not null,
  chave         text not null,             -- dedupe: a mesma chave não alerta de novo dentro de dedupe_horas
  dados         jsonb,
  canais        jsonb,
  resumo_id     uuid,
  resolvido_at  timestamptz,
  resolvido_por uuid
);
create index if not exists vigia_alertas_abertos_ix on public.vigia_alertas (at desc) where resolvido_at is null;
create index if not exists vigia_alertas_chave_ix on public.vigia_alertas (chave, ref_at desc);
alter table public.vigia_alertas enable row level security;
revoke all on public.vigia_alertas from anon, authenticated;
grant select on public.vigia_alertas to authenticated;
drop policy if exists vigia_alertas_sel on public.vigia_alertas;
create policy vigia_alertas_sel on public.vigia_alertas for select using (is_admin());

-- 1 push por ciclo: o ciclo junta os alertas novos num resumo e só o resumo vai pro push/WhatsApp
create table if not exists public.vigia_resumos (
  id      uuid primary key default gen_random_uuid(),
  at      timestamptz not null default now(),
  ref_at  timestamptz not null default now(),
  titulo  text not null,
  texto   text not null,
  alertas uuid[] not null,
  canais  jsonb
);
alter table public.vigia_resumos enable row level security;
revoke all on public.vigia_resumos from anon, authenticated;
grant select on public.vigia_resumos to authenticated;
drop policy if exists vigia_resumos_sel on public.vigia_resumos;
create policy vigia_resumos_sel on public.vigia_resumos for select using (is_admin());

-- GANCHO de WhatsApp: o AppDelyvery não tem provedor. Quando tiver, o envio entra AQUI
-- (ex.: net.http_post pro provedor com vigia_config.whatsapp_destino). Hoje não envia nada.
create or replace function public.vigia_whatsapp_hook(p_alerta uuid)
 returns text language plpgsql security definer set search_path to 'public' as $$
declare v_dest text;
begin
  select whatsapp_destino into v_dest from vigia_config where id = 1;
  if v_dest is null or v_dest = '' then return 'sem-destino'; end if;
  return 'sem-provedor';
end $$;
revoke all on function public.vigia_whatsapp_hook(uuid) from public, anon, authenticated;

-- p_push = false: o alerta entra no painel e espera o resumo do ciclo (vigia_resumir) pra ir pro push.
create or replace function public.vigia_alertar(p_tipo text, p_titulo text, p_texto text, p_chave text,
    p_dados jsonb default null, p_agora timestamptz default now(), p_push boolean default true)
 returns uuid language plpgsql security definer set search_path to 'public' as $$
declare v_id uuid; v_wa text; v_h int; v_chave text := coalesce(p_chave, gen_random_uuid()::text);
begin
  perform pg_advisory_xact_lock(hashtext('vigia-alerta:' || v_chave));
  select coalesce(dedupe_horas, 6) into v_h from vigia_config where id = 1;
  v_h := coalesce(v_h, 6);
  if exists (select 1 from vigia_alertas a where a.chave = v_chave
              and a.ref_at > p_agora - make_interval(hours => v_h) and a.ref_at <= p_agora + make_interval(hours => v_h)) then
    return null;
  end if;
  insert into vigia_alertas (tipo, titulo, texto, chave, dados, ref_at)
  values (p_tipo, p_titulo, p_texto, v_chave, p_dados, p_agora)
  returning id into v_id;
  if p_push then
    perform notificar_evento('vigia', v_id);          -- push pros admins (no-op sem push_dispatch_url)
    v_wa := vigia_whatsapp_hook(v_id);
    update vigia_alertas set canais = jsonb_build_object('push', true, 'painel', true, 'whatsapp', v_wa) where id = v_id;
  else
    update vigia_alertas set canais = jsonb_build_object('push', 'resumo', 'painel', true, 'whatsapp', 'resumo') where id = v_id;
  end if;
  perform auditar('vigia_alerta', v_id::text, jsonb_build_object('tipo', p_tipo, 'titulo', p_titulo, 'chave', v_chave));
  return v_id;
end $$;
revoke all on function public.vigia_alertar(text, text, text, text, jsonb, timestamptz, boolean) from public, anon, authenticated;

create or replace function public.vigia_resumir(p_ids uuid[], p_agora timestamptz default now())
 returns uuid language plpgsql security definer set search_path to 'public' as $$
declare v_ids uuid[]; v_n int; v_t text; v_c text; v_id uuid; v_wa text;
begin
  -- só os que existem (um sub-bloco que falhou desfez os alertas dele)
  select array_agg(id order by at, id) into v_ids from vigia_alertas where id = any(p_ids) and resumo_id is null;
  v_n := coalesce(cardinality(v_ids), 0);
  if v_n = 0 then return null; end if;
  if v_n = 1 then
    select titulo, texto into v_t, v_c from vigia_alertas where id = v_ids[1];
  else
    v_t := v_n || ' alertas';
    select string_agg(x.titulo || case when x.n > 1 then ' (' || x.n || ')' else '' end, '; ' order by x.prim)
      into v_c
      from (select titulo, count(*) n, min(at) prim from vigia_alertas where id = any(v_ids) group by titulo) x;
    v_c := v_c || '. Detalhes em Admin > Vigia.';
  end if;
  insert into vigia_resumos (titulo, texto, alertas, ref_at) values (v_t, v_c, v_ids, p_agora) returning id into v_id;
  update vigia_alertas set resumo_id = v_id where id = any(v_ids);
  perform notificar_evento('vigia', v_id);
  v_wa := vigia_whatsapp_hook(v_id);
  update vigia_resumos set canais = jsonb_build_object('push', true, 'whatsapp', v_wa) where id = v_id;
  return v_id;
end $$;
revoke all on function public.vigia_resumir(uuid[], timestamptz) from public, anon, authenticated;

-- push do alerta: a rota /api/notify/dispatch chama isto quando tipo = 'vigia' (gated pelo segredo).
-- o id pode ser de um alerta (sentinela, push direto) ou de um resumo do ciclo.
create or replace function public.subs_do_alerta_vigia(p_secret text, p_id uuid)
 returns table(endpoint text, p256dh text, auth text, titulo text, corpo text, url text)
 language plpgsql security definer set search_path to 'public' as $$
declare v_secret text; v_t text; v_c text;
begin
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_secret is null or p_secret is null or p_secret <> v_secret then return; end if;
  select a.titulo, a.texto into v_t, v_c from vigia_alertas a where a.id = p_id;
  if v_t is null then select r.titulo, r.texto into v_t, v_c from vigia_resumos r where r.id = p_id; end if;
  if v_t is null then return; end if;
  return query
    select s.endpoint, s.p256dh, s.auth, ('Vigia: ' || v_t)::text, v_c, '/admin/vigia'::text
      from push_subscriptions s join profiles pr on pr.id = s.profile_id
     where pr.role in ('admin', 'operador');
end $$;
revoke all on function public.subs_do_alerta_vigia(text, uuid) from public;
grant execute on function public.subs_do_alerta_vigia(text, uuid) to anon, authenticated;

-- ═════════════════════════ 4. o ciclo do vigia ═════════════════════════
-- p_agora existe pra prova (simular o relógio); o cron chama sem argumento.
-- Cada etapa é um sub-bloco: erro numa etapa vai pro audit_log ('vigia_erro') e NÃO desfaz o que
-- as etapas anteriores já consertaram. O ciclo nunca termina em erro.
create or replace function public.vigia_ciclo(p_agora timestamptz default now())
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  cf vigia_config; v config_versoes; v_res jsonb; v_id uuid; v_novos uuid[] := '{}'; v_erros text[] := '{}';
  n_relogio int := 0; n_oferta int := 0; v_resumo uuid;
  r record; antes jsonb; depois jsonb; motivos text[]; v_acao text := 'nada'; v_ultima bigint; v_lista jsonb := '[]'::jsonb;
  a numeric; d numeric; v_prox timestamptz; v_fim timestamptz; v_fechada boolean; v_base tstzrange[];
begin
  select * into cf from vigia_config where id = 1;
  if cf.id is null or not cf.ativo then return jsonb_build_object('vigia', 'desligado'); end if;

  -- ── (a) conserto mecânico (o que nenhum cron de hoje cobre) ──
  begin
    -- pedido buscando sem relógio da cascata: a métrica e a cascata ficam sem referência
    update pedidos set buscando_desde = coalesce(created_at, p_agora)
     where status = 'buscando' and buscando_desde is null;
    get diagnostics n_relogio = row_count;
    -- oferta 'ofertada' sem prazo: processar_ofertas só expira quem tem expira_at; ficaria pra sempre
    update ofertas set status = 'expirada', respondida_at = p_agora
     where status = 'ofertada' and expira_at is null and coalesce(ofertada_at, p_agora) < p_agora - interval '5 minutes';
    get diagnostics n_oferta = row_count;
    if n_relogio + n_oferta > 0 then
      perform auditar('vigia_conserto', null, jsonb_build_object('relogio_cascata', n_relogio, 'oferta_sem_prazo', n_oferta));
    end if;
  exception when others then
    v_erros := v_erros || 'conserto'::text;
    perform auditar('vigia_erro', 'conserto', jsonb_build_object('erro', sqlerrm, 'estado', sqlstate));
  end;

  -- ── (a) alertas do que não é mecânico (dedupe por chave dentro de dedupe_horas) ──
  begin
    for r in select p.id, extract(epoch from (p_agora - coalesce(p.buscando_desde, p.created_at)))::int / 60 min
               from pedidos p
              where p.status = 'buscando' and p.entregador_id is null
                and coalesce(p.buscando_desde, p.created_at) < p_agora - make_interval(mins => cf.sem_entregador_min)
                -- zumbi: já escalou alerta_max_por_pedido vezes → segue no painel (alerta aberto), sem novo push
                and (select count(*) from vigia_alertas a where a.chave = 'sem-entregador:' || p.id) < cf.alerta_max_por_pedido
    loop
      v_id := vigia_alertar('sem_entregador', 'pedido sem entregador',
           'Pedido ' || left(r.id::text, 8) || ' está há ' || r.min || ' min sem entregador.',
           'sem-entregador:' || r.id, jsonb_build_object('pedido_id', r.id, 'min', r.min), p_agora, false);
      if v_id is not null then v_novos := v_novos || v_id; end if;
    end loop;
    for r in select p.entregador_id, count(*) n from pedidos p
              where p.entregador_id is not null and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
              group by 1 having count(*) > 1
    loop
      v_id := vigia_alertar('entregador_duplo', 'entregador com 2 corridas',
           'Um entregador está com ' || r.n || ' corridas ativas ao mesmo tempo. Confira no Despacho.',
           'duplo:' || r.entregador_id, jsonb_build_object('entregador_id', r.entregador_id, 'n', r.n), p_agora, false);
      if v_id is not null then v_novos := v_novos || v_id; end if;
    end loop;
    -- os crons do despacho rodando (sem eles nada expira, nada reoferta, nada libera)
    for r in select j.nome, cj.active,
                    (select max(d.start_time) from cron.job_run_details d where d.jobid = cj.jobid and d.status = 'succeeded') ultimo
               from unnest(array['processar-ofertas', 'liberar-aceites-travados', 'detectar-pedidos-em-risco']) j(nome)
               left join cron.job cj on cj.jobname = j.nome
    loop
      if r.active is distinct from true or r.ultimo is null or r.ultimo < now() - interval '10 minutes' then
        v_id := vigia_alertar('cron_parado', 'cron parado: ' || r.nome,
             'O job ' || r.nome || ' não roda com sucesso há mais de 10 min. O despacho automático pode estar parado.',
             'cron:' || r.nome, jsonb_build_object('job', r.nome, 'ultimo', r.ultimo), p_agora, false);
        if v_id is not null then v_novos := v_novos || v_id; end if;
      end if;
    end loop;
  exception when others then
    v_erros := v_erros || 'alertas'::text;
    perform auditar('vigia_erro', 'alertas', jsonb_build_object('erro', sqlerrm, 'estado', sqlstate));
  end;

  -- ── (b) cada mudança de config pendente piorou a operação? ──
  -- depois = [mudança, min(agora, mudança + janela_max_min, próxima mudança)]
  -- antes  = o MESMO horário nos base_dias dias anteriores (mesma duração)
  begin
    for v in select * from config_versoes where status = 'pendente' and avaliada_at is null order by versao limit 10 loop
      motivos := '{}';
      v_ultima := v.versao;
      if v.desfez is not null then
        -- é o próprio desfazer do vigia: não entra na comparação (julgar e reverter isto reinstalaria o valor ruim)
        update config_versoes set avaliada_at = p_agora, avaliacao = jsonb_build_object('nao_julgada', 'desfazer', 'desfez', v.desfez)
         where versao = v.versao;
        v_acao := 'desfazer-nao-julgado';
        v_lista := v_lista || jsonb_build_object('versao', v.versao, 'acao', v_acao);
        continue;
      end if;
      select min(x.at) into v_prox from config_versoes x where x.versao > v.versao and x.at > v.at;
      v_fim := least(p_agora, v.at + make_interval(mins => cf.janela_max_min), coalesce(v_prox, p_agora));
      v_fechada := (v_prox is not null and v_prox <= p_agora) or p_agora >= v.at + make_interval(mins => cf.janela_max_min);
      v_ultima := v.versao;
      if not v_fechada and p_agora < v.at + make_interval(mins => cf.janela_min) then
        v_acao := 'nada';
        v_lista := v_lista || jsonb_build_object('versao', v.versao, 'acao', v_acao);
        continue;
      end if;
      select array_agg(tstzrange(v.at - make_interval(days => k), v_fim - make_interval(days => k)) order by k)
        into v_base from generate_series(1, cf.base_dias) k;
      antes  := vigia_metricas_faixas(v_base);
      depois := vigia_metricas_faixas(array[tstzrange(v.at, v_fim)]);

      if (antes ->> 'pedidos')::int < cf.amostra_min_pedidos or (depois ->> 'pedidos')::int < cf.amostra_min_pedidos then
        if v_fechada then
          -- janela fechou sem amostra: não dá pra julgar; sai da fila (segue pendente, sem veredito)
          update config_versoes set avaliada_at = p_agora,
                 avaliacao = jsonb_build_object('amostra', 'pequena', 'antes', antes, 'depois', depois)
           where versao = v.versao;
          perform auditar('vigia_sem_amostra', v.versao::text, jsonb_build_object('antes', antes, 'depois', depois));
          v_acao := 'sem-amostra';
        else
          v_acao := 'amostra-pequena';
        end if;
        v_lista := v_lista || jsonb_build_object('versao', v.versao, 'acao', v_acao);
        continue;
      end if;

      a := (antes ->> 'aceite_medio_s')::numeric; d := (depois ->> 'aceite_medio_s')::numeric;
      if a is not null and d is not null and d > a * (1 + cf.piora_aceite_pct / 100) and d - a >= cf.piora_aceite_min_s then
        motivos := motivos || ('tempo até aceite ' || round(a) || 's → ' || round(d) || 's');
      end if;
      a := (antes ->> 'taxa_sem_entregador')::numeric; d := (depois ->> 'taxa_sem_entregador')::numeric;
      if a is not null and d is not null and (d - a) * 100 >= cf.piora_sem_entregador_pp then
        motivos := motivos || ('sem entregador > ' || cf.sem_entregador_min || ' min ' || round(a * 100) || '% → ' || round(d * 100) || '%');
      end if;
      if (antes ->> 'respondidas')::int >= cf.amostra_min_ofertas and (depois ->> 'respondidas')::int >= cf.amostra_min_ofertas then
        a := (antes ->> 'taxa_recusa_expira')::numeric; d := (depois ->> 'taxa_recusa_expira')::numeric;
        if a is not null and d is not null and (d - a) * 100 >= cf.piora_recusa_pp then
          motivos := motivos || ('recusa+expiração ' || round(a * 100) || '% → ' || round(d * 100) || '%');
        end if;
      end if;
      a := coalesce((antes ->> 'taxa_cancel')::numeric, 0); d := coalesce((depois ->> 'taxa_cancel')::numeric, 0);
      if (d - a) * 100 >= cf.piora_cancel_pp then
        motivos := motivos || ('cancelamento ' || round(a * 100) || '% → ' || round(d * 100) || '%');
      end if;

      if cardinality(motivos) = 0 then
        update config_versoes set status = 'boa', avaliada_at = p_agora,
               avaliacao = jsonb_build_object('antes', antes, 'depois', depois)
         where versao = v.versao;
        perform auditar('vigia_versao_boa', v.versao::text, jsonb_build_object('antes', antes, 'depois', depois));
        v_acao := 'boa';
      elsif cf.modo = 'reverter' then
        -- desfaz SÓ o que esta versão mudou (o resto da config, inclusive mudanças depois dela, fica)
        v_res := vigia_desfazer(v.versao);
        update config_versoes set status = 'ruim', avaliada_at = p_agora,
               avaliacao = jsonb_build_object('antes', antes, 'depois', depois, 'motivos', motivos, 'desfazer', v_res)
         where versao = v.versao;
        perform auditar('vigia_rollback', v.versao::text,
          jsonb_build_object('desfazer', v_res, 'motivos', motivos, 'antes', antes, 'depois', depois));
        if v_res ->> 'res' = 'ok' then
          v_id := vigia_alertar('rollback', 'config revertida',
            'A config v' || v.versao || ' piorou (' || array_to_string(motivos, '; ') || '). Desfiz o que ela mudou ('
              || (select string_agg(x, ', ') from jsonb_array_elements_text(v_res -> 'chaves') x) || ').',
            'rollback:' || v.versao, jsonb_build_object('versao', v.versao, 'desfazer', v_res, 'motivos', motivos), p_agora, false);
          v_acao := 'revertida';
        else
          v_id := vigia_alertar('piora', 'config piorou a operação',
            'Depois da config v' || v.versao || ': ' || array_to_string(motivos, '; ') || '. Não deu pra desfazer sozinho ('
              || (v_res ->> 'res') || '). Confira em Admin > Vigia.',
            'piora:' || v.versao, jsonb_build_object('versao', v.versao, 'motivos', motivos, 'desfazer', v_res), p_agora, false);
          v_acao := 'piorou-sem-desfazer';
        end if;
        if v_id is not null then v_novos := v_novos || v_id; end if;
      else
        -- modo só alertar: avisa uma vez; quando a janela fecha, a versão recebe o veredito 'ruim' (segue no ar)
        if v.alertada_at is null then
          update config_versoes set alertada_at = p_agora,
                 avaliacao = jsonb_build_object('antes', antes, 'depois', depois, 'motivos', motivos)
           where versao = v.versao;
          perform auditar('vigia_alerta_piora', v.versao::text,
            jsonb_build_object('modo', cf.modo, 'motivos', motivos, 'antes', antes, 'depois', depois));
          v_id := vigia_alertar('piora', 'config piorou a operação',
            'Depois da config v' || v.versao || ': ' || array_to_string(motivos, '; ') || '. '
              || 'Modo só alertar: nada foi revertido. Restaure em Admin > Vigia se quiser.',
            'piora:' || v.versao, jsonb_build_object('versao', v.versao, 'motivos', motivos), p_agora, false);
          if v_id is not null then v_novos := v_novos || v_id; end if;
          v_acao := 'alertada';
        else
          v_acao := 'ja-alertada';
        end if;
        if v_fechada then
          update config_versoes set status = 'ruim', avaliada_at = p_agora,
                 avaliacao = jsonb_build_object('antes', antes, 'depois', depois, 'motivos', motivos, 'modo', 'alertar')
           where versao = v.versao;
        end if;
      end if;
      v_lista := v_lista || jsonb_build_object('versao', v.versao, 'acao', v_acao, 'motivos', to_jsonb(motivos));
    end loop;
  exception when others then
    v_erros := v_erros || 'versoes'::text;
    perform auditar('vigia_erro', 'versoes', jsonb_build_object('erro', sqlerrm, 'estado', sqlstate));
  end;

  -- ── 1 push por ciclo: resumo dos alertas novos ──
  begin
    v_resumo := vigia_resumir(v_novos, p_agora);
  exception when others then
    v_erros := v_erros || 'push'::text;
    perform auditar('vigia_erro', 'push', jsonb_build_object('erro', sqlerrm, 'estado', sqlstate));
  end;

  return jsonb_build_object('modo', cf.modo, 'relogio_cascata', n_relogio, 'oferta_sem_prazo', n_oferta,
                            'alertas', coalesce((select count(*) from vigia_alertas where id = any(v_novos)), 0),
                            'resumo', v_resumo, 'versao', v_ultima, 'acao', v_acao,
                            'motivos', coalesce((select x -> 'motivos' from jsonb_array_elements(v_lista) x
                                                  where (x ->> 'versao')::bigint = v_ultima limit 1), '[]'::jsonb),
                            'versoes', v_lista, 'erros', to_jsonb(v_erros));
exception when others then
  -- rede de segurança: nada escapa do ciclo sem registro
  perform auditar('vigia_erro', 'ciclo', jsonb_build_object('erro', sqlerrm, 'estado', sqlstate));
  return jsonb_build_object('erro', sqlerrm);
end $$;
revoke all on function public.vigia_ciclo(timestamptz) from public, anon, authenticated;

do $$ begin perform cron.unschedule('vigia'); exception when others then null; end $$;
select cron.schedule('vigia', '*/5 * * * *', $$select vigia_ciclo()$$);

-- ═════════════════════════ sentinela: quem vigia o vigia ═════════════════════════
-- Job separado (não mexe no processar-ofertas da 0086): a cada 5 min confere se o job 'vigia'
-- rodou com sucesso nos últimos 15 min e se o ciclo registrou erro. Push direto (não tem ciclo pra resumir).
-- Se o pg_cron inteiro parar, nada aqui roda: isso só um monitor externo pega.
create or replace function public.vigia_sentinela(p_agora timestamptz default now())
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_ativo boolean; v_job boolean; v_ult timestamptz; v_err int; v_a uuid; v_b uuid; v_parado boolean; v_inst timestamptz;
begin
  select ativo, instalado_at into v_ativo, v_inst from vigia_config where id = 1;
  if v_ativo is distinct from true then return jsonb_build_object('vigia', 'desligado'); end if;   -- desligado de propósito
  select cj.active, (select max(d.start_time) from cron.job_run_details d where d.jobid = cj.jobid and d.status = 'succeeded')
    into v_job, v_ult from cron.job cj where cj.jobname = 'vigia';
  -- nunca rodou: só é "parado" se o vigia já existe há mais de 15 min (evita alarme falso na instalação)
  v_parado := v_job is distinct from true
              or (v_ult is null and p_agora > coalesce(v_inst, p_agora) + interval '15 minutes')
              or coalesce(v_ult < p_agora - interval '15 minutes', false);
  if v_parado then
    v_a := vigia_alertar('vigia_parado', 'o vigia parou',
      'O job do vigia não roda com sucesso há mais de 15 min. Conserto e alertas automáticos estão parados.',
      'vigia-parado', jsonb_build_object('ativo', v_job, 'ultimo', v_ult), p_agora, true);
  end if;
  select count(*) into v_err from audit_log where acao = 'vigia_erro' and at > p_agora - interval '15 minutes';
  if v_err > 0 then
    v_b := vigia_alertar('vigia_erro', 'o vigia deu erro',
      'O ciclo do vigia registrou ' || v_err || ' erro(s) nos últimos 15 min. Detalhes nas últimas ações em Admin > Vigia.',
      'vigia-erro', jsonb_build_object('erros', v_err), p_agora, true);
  end if;
  return jsonb_build_object('vigia_rodou_at', v_ult, 'parado', v_parado, 'alertou_parado', v_a is not null, 'erros', v_err, 'alertou_erro', v_b is not null);
end $$;
revoke all on function public.vigia_sentinela(timestamptz) from public, anon, authenticated;

do $$ begin perform cron.unschedule('vigia-sentinela'); exception when others then null; end $$;
select cron.schedule('vigia-sentinela', '*/5 * * * *', $$select vigia_sentinela()$$);

-- ═════════════════════════ 5. tela do admin ═════════════════════════
create or replace function public.admin_vigia_painel()
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  if not is_admin() then return null; end if;
  return jsonb_build_object(
    'pode_mudar', is_admin_pleno(),
    'cfg', (select to_jsonb(c) - 'whatsapp_destino' || jsonb_build_object('whatsapp_ligado', coalesce(c.whatsapp_destino, '') <> '')
              from vigia_config c where id = 1),
    'm10', vigia_metricas(now() - interval '10 minutes', now()),
    'm60', vigia_metricas(now() - interval '1 hour', now()),
    'sem_entregador_agora', (select count(*) from pedidos p, vigia_config c
                              where c.id = 1 and p.status = 'buscando' and p.entregador_id is null
                                and coalesce(p.buscando_desde, p.created_at) < now() - make_interval(mins => c.sem_entregador_min)),
    'versoes', coalesce((select jsonb_agg(x order by x.versao desc) from (
        select v.versao, v.at, v.origem, v.restaurada_de, v.desfez, v.status, v.mudou, v.avaliada_at, v.alertada_at,
               v.avaliacao -> 'motivos' motivos, coalesce(pr.nome, case when v.ator is null then 'sistema' end) quem,
               (select v.dados - 'cobranca_ativa' - 'push_dispatch_url') dados
          from config_versoes v left join profiles pr on pr.id = v.ator
         order by v.versao desc limit 30) x), '[]'::jsonb),
    'acoes', coalesce((select jsonb_agg(x order by x.at desc) from (
        select l.at, l.acao, l.alvo, l.dados - 'antes' - 'depois' dados
          from audit_log l
         where l.acao like 'vigia\_%' or l.acao = 'config_restaurada' or (l.acao = 'config_alterada' and l.alvo = 'vigia_config')
         order by l.at desc limit 30) x), '[]'::jsonb),
    'alertas', coalesce((select jsonb_agg(x order by x.at desc) from (
        select a.id, a.at, a.tipo, a.titulo, a.texto, a.resolvido_at from vigia_alertas a
         order by a.at desc limit 20) x), '[]'::jsonb));
end $$;
revoke all on function public.admin_vigia_painel() from public, anon;
grant execute on function public.admin_vigia_painel() to authenticated;

-- faixa do Dashboard: alertas abertos das últimas 24 h
create or replace function public.admin_vigia_alertas_abertos()
 returns table(id uuid, at timestamptz, tipo text, titulo text, texto text)
 language sql stable security definer set search_path to 'public' as $$
  select a.id, a.at, a.tipo, a.titulo, a.texto from vigia_alertas a
   where is_admin() and a.resolvido_at is null and a.at > now() - interval '24 hours'
   order by a.ref_at desc, a.id desc limit 5
$$;
revoke all on function public.admin_vigia_alertas_abertos() from public, anon;
grant execute on function public.admin_vigia_alertas_abertos() to authenticated;

create or replace function public.admin_vigia_alerta_visto(p_id uuid)
 returns text language plpgsql security definer set search_path to 'public' as $$
begin
  if not is_admin() then return 'nao-autorizado'; end if;
  update vigia_alertas set resolvido_at = now(), resolvido_por = auth.uid() where id = p_id and resolvido_at is null;
  if not found then return 'nao-encontrado'; end if;
  perform auditar('vigia_alerta_visto', p_id::text, null);
  return 'ok';
end $$;
revoke all on function public.admin_vigia_alerta_visto(uuid) from public, anon;
grant execute on function public.admin_vigia_alerta_visto(uuid) to authenticated;

-- chave geral, modo e limiares: só admin pleno (o operador lê, não muda)
create or replace function public.admin_vigia_config(p jsonb)
 returns text language plpgsql security definer set search_path to 'public' as $$
declare v_atual jsonb; v_cols text;
begin
  if not is_admin_pleno() then return 'nao-autorizado'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then return 'invalido'; end if;
  select to_jsonb(c) into v_atual from vigia_config c where id = 1 for update;
  select string_agg(quote_ident(k), ', ') into v_cols
    from jsonb_object_keys(p) k where v_atual ? k and k not in ('id', 'updated_at', 'instalado_at');
  if v_cols is null then return 'sem-mudanca'; end if;
  execute format('update vigia_config set (%1$s, updated_at) = (select %1$s, now() from jsonb_populate_record(null::vigia_config, $1)) where id = 1', v_cols)
    using v_atual || p;
  return 'ok';
exception when check_violation or invalid_text_representation or not_null_violation then
  return 'invalido';
end $$;
revoke all on function public.admin_vigia_config(jsonb) from public, anon;
grant execute on function public.admin_vigia_config(jsonb) to authenticated;

notify pgrst, 'reload schema';
