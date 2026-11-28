-- Onda 2 · canal de GPS ao vivo `pedido:{tracking_token}` vira PRIVADO (auditoria R7: qualquer um escutava e injetava posição).
-- Emitir (Broadcast = INSERT em realtime.messages): só o entregador da corrida, com a corrida em andamento.
-- Ouvir (SELECT): quem tem o link (o token é o segredo, igual ao rastreio), só com a corrida em andamento; admin sempre.
-- O front passa a abrir o canal com { private: true } (lib/realtime.ts). Canais públicos de outras telas não mudam.

create or replace function public.pode_ouvir_gps(p_topic text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(is_admin(), false) or exists (
    select 1 from pedidos p
     where 'pedido:' || p.tracking_token::text = p_topic
       and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
  );
$$;

create or replace function public.pode_emitir_gps(p_topic text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from pedidos p join entregadores e on e.id = p.entregador_id
     where 'pedido:' || p.tracking_token::text = p_topic
       and e.profile_id = auth.uid()
       and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
  );
$$;

revoke all on function public.pode_ouvir_gps(text), public.pode_emitir_gps(text) from public;
grant execute on function public.pode_ouvir_gps(text) to anon, authenticated;
grant execute on function public.pode_emitir_gps(text) to authenticated;

drop policy if exists gps_ouvir on realtime.messages;
drop policy if exists gps_emitir on realtime.messages;

create policy gps_ouvir on realtime.messages for select to anon, authenticated
  using (realtime.messages.extension = 'broadcast' and public.pode_ouvir_gps(realtime.topic()));

create policy gps_emitir on realtime.messages for insert to authenticated
  with check (realtime.messages.extension = 'broadcast' and public.pode_emitir_gps(realtime.topic()));
