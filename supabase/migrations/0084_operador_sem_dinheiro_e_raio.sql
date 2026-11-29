-- 0084 · DIN-14 (operador sem poder de dinheiro) + trilha de auditoria + raio no aceite.
--
-- A. Papéis. is_admin() continua sendo "admin OU operador" (despacho, aprovação, suporte, leitura).
--    Novo is_admin_pleno() = só role 'admin' (com a mesma regra de MFA/aal2 da 0076). Passam a exigir
--    admin pleno: reembolso de disputa, forçar conclusão (paga o entregador), escrever config e
--    config_privada, escrever carteira_transacoes/pagamentos na mão, mexer em preço/saldo/subconta por
--    UPDATE direto e definir subconta Asaas de terceiro. Operador segue LENDO tudo isso.
-- B. audit_log append-only: reembolso, forçar conclusão e toda mudança de config (antes/depois).
--    Ninguém do app escreve nem apaga; só o admin pleno lê.
-- C. Raio no aceite (padrão 99/Uber: só pega corrida quem está perto):
--    · lista de corridas (aceitar_corrida): GPS de até 5 min e a até config.raio_m (despacho, 5 km)
--    · oferta do despacho (aceitar_oferta): GPS de até 5 min e a até config.raio_aceite_max_m (15 km),
--      porque o fallback da 0068 já oferta o mais próximo FORA do raio quando ninguém está dentro.

-- ── A. papel pleno ───────────────────────────────────────────────────────────────────────────
create or replace function public.is_admin_pleno()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(auth_role() = 'admin', false)
     and (
       coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
       or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
     );
$$;
grant execute on function public.is_admin_pleno() to authenticated;

drop policy if exists config_write on public.config;
create policy config_write on public.config for update using (is_admin_pleno()) with check (is_admin_pleno());
drop policy if exists config_privada_admin_upd on public.config_privada;
create policy config_privada_admin_upd on public.config_privada for update using (is_admin_pleno()) with check (is_admin_pleno());
-- PIN de supervisor e segredo do push: nem LER o operador lê. A tela do operador confere o PIN
-- pela RPC pin_confere (abaixo), sem nunca receber o valor.
drop policy if exists config_privada_admin_sel on public.config_privada;
create policy config_privada_admin_sel on public.config_privada for select to authenticated using (is_admin_pleno());

create or replace function public.pin_confere(p_pin text)
 returns boolean language plpgsql security definer stable set search_path to 'public'
as $function$
declare v_pin text;
begin
  if not is_admin() then return false; end if;
  select pin_supervisor into v_pin from config_privada where id = 1;
  return v_pin is null or v_pin = '' or v_pin = coalesce(p_pin, '');
end; $function$;
revoke all on function public.pin_confere(text) from public, anon;
grant execute on function public.pin_confere(text) to authenticated;

-- operador lê o razão; escrever na mão é só do admin pleno
drop policy if exists carteira_admin on public.carteira_transacoes;
drop policy if exists carteira_admin_sel on public.carteira_transacoes;
create policy carteira_admin_sel on public.carteira_transacoes for select using (is_admin());
create policy carteira_admin on public.carteira_transacoes for all using (is_admin_pleno()) with check (is_admin_pleno());
drop policy if exists pagamentos_admin on public.pagamentos;
drop policy if exists pagamentos_admin_sel on public.pagamentos;
create policy pagamentos_admin_sel on public.pagamentos for select using (is_admin());
create policy pagamentos_admin on public.pagamentos for all using (is_admin_pleno()) with check (is_admin_pleno());

-- UPDATE direto de operador (pedidos_admin_upd / estab_admin_all / entreg_upd deixam) não toca em dinheiro.
-- RPC SECURITY DEFINER e cron passam (eh_sistema); usuário comum já é barrado pelos guards da 0072.
create or replace function public.guard_dinheiro_pleno()
 returns trigger language plpgsql security invoker set search_path to 'public'
as $function$
declare v_cols text[]; v_c text;
begin
  if eh_sistema() or not is_admin() or is_admin_pleno() then return new; end if;
  v_cols := case tg_table_name
    when 'pedidos' then array['preco_total','preco_entregador','preco_plataforma','espera_extra_min','espera_extra_valor',
                              'valor_declarado','minutos_espera','paradas_extras','distancia_km','vehicle_type','estabelecimento_id']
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

drop trigger if exists trg_guard_dinheiro_pleno on public.pedidos;
create trigger trg_guard_dinheiro_pleno before update on public.pedidos
  for each row execute function public.guard_dinheiro_pleno();
drop trigger if exists trg_guard_dinheiro_pleno on public.estabelecimentos;
create trigger trg_guard_dinheiro_pleno before update on public.estabelecimentos
  for each row execute function public.guard_dinheiro_pleno();
