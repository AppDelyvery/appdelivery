-- 0072 · Onda 1 da auditoria 28/11/2026 (docs/auditoria-2026-11/00-CONSOLIDADO.md) — BLINDAGEM
-- Escopo: R1 (cliente escreve em dinheiro/estado), R2 (flags GUC setáveis pelo usuário), R5 (RPCs sem validação).
-- Regressão: scripts/audit/ataques/onda1.mjs (+ onda0.mjs continua passando).
--
-- Princípio: quem é "sistema" é decidido por current_user, nunca por set_config.
--   Chamada do app (PostgREST)           → current_user = authenticated | anon   → cliente
--   Dentro de função SECURITY DEFINER    → current_user = postgres (dono)          → sistema
--   Servidor com service key / cron      → service_role | postgres                 → sistema
-- Por isso os guards abaixo são SECURITY INVOKER (se fossem DEFINER, current_user seria sempre postgres).

create or replace function public.eh_sistema()
 returns boolean language sql stable security invoker
as $$ select current_user not in ('authenticated', 'anon') $$;

-- ── 1. PEDIDOS ───────────────────────────────────────────────────────────────────────────────
-- 1a. o app não faz UPDATE direto em pedidos (tudo é RPC SECURITY DEFINER); só o admin edita na mão
drop policy if exists pedidos_party_upd on public.pedidos;
drop policy if exists pedidos_admin_upd on public.pedidos;
create policy pedidos_admin_upd on public.pedidos for update using (is_admin()) with check (is_admin());

-- 1b. guard único: saneia o INSERT (preço sempre do banco) e impõe a máquina de estados no UPDATE
create or replace function public.guard_pedido_status()
 returns trigger language plpgsql security invoker
 set search_path to 'public'
as $function$
declare v_preco jsonb; v_reta numeric; v_ativo boolean;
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
    new.preco_total      := (v_preco->>'total')::numeric;
    new.preco_entregador := (v_preco->>'entregador')::numeric;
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

drop trigger if exists trg_guard_pedido_status on public.pedidos;
create trigger trg_guard_pedido_status before insert or update on public.pedidos
  for each row execute function public.guard_pedido_status();

-- 1c. código de entrega: o entregador (e qualquer client) não lê mais; só registrar_entrega compara no banco.
--     ATENÇÃO: SELECT em pedidos agora é por coluna. Coluna nova em pedidos precisa de GRANT aqui.
revoke select on public.pedidos from anon, authenticated;
grant select (id, estabelecimento_id, entregador_id, coleta_endereco, coleta_lat, coleta_lng,
  entrega_endereco, entrega_lat, entrega_lng, cliente_final_nome, cliente_final_telefone, descricao,
  valor_declarado, vehicle_type, distancia_km, duracao_min, preco_total, preco_entregador, preco_plataforma,
  rota_geojson, status, tracking_token, created_at, aceito_at, coletado_at, entregue_at, retornar,
  paradas_extras, minutos_espera, em_risco, risco_at, risco_motivo)
  on public.pedidos to authenticated;

-- 1d. crédito do entregador idempotente por pedido (defesa extra contra replay)
create or replace function public.creditar_entregador()
 returns trigger language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_ativa boolean;
begin
  if new.status = 'entregue' and old.status is distinct from 'entregue' and new.entregador_id is not null
     and not exists (select 1 from pagamentos where pedido_id = new.id and metodo = 'carteira') then
    update entregadores set total_entregas = coalesce(total_entregas, 0) + 1 where id = new.entregador_id;
    select cobranca_ativa into v_ativa from config where id = 1;
    if v_ativa is true then
      update entregadores set saldo = coalesce(saldo, 0) + coalesce(new.preco_entregador, 0) where id = new.entregador_id;
      insert into pagamentos (pedido_id, metodo, valor, taxa, status, pago_at)
        values (new.id, 'carteira', coalesce(new.preco_entregador, 0), coalesce(new.preco_plataforma, 0), 'pago', now());
    end if;
  end if;
  return new;
