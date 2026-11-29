-- Onda 3 · antes de ligar o Asaas (auditoria 28/11: DIN-09/10, SRV-19/20/21, EST-08/09/12/13/15, ACE-04/10/19).
-- Regressão: scripts/audit/ataques/onda3.mjs (--com-migration para o pré-voo).

-- ───────────── Recarga (DIN-09/10, SRV-19/20) ─────────────
-- Crédito só uma vez (FOR UPDATE + status pendente), só se o valor pago bater e a referência for a recarga.
drop function if exists confirmar_recarga(text);
create or replace function confirmar_recarga(p_asaas_id text, p_valor numeric, p_ref text)
returns text language plpgsql security definer set search_path = public as $$
declare v_rec recargas%rowtype;
begin
  select * into v_rec from recargas where asaas_payment_id = p_asaas_id for update;
  if not found then return 'recarga-nao-encontrada'; end if;
  if p_ref is distinct from v_rec.id::text then return 'referencia-divergente'; end if;
  if p_valor is null or round(p_valor, 2) <> round(v_rec.valor, 2) then return 'valor-divergente'; end if;
  if v_rec.status <> 'pendente' then return 'ja-processada'; end if;
  update recargas set status = 'pago', pago_at = now() where id = v_rec.id;
  update estabelecimentos set saldo_carteira = coalesce(saldo_carteira, 0) + v_rec.valor where id = v_rec.estabelecimento_id;
  insert into carteira_transacoes (estabelecimento_id, tipo, valor) values (v_rec.estabelecimento_id, 'credito', v_rec.valor);
  return 'ok';
end; $$;

-- Estorno / chargeback no Asaas: tira da carteira o que foi creditado (uma vez).
create or replace function estornar_recarga(p_asaas_id text)
returns text language plpgsql security definer set search_path = public as $$
declare v_rec recargas%rowtype;
begin
  select * into v_rec from recargas where asaas_payment_id = p_asaas_id for update;
  if not found then return 'recarga-nao-encontrada'; end if;
  if v_rec.status = 'pendente' then
    update recargas set status = 'cancelada' where id = v_rec.id;
    return 'cancelada';
  end if;
  if v_rec.status <> 'pago' then return 'ja-processada'; end if;
  update recargas set status = 'estornada' where id = v_rec.id;
  update estabelecimentos set saldo_carteira = coalesce(saldo_carteira, 0) - v_rec.valor where id = v_rec.estabelecimento_id;
  insert into carteira_transacoes (estabelecimento_id, tipo, valor) values (v_rec.estabelecimento_id, 'debito', v_rec.valor);
  return 'ok';
end; $$;

revoke all on function confirmar_recarga(text, numeric, text) from public, anon, authenticated;
revoke all on function estornar_recarga(text) from public, anon, authenticated;
grant execute on function confirmar_recarga(text, numeric, text) to service_role;
grant execute on function estornar_recarga(text) to service_role;

-- ───────────── Saque (SRV-21) ─────────────
-- "pago" só quando o Asaas confirmar a transferência. 'enviado' guarda o id e mantém 'processando'.
create unique index if not exists saques_asaas_transfer_id_key on saques (asaas_transfer_id) where asaas_transfer_id is not null;

create or replace function finalizar_saque(p_saque_id uuid, p_status text, p_transfer_id text)
returns text language plpgsql security definer set search_path = public as $$
declare v_saque saques%rowtype;
begin
  if p_status not in ('enviado', 'pago', 'falhou') then return 'status-invalido'; end if;
  select * into v_saque from saques where id = p_saque_id for update;
  if v_saque.id is null then return 'saque-nao-encontrado'; end if;
  if v_saque.status <> 'processando' then return 'ja-finalizado'; end if;
  if p_status = 'enviado' then
    if v_saque.asaas_transfer_id is not null then return 'ja-enviado'; end if;
    update saques set asaas_transfer_id = p_transfer_id where id = p_saque_id;
  elsif p_status = 'pago' then
    update saques set status = 'pago', asaas_transfer_id = coalesce(p_transfer_id, asaas_transfer_id) where id = p_saque_id;
  else
    update entregadores set saldo = saldo + v_saque.valor where id = v_saque.entregador_id;  -- estorna o valor cheio
    update saques set status = 'falhou' where id = p_saque_id;
  end if;
  return 'ok';
