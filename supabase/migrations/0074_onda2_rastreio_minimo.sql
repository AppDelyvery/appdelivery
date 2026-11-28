-- Onda 2 · rastreio público com PII mínima e validade (auditoria R7: placa, coordenada e código para sempre).
-- O link vale enquanto a corrida está aberta e até 48 h depois de entregue/cancelada (dá tempo da avaliação D+1).
-- Código de entrega e placa: só enquanto a corrida está em andamento.
-- Foto/assinatura: fora do público — o bucket é privado (0073) e assinar URL para anon exige service_role
-- (volta por rota de servidor quando a SUPABASE_SERVICE_ROLE_KEY existir). Loja e admin seguem vendo.
-- Mesma assinatura de retorno: o front não muda.

create or replace function public.get_rastreio_publico(p_token uuid)
returns table(status pedido_status, entregador_nome text, entregador_veiculo vehicle_type, entregador_placa text,
  entregador_rating numeric, entregador_verificado boolean, lat double precision, lng double precision,
  atualizado timestamp with time zone, codigo_entrega text, entregue_at timestamp with time zone,
  comprovante_foto text, comprovante_assinatura text, coleta_lat double precision, coleta_lng double precision,
  entrega_lat double precision, entrega_lng double precision)
language sql stable security definer set search_path = public as $$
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
$$;

revoke all on function public.get_rastreio_publico(uuid) from public;
grant execute on function public.get_rastreio_publico(uuid) to anon, authenticated;