end; $function$;

-- ── 2. ENTREGADORES ──────────────────────────────────────────────────────────────────────────
drop policy if exists entreg_owner_all on public.entregadores;
drop policy if exists entreg_sel on public.entregadores;
drop policy if exists entreg_ins on public.entregadores;
drop policy if exists entreg_upd on public.entregadores;
drop policy if exists entreg_admin_del on public.entregadores;
create policy entreg_sel on public.entregadores for select using (profile_id = auth.uid() or is_admin());
create policy entreg_ins on public.entregadores for insert with check (profile_id = auth.uid() or is_admin());
create policy entreg_upd on public.entregadores for update
  using (profile_id = auth.uid() or is_admin()) with check (profile_id = auth.uid() or is_admin());
create policy entreg_admin_del on public.entregadores for delete using (is_admin());

create or replace function public.guard_entregador_update()
 returns trigger language plpgsql security invoker
 set search_path to 'public'
as $function$
declare v entregadores%rowtype;
begin
  if eh_sistema() or is_admin() then return new; end if;
  if tg_op = 'INSERT' then
    -- cadastro nasce zerado: sem aprovação, sem saldo, sem nota, sem subconta
    new.status := 'cadastro'; new.saldo := 0; new.rating := 5.0; new.total_entregas := 0;
    new.asaas_subconta_id := null; new.abandonos := 0; new.cancel_pos_aceite := 0;
    new.is_online := false; new.posicao := null; new.ultima_posicao_at := null; new.created_at := now();
    return new;
  end if;
  -- UPDATE direto pelo app: a ÚNICA mudança permitida é pedir verificação (cadastro → em_verificacao).
  -- Perfil, posição e disponibilidade passam pelas RPCs (atualizar_meu_perfil_entregador etc).
  v := old;
  if old.status = 'cadastro' and new.status = 'em_verificacao' then v.status := new.status; end if;
  return v;
end; $function$;

drop trigger if exists trg_guard_entregador on public.entregadores;
create trigger trg_guard_entregador before insert or update on public.entregadores
  for each row execute function public.guard_entregador_update();

-- ── 3. ESTABELECIMENTOS ──────────────────────────────────────────────────────────────────────
-- o dono só CRIA a loja (cadastro); editar é por atualizar_meu_negocio / salvar_webhook; o resto é admin
drop policy if exists estab_owner_cud on public.estabelecimentos;
drop policy if exists estab_owner_ins on public.estabelecimentos;
drop policy if exists estab_admin_all on public.estabelecimentos;
create policy estab_owner_ins on public.estabelecimentos for insert with check (profile_id = auth.uid() or is_admin());
create policy estab_admin_all on public.estabelecimentos for all using (is_admin()) with check (is_admin());

create or replace function public.guard_estabelecimento()
 returns trigger language plpgsql security invoker
 set search_path to 'public'
as $function$
begin
  if eh_sistema() or is_admin() then return new; end if;
  if tg_op = 'INSERT' then
    new.saldo_carteira := 0; new.ativo := true; new.plano := 'prepago'; new.rating := 5.0;
    new.webhook_url := null; new.webhook_secret := null; new.created_at := now();
    return new;
  end if;
  return old;  -- UPDATE direto do app não muda nada (a RLS já barra; isto é a segunda tranca)
end; $function$;

drop trigger if exists trg_guard_estabelecimento on public.estabelecimentos;
create trigger trg_guard_estabelecimento before insert or update on public.estabelecimentos
  for each row execute function public.guard_estabelecimento();