end; $$;

-- Webhook TRANSFER_DONE / TRANSFER_FAILED / TRANSFER_CANCELLED.
create or replace function finalizar_saque_por_transfer(p_transfer_id text, p_status text)
returns text language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if p_status not in ('pago', 'falhou') then return 'status-invalido'; end if;
  select id into v_id from saques where asaas_transfer_id = p_transfer_id;
  if v_id is null then return 'saque-nao-encontrado'; end if;
  return finalizar_saque(v_id, p_status, p_transfer_id);
end; $$;

revoke all on function finalizar_saque(uuid, text, text) from public, anon, authenticated;
revoke all on function finalizar_saque_por_transfer(text, text) from public, anon, authenticated;
grant execute on function finalizar_saque(uuid, text, text) to service_role;
grant execute on function finalizar_saque_por_transfer(text, text) to service_role;

-- ───────────── Despacho (EST-08/09/12) ─────────────
alter table cancelamentos drop constraint if exists cancelamentos_por_check;
alter table cancelamentos add constraint cancelamentos_por_check
  check (por in ('entregador', 'estabelecimento', 'cliente', 'admin', 'sistema'));

-- 1 pedido ativo por entregador, garantido pelo banco (fim da corrida entre dois aceites).
create unique index if not exists pedidos_um_ativo_por_entregador on pedidos (entregador_id)
  where status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega');