drop trigger if exists trg_guard_dinheiro_pleno on public.entregadores;
create trigger trg_guard_dinheiro_pleno before update on public.entregadores
  for each row execute function public.guard_dinheiro_pleno();

-- ── B. trilha de auditoria ───────────────────────────────────────────────────────────────────
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  ator uuid default auth.uid(),
  papel text default auth_role()::text,
  acao text not null,
  alvo text,
  dados jsonb
);
alter table public.audit_log enable row level security;
revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;
drop policy if exists audit_admin_sel on public.audit_log;
create policy audit_admin_sel on public.audit_log for select using (is_admin_pleno());

-- append-only: nem o dono do banco edita ou apaga linha (truncate continua sendo só do superusuário)
create or replace function public.audit_imutavel() returns trigger language plpgsql as $$
begin raise exception 'audit_log e append-only'; end $$;
drop trigger if exists trg_audit_imutavel on public.audit_log;
create trigger trg_audit_imutavel before update or delete on public.audit_log
  for each row execute function public.audit_imutavel();

create or replace function public.auditar(p_acao text, p_alvo text, p_dados jsonb)
 returns void language sql security definer set search_path to 'public' as $$
  insert into audit_log (acao, alvo, dados) values (p_acao, p_alvo, p_dados);
$$;
revoke all on function public.auditar(text, text, jsonb) from public, anon, authenticated;

create or replace function public.auditar_config() returns trigger
 language plpgsql security definer set search_path to 'public' as $$
declare v_antes jsonb := '{}'; v_depois jsonb := '{}'; k text;
begin
  for k in select jsonb_object_keys(to_jsonb(new)) loop
    if k <> 'updated_at' and (to_jsonb(new) -> k) is distinct from (to_jsonb(old) -> k) then
      -- config_privada guarda segredo (PIN): registra QUE mudou, nunca o valor
      v_antes  := v_antes  || jsonb_build_object(k, case when tg_table_name = 'config_privada' then '"***"'::jsonb else to_jsonb(old) -> k end);
      v_depois := v_depois || jsonb_build_object(k, case when tg_table_name = 'config_privada' then '"***"'::jsonb else to_jsonb(new) -> k end);
    end if;
  end loop;
  if v_depois <> '{}'::jsonb then
    perform auditar('config_alterada', tg_table_name, jsonb_build_object('antes', v_antes, 'depois', v_depois));
  end if;
  return new;
end $$;
drop trigger if exists trg_auditar_config on public.config;
create trigger trg_auditar_config after update on public.config
  for each row execute function public.auditar_config();
drop trigger if exists trg_auditar_config on public.config_privada;
create trigger trg_auditar_config after update on public.config_privada
  for each row execute function public.auditar_config();

-- resolver_disputa: corpo da 0072 (md5 = produção) com is_admin_pleno + auditoria
create or replace function public.resolver_disputa(p_disputa_id uuid, p_resolucao text, p_reembolso numeric default 0)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_status text; v_pedido uuid; v_estab uuid; v_liq numeric;
begin
  if not is_admin_pleno() then return 'nao-autorizado'; end if;
  select d.status::text, d.pedido_id into v_status, v_pedido from disputas d where d.id = p_disputa_id for update;
  if v_pedido is null then return 'nao-encontrada'; end if;
  if v_status = 'resolvida' then return 'ja-resolvida'; end if;
  select p.estabelecimento_id into v_estab from pedidos p where p.id = v_pedido for update;
  select coalesce(sum(case when tipo = 'debito' then valor else -valor end), 0) into v_liq
    from carteira_transacoes where pedido_id = v_pedido and tipo in ('debito', 'credito', 'reembolso');
  p_reembolso := coalesce(p_reembolso, 0);
  if p_reembolso < 0 then return 'reembolso-invalido'; end if;
  if p_reembolso > greatest(v_liq, 0) then return 'reembolso-acima-do-pago'; end if;
  if p_reembolso > 0 then
    update estabelecimentos set saldo_carteira = coalesce(saldo_carteira, 0) + p_reembolso where id = v_estab;
    insert into carteira_transacoes (estabelecimento_id, tipo, valor, pedido_id)
      values (v_estab, 'reembolso', p_reembolso, v_pedido);
  end if;
  update disputas set status = 'resolvida',
    resolucao = coalesce(nullif(trim(p_resolucao), ''), 'Resolvido pela operação.'),
    resolvida_at = now(), valor_reembolso = p_reembolso
  where id = p_disputa_id;
  perform auditar('disputa_resolvida', p_disputa_id::text,
    jsonb_build_object('pedido_id', v_pedido, 'reembolso', p_reembolso, 'liquido_pago', v_liq));
  return 'ok';
end; $function$;

