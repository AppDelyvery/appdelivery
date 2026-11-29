-- 0089 · Proteção (motor fase agora · item 4): o "auto-regenerativo" mínimo.
--
-- 1. Config versionada: toda mudança em `config` grava um retrato em `config_versoes`
--    (versão, json, quem, quando, status pendente | boa | ruim). config_restaurar(versao) volta
--    a config inteira para aquele retrato: só admin pleno ou o sistema (cron / service role).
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
--    b) compara as métricas depois da última mudança de config com as de antes. Piorou além do
--       limiar, com amostra mínima dos dois lados: no modo 'reverter' volta pra última versão boa,
--       marca a versão como ruim e alerta; no modo 'alertar' (PADRÃO) só alerta.
--    Alerta = push pros admins + faixa no Dashboard + gancho de WhatsApp SEM provedor (no-op).
--    Toda ação do vigia vai pro audit_log. Chave geral vigia_config.ativo.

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
  avaliacao     jsonb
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

create or replace function public.versionar_config() returns trigger
 language plpgsql security definer set search_path to 'public' as $$
declare v_mudou text[] := '{}'; k text;
begin
  for k in select jsonb_object_keys(config_retrato(to_jsonb(new))) loop
    if (to_jsonb(new) -> k) is distinct from (to_jsonb(old) -> k) then v_mudou := v_mudou || k; end if;
  end loop;
  if cardinality(v_mudou) = 0 then return new; end if;
  -- mudou só o que a restauração não mexe (cobrança/infra): versão nasce boa, o vigia não julga
  insert into config_versoes (dados, mudou, status, avaliada_at)
  values (config_retrato(to_jsonb(new)), v_mudou,
          case when v_mudou <@ config_chaves_fora() then 'boa' else 'pendente' end,
          case when v_mudou <@ config_chaves_fora() then now() end);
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

create or replace function public.config_restaurar(p_versao bigint)
 returns text language plpgsql security definer set search_path to 'public' as $$
declare v_dados jsonb; v_atual jsonb; v_cols text; v_antes bigint; v_nova bigint; v_mudou text[];
begin
  if not (is_admin_pleno() or chamada_do_sistema()) then return 'nao-autorizado'; end if;
  select dados into v_dados from config_versoes where versao = p_versao;
  if v_dados is null then return 'nao-encontrada'; end if;
  select to_jsonb(c) into v_atual from config c where id = 1 for update;

  -- só colunas que existem hoje, que estão no retrato e que a restauração pode mexer
  select string_agg(quote_ident(k), ', ' order by k), array_agg(k order by k)
    into v_cols, v_mudou
    from jsonb_object_keys(v_dados) k
   where v_atual ? k and not (k = any(config_chaves_fora()))
     and (v_dados -> k) is distinct from (v_atual -> k);
  if v_cols is null then return 'sem-mudanca'; end if;

  select coalesce(max(versao), 0) into v_antes from config_versoes;
  execute format('update config set (%1$s) = (select %1$s from jsonb_populate_record(null::config, $1)) where id = 1', v_cols)
    using v_atual || v_dados;
  select max(versao) into v_nova from config_versoes where versao > v_antes;
  -- o retrato que a restauração gerou é o de uma versão boa: nasce boa e aponta de onde veio
  update config_versoes set origem = 'restauracao', restaurada_de = p_versao, status = 'boa', avaliada_at = now()
   where versao = v_nova;
  perform auditar('config_restaurada', p_versao::text,
    jsonb_build_object('nova_versao', v_nova, 'mudou', v_mudou, 'por', case when chamada_do_sistema() then 'sistema' else 'admin' end));
  return 'ok';
