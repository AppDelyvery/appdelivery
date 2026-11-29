-- Código de entrega pra loja (Eduardo, 29/11/2026 · padrão 99 Entrega / Uber Flash / Bee Delivery):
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