-- admin_forcar_conclusao: corpo da 0055 (igual à produção) com is_admin_pleno + auditoria
create or replace function admin_forcar_conclusao(p_pedido_id uuid) returns text
language plpgsql security definer set search_path = public as $$
declare v_status text; v_ent uuid;
begin
  if not is_admin_pleno() then return 'nao-autorizado'; end if;
  select status, entregador_id into v_status, v_ent from pedidos where id = p_pedido_id;
  if v_status is null then return 'nao-encontrado'; end if;
  if v_ent is null then return 'sem-entregador'; end if;
  if v_status in ('entregue', 'cancelado') then return 'finalizado'; end if;
  update pedidos set status = 'entregue', entregue_at = now(),
    em_risco = false, risco_at = null, risco_motivo = null where id = p_pedido_id;
  perform auditar('conclusao_forcada', p_pedido_id::text, jsonb_build_object('status_antes', v_status, 'entregador_id', v_ent));
  return 'ok';
end; $$;

-- subconta Asaas (destino do saque): o próprio entregador, ou admin pleno — corpo de produção + pleno
create or replace function definir_subconta_entregador(p_entregador uuid, p_wallet text) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_wallet is null or length(trim(p_wallet)) = 0 then return 'wallet-vazio'; end if;
  if not (is_admin_pleno() or exists (select 1 from entregadores where id = p_entregador and profile_id = auth.uid())) then
    return 'nao-autorizado';
  end if;
  perform set_config('app.set_subconta', 'on', true);  -- libera a carve-out do guard, só nesta transação
  update entregadores set asaas_subconta_id = p_wallet
    where id = p_entregador and asaas_subconta_id is null;  -- não sobrescreve uma subconta já existente
  if not found then return 'ja-tem-ou-nao-existe'; end if;
  return 'ok';
end; $$;

-- ── C. raio no aceite ────────────────────────────────────────────────────────────────────────
alter table public.config add column if not exists raio_aceite_max_m int not null default 15000;

-- oferta: corpo da 0078 (md5 = produção) + GPS fresco e distância
create or replace function aceitar_oferta(p_oferta_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped uuid; v_ped_veic vehicle_type;
        v_posicao geography; v_pos_at timestamptz; v_lat double precision; v_lng double precision; v_max int;
begin
  select id, vehicle_type, posicao, ultima_posicao_at into v_ent, v_ent_veic, v_posicao, v_pos_at
    from entregadores where profile_id = auth.uid() and status = 'aprovado' for update;
  if v_ent is null then return 'nao-aprovado'; end if;
  if exists (select 1 from pedidos where entregador_id = v_ent
             and status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')) then
    return 'ocupado';
  end if;

  select o.pedido_id, p.vehicle_type, p.coleta_lat, p.coleta_lng into v_ped, v_ped_veic, v_lat, v_lng
    from ofertas o join pedidos p on p.id = o.pedido_id
   where o.id = p_oferta_id and o.entregador_id = v_ent and o.status = 'ofertada' and o.expira_at > now();
  if v_ped is null then return 'expirada'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;
  if v_posicao is null or v_pos_at is null or v_pos_at < now() - interval '5 minutes' then return 'sem-gps'; end if;
  select coalesce(raio_aceite_max_m, 15000) into v_max from config where id = 1;
  if v_lat is not null and v_lng is not null
     and not st_dwithin(v_posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, coalesce(v_max, 15000)) then
    return 'longe-da-coleta';
  end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = v_ped and status = 'buscando' and entregador_id is null;
  if not found then return 'indisponivel'; end if;

  update ofertas set status = 'aceita', respondida_at = now() where id = p_oferta_id;
  update ofertas set status = 'expirada', respondida_at = now()
   where pedido_id = v_ped and status = 'ofertada' and id <> p_oferta_id;
  return 'ok';
end; $$;

-- lista: corpo da 0078 (md5 = produção) + distância dentro do raio do despacho
create or replace function aceitar_corrida(p_pedido_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped_veic vehicle_type; v_online boolean; v_pos timestamptz;
        v_posicao geography; v_lat double precision; v_lng double precision; v_raio int;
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

  select vehicle_type, coleta_lat, coleta_lng into v_ped_veic, v_lat, v_lng from pedidos
   where id = p_pedido_id and status = 'buscando' and entregador_id is null;
  if v_ped_veic is null then return 'indisponivel'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;
  select coalesce(raio_m, 5000) into v_raio from config where id = 1;
  if v_lat is not null and v_lng is not null
     and not st_dwithin(v_posicao, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, coalesce(v_raio, 5000)) then
    return 'longe-da-coleta';
  end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = p_pedido_id and status = 'buscando' and entregador_id is null;
  if not found then return 'indisponivel'; end if;

  update ofertas set status = 'aceita', respondida_at = now()
    where pedido_id = p_pedido_id and entregador_id = v_ent and status = 'ofertada';
  update ofertas set status = 'expirada'
    where pedido_id = p_pedido_id and status = 'ofertada';
  return 'ok';
end; $$;