create or replace function aceitar_oferta(p_oferta_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped uuid; v_ped_veic vehicle_type;
begin
  select id, vehicle_type into v_ent, v_ent_veic from entregadores where profile_id = auth.uid() and status = 'aprovado' for update;
  if v_ent is null then return 'nao-aprovado'; end if;
  if exists (select 1 from pedidos where entregador_id = v_ent
             and status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')) then
    return 'ocupado';
  end if;

  select o.pedido_id, p.vehicle_type into v_ped, v_ped_veic
    from ofertas o join pedidos p on p.id = o.pedido_id
   where o.id = p_oferta_id and o.entregador_id = v_ent and o.status = 'ofertada' and o.expira_at > now();
  if v_ped is null then return 'expirada'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = v_ped and status = 'buscando' and entregador_id is null;
  if not found then return 'indisponivel'; end if;

  update ofertas set status = 'aceita', respondida_at = now() where id = p_oferta_id;
  update ofertas set status = 'expirada', respondida_at = now()
   where pedido_id = v_ped and status = 'ofertada' and id <> p_oferta_id;
  return 'ok';
end; $$;

-- Modo "lista de corridas": só quem está online e com GPS vivo (5 min) pega corrida.
create or replace function aceitar_corrida(p_pedido_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_ent uuid; v_ent_veic vehicle_type; v_ped_veic vehicle_type; v_online boolean; v_pos timestamptz;
begin
  select id, vehicle_type, is_online, ultima_posicao_at into v_ent, v_ent_veic, v_online, v_pos
    from entregadores where profile_id = auth.uid() and status = 'aprovado' for update;
  if v_ent is null then return 'nao-aprovado'; end if;
  if not coalesce(v_online, false) then return 'offline'; end if;
  if v_pos is null or v_pos < now() - interval '5 minutes' then return 'sem-gps'; end if;

  if exists (select 1 from pedidos where entregador_id = v_ent
             and status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')) then
    return 'ocupado';
  end if;

  select vehicle_type into v_ped_veic from pedidos
   where id = p_pedido_id and status = 'buscando' and entregador_id is null;
  if v_ped_veic is null then return 'indisponivel'; end if;
  if v_ped_veic <> v_ent_veic then return 'veiculo-incompativel'; end if;

  update pedidos set entregador_id = v_ent, status = 'aceito', aceito_at = now()
   where id = p_pedido_id and status = 'buscando' and entregador_id is null;
  if not found then return 'indisponivel'; end if;

  update ofertas set status = 'aceita', respondida_at = now()
    where pedido_id = p_pedido_id and entregador_id = v_ent and status = 'ofertada';
  update ofertas set status = 'expirada'
    where pedido_id = p_pedido_id and status = 'ofertada';
  return 'ok';
end; $$;

-- Abandono automático: cobre também 'a_caminho_coleta' sem coleta, e registra como 'sistema'.
create or replace function liberar_aceites_travados()
returns integer language plpgsql security definer set search_path = public as $$
declare r record; n int := 0;
begin
  for r in
    select p.id, p.entregador_id, p.status
    from pedidos p
    join entregadores e on e.id = p.entregador_id
    where p.status in ('aceito', 'a_caminho_coleta')
      and p.coletado_at is null
      and p.aceito_at < now() - interval '120 seconds'
      and (e.ultima_posicao_at is null or e.ultima_posicao_at < now() - interval '120 seconds')
    for update of p skip locked
  loop
    insert into cancelamentos (pedido_id, entregador_id, por, motivo, status_antes)
      values (r.id, r.entregador_id, 'sistema', 'abandono automatico: aceitou e o GPS ficou parado', r.status::text);
    update entregadores set abandonos = abandonos + 1 where id = r.entregador_id;
    update pedidos set status = 'buscando', entregador_id = null, aceito_at = null where id = r.id;
    perform ofertar_proximo(r.id);
    n := n + 1;
  end loop;
  return n;
end; $$;

-- ───────────── Acesso (ACE-04/10/19) ─────────────
-- Só admin de verdade (não operador) mexe em papel.
create or replace function guard_profile_role()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;     -- SQL Editor / service role: permite seed
  if is_admin() and auth_role() = 'admin' then return new; end if;
  if tg_op = 'INSERT' and new.role in ('admin', 'operador') then
    raise exception 'cadastro com papel privilegiado nao permitido';
  end if;
  if tg_op = 'UPDATE' and new.role is distinct from old.role then
    new.role := old.role;                            -- reverte tentativa de escalonamento
  end if;
  return new;
end; $$;

create or replace function definir_operador(p_email text, p_ativar boolean)
returns text language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_role text;
begin
  if not (is_admin() and auth_role() = 'admin') then return 'so-admin'; end if;
  select id into v_id from auth.users where lower(email) = lower(trim(p_email));
  if v_id is null then return 'usuario-nao-encontrado'; end if;
  select role::text into v_role from profiles where id = v_id;
  if v_role is null then return 'sem-perfil'; end if;
  if p_ativar and v_role <> 'estabelecimento' then return 'papel-incompativel'; end if;
  if not p_ativar and v_role <> 'operador' then return 'nao-e-operador'; end if;
  update profiles set role = (case when p_ativar then 'operador' else 'estabelecimento' end)::user_role where id = v_id;
  return 'ok';
end; $$;

-- Dono de uma loja e membro de outra: opera sempre na própria (determinístico).
create or replace function estab_do_usuario()
returns uuid language sql stable security definer set search_path = public as $$
  select id from (
    select id, 0 as prio, created_at from estabelecimentos where profile_id = auth.uid()
    union all
    select estabelecimento_id, 1, created_at from estabelecimento_membros where profile_id = auth.uid() and ativo
  ) x order by prio, created_at, id limit 1;
$$;

-- ───────────── Jobs (EST-13/15) ─────────────
delete from cron.job_run_details where end_time < now() - interval '3 days';
select cron.schedule('limpar-log-cron', '17 3 * * *', $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$);
select cron.schedule('processar-ofertas', '15 seconds', $$select processar_ofertas()$$);  -- versionado (já existia sem migration)
