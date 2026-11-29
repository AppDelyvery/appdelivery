-- 0080 · (1) código de entrega pra loja e (2) entregador cancela só antes da coleta.
-- (1) Código de entrega pra loja (Eduardo, 29/11/2026 · padrão 99 Entrega / Uber Flash / Bee Delivery):
-- o remetente vê o código e repassa pra quem vai receber.
-- A coluna pedidos.codigo_entrega segue FECHADA pra leitura do client (0072). Esta função é a única porta da loja:
--   · só membro do estabelecimento do pedido (dono ou membro ativo: estab_membro_de, 0042);
--   · só com a corrida em andamento (aceito → a_caminho_entrega). Antes de aceitar e depois de fechar, devolve null.
-- Entregador e anon não leem (o entregador recebe o código de quem recebe; anon nem executa).
create or replace function public.codigo_entrega_loja(p_pedido_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select p.codigo_entrega
    from pedidos p
   where p.id = p_pedido_id
     and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
     and estab_membro_de(p.estabelecimento_id);
$$;

revoke all on function public.codigo_entrega_loja(uuid) from public, anon;
grant execute on function public.codigo_entrega_loja(uuid) to authenticated;

-- Cancelamento do entregador SÓ antes da coleta (mesmo padrão de mercado, Eduardo 29/11/2026).
-- Com a encomenda na mão (coletado/a_caminho_entrega) o entregador não cancela sozinho: aciona o suporte
-- ("Problema com a entrega" no app) e a operação cancela/devolve pelo admin_cancelar_pedido (0055), que segue igual.
-- O resto é a 0043: motivo obrigatório, registro em cancelamentos, conta na confiabilidade e volta pra 'buscando'.
create or replace function cancelar_corrida_entregador(p_pedido_id uuid, p_motivo text)
returns text
language plpgsql security definer
set search_path = public
as $$
declare v_ent uuid; v_status text;
begin
  select id into v_ent from entregadores where profile_id = auth.uid() and status = 'aprovado';
  if v_ent is null then raise exception 'nao aprovado'; end if;
  if coalesce(btrim(p_motivo),'') = '' then raise exception 'motivo obrigatorio'; end if;

  select status into v_status from pedidos where id = p_pedido_id and entregador_id = v_ent;
  if v_status is null then raise exception 'corrida nao e sua'; end if;
  if v_status in ('coletado','a_caminho_entrega') then
    raise exception 'encomenda coletada: acione o suporte';
  end if;
  if v_status not in ('aceito','a_caminho_coleta') then
    raise exception 'corrida nao esta em andamento';
  end if;

  insert into cancelamentos (pedido_id, entregador_id, por, motivo, status_antes)
    values (p_pedido_id, v_ent, 'entregador', btrim(p_motivo), v_status);

  -- ainda não coletou → devolve pro pool E conta contra a confiabilidade
  update entregadores set cancel_pos_aceite = cancel_pos_aceite + 1 where id = v_ent;
  update pedidos set status = 'buscando', entregador_id = null, aceito_at = null where id = p_pedido_id;
  return 'pool';
end;
$$;

revoke all on function cancelar_corrida_entregador(uuid, text) from public, anon;
grant execute on function cancelar_corrida_entregador(uuid, text) to authenticated;