-- ── 4. DISPUTAS ──────────────────────────────────────────────────────────────────────────────
drop policy if exists disputa_party_ins on public.disputas;
create policy disputa_party_ins on public.disputas for insert with check (
  aberta_por = auth.uid()
  and status = 'aberta' and resolucao is null and coalesce(valor_reembolso, 0) = 0
  and exists (select 1 from pedidos p where p.id = pedido_id and (
        estab_membro_de(p.estabelecimento_id)
     or exists (select 1 from entregadores en where en.id = p.entregador_id and en.profile_id = auth.uid())))
);
-- uma disputa aberta por pedido; texto com teto (NOT VALID: não reprova linha antiga)
create unique index if not exists disputas_uma_aberta_por_pedido on public.disputas (pedido_id) where status = 'aberta';
alter table public.disputas drop constraint if exists disputas_descricao_tamanho;
alter table public.disputas add constraint disputas_descricao_tamanho
  check (char_length(coalesce(descricao, '')) <= 2000) not valid;

-- reembolso nunca passa do que o lojista pagou LÍQUIDO naquele pedido (débito − estornos − reembolsos)
create or replace function public.resolver_disputa(p_disputa_id uuid, p_resolucao text, p_reembolso numeric default 0)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_status text; v_pedido uuid; v_estab uuid; v_liq numeric;
begin
  if not is_admin() then return 'nao-autorizado'; end if;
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
  return 'ok';
end; $function$;

-- ── 5. RPCs por token (cliente final, sem login) ────────────────────────────────────────────
create or replace function public.abrir_disputa_rastreio(p_token uuid, p_tipo text, p_descricao text)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare pid uuid; v_status text;
begin
  select id, status into pid, v_status from pedidos where tracking_token = p_token;
  if pid is null then return 'token-invalido'; end if;
  if v_status not in ('entregue', 'cancelado') then return 'status-invalido'; end if;
  if length(coalesce(btrim(p_descricao), '')) < 1 then return 'descricao-vazia'; end if;
  if char_length(p_descricao) > 2000 or char_length(coalesce(p_tipo, '')) > 40 then return 'texto-longo'; end if;
  if exists (select 1 from disputas where pedido_id = pid and status = 'aberta') then return 'ja-aberta'; end if;
  insert into disputas (pedido_id, papel, tipo, descricao) values (pid, 'cliente_final', p_tipo, p_descricao);
  return 'ok';
end; $function$;

create or replace function public.avaliar_por_token(p_token uuid, p_nota integer, p_comentario text)
 returns text language plpgsql security definer
 set search_path to 'public'
as $function$
declare v_ped uuid; v_ent uuid; v_status text; v_media numeric;
begin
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

-- ── 6. Webhook do lojista: só https público (fecha o SSRF pelo pg_net) ──────────────────────
create or replace function public.salvar_webhook(p_url text)
 returns text language plpgsql security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_est uuid; v_secret text; v_atual text; v_url text; v_host text;
begin
  if not estab_pleno() then raise exception 'sem permissao'; end if;
  select id, webhook_secret into v_est, v_atual from estabelecimentos where id = estab_do_usuario();
  if v_est is null then raise exception 'sem estabelecimento'; end if;
  v_url := nullif(btrim(p_url), '');
  if v_url is not null then
    if char_length(v_url) > 500 or v_url !~* '^https://[^/?#@\s]+([/?#]\S*)?$' then
      raise exception 'url-invalida: use https://';
    end if;
    v_host := lower(substring(v_url from '^https://([^/?#:]+)'));
    if v_host is null or v_host !~ '\.[a-z]{2,}$'                       -- precisa de domínio (não aceita IP)
       or v_host ~ '(^|\.)(localhost|local|internal|localdomain)$'
       or v_host ~ '(supabase\.co|supabase\.in)$' then
      raise exception 'url-invalida: endereco nao permitido';
    end if;
  end if;
  if v_atual is null then v_secret := 'whsec_' || encode(gen_random_bytes(24), 'hex'); else v_secret := v_atual; end if;
  update estabelecimentos set webhook_url = v_url, webhook_secret = v_secret where id = v_est;
  return case when v_atual is null then v_secret else null end;
end; $function$;