end $$;
revoke all on function public.config_restaurar(bigint) from public, anon;
grant execute on function public.config_restaurar(bigint) to authenticated;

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
  janela_min              int not null default 60    check (janela_min between 10 and 1440),
  base_min                int not null default 1440  check (base_min between 30 and 20160),
  amostra_min_pedidos     int not null default 20    check (amostra_min_pedidos between 5 and 10000),
  amostra_min_ofertas     int not null default 30    check (amostra_min_ofertas between 5 and 10000),
  sem_entregador_min      int not null default 10    check (sem_entregador_min between 1 and 240),
  piora_aceite_pct        numeric not null default 50 check (piora_aceite_pct between 5 and 1000),
  piora_aceite_min_s      int not null default 60    check (piora_aceite_min_s between 0 and 3600),
  piora_sem_entregador_pp numeric not null default 15 check (piora_sem_entregador_pp between 1 and 100),
  piora_recusa_pp         numeric not null default 20 check (piora_recusa_pp between 1 and 100),
  piora_cancel_pp         numeric not null default 10 check (piora_cancel_pp between 1 and 100),
  whatsapp_destino        text,
  updated_at              timestamptz not null default now()
);
insert into public.vigia_config (id) values (1) on conflict (id) do nothing;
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
create or replace function public.vigia_metricas(p_ini timestamptz, p_fim timestamptz)
 returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare v_x int; r jsonb; o jsonb; ca jsonb;
begin
  select coalesce(sem_entregador_min, 10) into v_x from vigia_config where id = 1;
  v_x := coalesce(v_x, 10);

  with ped as (
    select p.id, p.status::text st, coalesce(p.buscando_desde, p.created_at) desde, p.aceito_at
      from pedidos p
     where coalesce(p.buscando_desde, p.created_at) >= p_ini and coalesce(p.buscando_desde, p.created_at) < p_fim
  ), ace as (
    select extract(epoch from (p.aceito_at - coalesce(p.buscando_desde, p.created_at))) s
      from pedidos p
     where p.aceito_at >= p_ini and p.aceito_at < p_fim and p.aceito_at >= coalesce(p.buscando_desde, p.created_at)
  ), atr as (
    select count(*) filter (where
             (aceito_at is not null and aceito_at - desde > make_interval(mins => v_x))
          or (aceito_at is null and st = 'buscando' and p_fim - desde > make_interval(mins => v_x))
          or (aceito_at is null and st = 'cancelado' and coalesce(
               (select max(c.created_at) from cancelamentos c where c.pedido_id = ped.id), p_fim) - desde > make_interval(mins => v_x))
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
  from oferta_eventos where enviada_at >= p_ini and enviada_at < p_fim;

  -- cancelamentos: toda linha (inclui entregador que desistiu e o pedido voltou pro pool);
  -- pedidos_cancelados: só os que terminaram cancelados (denominador = pedidos da janela)
  select jsonb_build_object(
    'cancelamentos', count(*),
    'pedidos_cancelados', count(distinct c.pedido_id) filter (where p.status = 'cancelado'),
    'taxa_cancel', round((count(distinct c.pedido_id) filter (where p.status = 'cancelado'))::numeric
                         / nullif((r ->> 'pedidos')::int, 0), 4))
  into ca
  from cancelamentos c join pedidos p on p.id = c.pedido_id
  where c.created_at >= p_ini and c.created_at < p_fim;

  return jsonb_build_object('ini', p_ini, 'fim', p_fim, 'sem_entregador_min', v_x) || r || o || ca;
end $$;
revoke all on function public.vigia_metricas(timestamptz, timestamptz) from public, anon, authenticated;

-- ═════════════════════════ 4. alertas ═════════════════════════
create table if not exists public.vigia_alertas (
  id            uuid primary key default gen_random_uuid(),
  at            timestamptz not null default now(),
  tipo          text not null,
  titulo        text not null,
  texto         text not null,
  chave         text not null unique,      -- dedupe: o mesmo problema não alerta 2 vezes
  dados         jsonb,
  canais        jsonb,
  resolvido_at  timestamptz,
  resolvido_por uuid
);
create index if not exists vigia_alertas_abertos_ix on public.vigia_alertas (at desc) where resolvido_at is null;
alter table public.vigia_alertas enable row level security;
revoke all on public.vigia_alertas from anon, authenticated;
grant select on public.vigia_alertas to authenticated;
drop policy if exists vigia_alertas_sel on public.vigia_alertas;
create policy vigia_alertas_sel on public.vigia_alertas for select using (is_admin());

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

create or replace function public.vigia_alertar(p_tipo text, p_titulo text, p_texto text, p_chave text, p_dados jsonb default null)
 returns uuid language plpgsql security definer set search_path to 'public' as $$
declare v_id uuid; v_wa text;
begin
  insert into vigia_alertas (tipo, titulo, texto, chave, dados)
  values (p_tipo, p_titulo, p_texto, coalesce(p_chave, gen_random_uuid()::text), p_dados)
  on conflict (chave) do nothing
  returning id into v_id;
  if v_id is null then return null; end if;
  perform notificar_evento('vigia', v_id);          -- push pros admins (no-op sem push_dispatch_url)
  v_wa := vigia_whatsapp_hook(v_id);
  update vigia_alertas set canais = jsonb_build_object('push', true, 'painel', true, 'whatsapp', v_wa) where id = v_id;
  perform auditar('vigia_alerta', v_id::text, jsonb_build_object('tipo', p_tipo, 'titulo', p_titulo, 'chave', p_chave));
  return v_id;
end $$;
revoke all on function public.vigia_alertar(text, text, text, text, jsonb) from public, anon, authenticated;

-- push do alerta: a rota /api/notify/dispatch chama isto quando tipo = 'vigia' (gated pelo segredo)
create or replace function public.subs_do_alerta_vigia(p_secret text, p_id uuid)
 returns table(endpoint text, p256dh text, auth text, titulo text, corpo text, url text)
 language plpgsql security definer set search_path to 'public' as $$
declare v_secret text; v_t text; v_c text;
begin
  select push_dispatch_secret into v_secret from config_privada where id = 1;
  if v_secret is null or p_secret is null or p_secret <> v_secret then return; end if;
  select a.titulo, a.texto into v_t, v_c from vigia_alertas a where a.id = p_id;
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
create or replace function public.vigia_ciclo(p_agora timestamptz default now())
 returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  cf vigia_config; v config_versoes; v_boa bigint; v_res text;
  n_relogio int := 0; n_oferta int := 0; n_alertas int := 0;
  r record; antes jsonb; depois jsonb; motivos text[] := '{}'; v_acao text := 'nada';
  a numeric; d numeric;
begin
  select * into cf from vigia_config where id = 1;
  if cf.id is null or not cf.ativo then return jsonb_build_object('vigia', 'desligado'); end if;

  -- ── (a) conserto mecânico (o que nenhum cron de hoje cobre) ──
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

  -- ── (a) alertas do que não é mecânico ──
  for r in select p.id, extract(epoch from (p_agora - coalesce(p.buscando_desde, p.created_at)))::int / 60 min
             from pedidos p
            where p.status = 'buscando' and p.entregador_id is null
              and coalesce(p.buscando_desde, p.created_at) < p_agora - make_interval(mins => cf.sem_entregador_min)
  loop
    if vigia_alertar('sem_entregador', 'pedido sem entregador',
         'Pedido ' || left(r.id::text, 8) || ' está há ' || r.min || ' min sem entregador.',
         'sem-entregador:' || r.id, jsonb_build_object('pedido_id', r.id, 'min', r.min)) is not null then
      n_alertas := n_alertas + 1;
    end if;
  end loop;
  for r in select p.entregador_id, count(*) n from pedidos p
            where p.entregador_id is not null and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
            group by 1 having count(*) > 1
  loop
    if vigia_alertar('entregador_duplo', 'entregador com 2 corridas',
         'Um entregador está com ' || r.n || ' corridas ativas ao mesmo tempo. Confira no Despacho.',
         'duplo:' || r.entregador_id || ':' || to_char(p_agora, 'YYYY-MM-DD'), jsonb_build_object('entregador_id', r.entregador_id, 'n', r.n)) is not null then
      n_alertas := n_alertas + 1;
    end if;
  end loop;
  -- os crons do despacho rodando (sem eles nada expira, nada reoferta, nada libera)
  for r in select j.nome, cj.active,
                  (select max(d.start_time) from cron.job_run_details d where d.jobid = cj.jobid and d.status = 'succeeded') ultimo
             from unnest(array['processar-ofertas', 'liberar-aceites-travados', 'detectar-pedidos-em-risco']) j(nome)
             left join cron.job cj on cj.jobname = j.nome
  loop
    if r.active is distinct from true or r.ultimo is null or r.ultimo < now() - interval '10 minutes' then
      if vigia_alertar('cron_parado', 'cron parado: ' || r.nome,
           'O job ' || r.nome || ' não roda com sucesso há mais de 10 min. O despacho automático pode estar parado.',
           'cron:' || r.nome || ':' || to_char(now(), 'YYYY-MM-DD HH24'), jsonb_build_object('job', r.nome, 'ultimo', r.ultimo)) is not null then
        n_alertas := n_alertas + 1;
      end if;
    end if;
  end loop;

  -- ── (b) a última mudança de config piorou a operação? ──
  select * into v from config_versoes where status = 'pendente' order by versao desc limit 1;
  if v.versao is not null and p_agora >= v.at + make_interval(mins => cf.janela_min) then
    antes  := vigia_metricas(v.at - make_interval(mins => cf.base_min), v.at);
    depois := vigia_metricas(v.at, p_agora);
    if (antes ->> 'pedidos')::int >= cf.amostra_min_pedidos and (depois ->> 'pedidos')::int >= cf.amostra_min_pedidos then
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
         where status = 'pendente' and versao <= v.versao;
        perform auditar('vigia_versao_boa', v.versao::text, jsonb_build_object('antes', antes, 'depois', depois));
        v_acao := 'boa';
      elsif cf.modo = 'reverter' then
        select max(versao) into v_boa from config_versoes where status = 'boa' and versao < v.versao;
        if v_boa is null then
          v_acao := 'piorou-sem-versao-boa';
        else
          v_res := config_restaurar(v_boa);
          update config_versoes set status = 'ruim', avaliada_at = p_agora,
                 avaliacao = jsonb_build_object('antes', antes, 'depois', depois, 'motivos', motivos, 'voltou_para', v_boa)
           where status = 'pendente' and versao > v_boa and versao <= v.versao;
          perform auditar('vigia_rollback', v.versao::text,
            jsonb_build_object('voltou_para', v_boa, 'restaurar', v_res, 'motivos', motivos, 'antes', antes, 'depois', depois));
          perform vigia_alertar('rollback', 'config revertida',
            'A config v' || v.versao || ' piorou (' || array_to_string(motivos, '; ') || '). Voltei pra v' || v_boa || '.',
            'rollback:' || v.versao, jsonb_build_object('versao', v.versao, 'voltou_para', v_boa, 'motivos', motivos));
          v_acao := 'revertida';
        end if;
      end if;
      if cardinality(motivos) > 0 and v_acao <> 'revertida' and v.alertada_at is null then
        update config_versoes set alertada_at = p_agora,
               avaliacao = jsonb_build_object('antes', antes, 'depois', depois, 'motivos', motivos)
         where versao = v.versao;
        perform auditar('vigia_alerta_piora', v.versao::text,
          jsonb_build_object('modo', cf.modo, 'motivos', motivos, 'antes', antes, 'depois', depois));
        perform vigia_alertar('piora', 'config piorou a operação',
          'Depois da config v' || v.versao || ': ' || array_to_string(motivos, '; ') || '. '
            || case when v_acao = 'piorou-sem-versao-boa' then 'Não há versão boa anterior pra voltar.'
                    else 'Modo só alertar: nada foi revertido. Restaure em Admin > Vigia se quiser.' end,
          'piora:' || v.versao, jsonb_build_object('versao', v.versao, 'motivos', motivos));
        if v_acao = 'nada' then v_acao := 'alertada'; end if;
      end if;
    else
      v_acao := 'amostra-pequena';
    end if;
  end if;

  return jsonb_build_object('modo', cf.modo, 'relogio_cascata', n_relogio, 'oferta_sem_prazo', n_oferta,
                            'alertas', n_alertas, 'versao', v.versao, 'acao', v_acao, 'motivos', motivos);
end $$;
revoke all on function public.vigia_ciclo(timestamptz) from public, anon, authenticated;

do $$ begin perform cron.unschedule('vigia'); exception when others then null; end $$;
select cron.schedule('vigia', '*/5 * * * *', $$select vigia_ciclo()$$);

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
        select v.versao, v.at, v.origem, v.restaurada_de, v.status, v.mudou, v.avaliada_at, v.alertada_at,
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
   order by a.at desc limit 5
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
    from jsonb_object_keys(p) k where v_atual ? k and k not in ('id', 'updated_at');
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
