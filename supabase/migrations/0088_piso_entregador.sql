-- 0088 · Piso do entregador
-- O entregador nunca recebe menos que config.piso_entregador (R$ 7,50) numa corrida.
-- Se 80% do frete ficar abaixo, a loja paga a diferença: total sobe, plataforma não muda.
-- Aplicado dentro de preco_por_config, então pedido, cotação do app e cotação da API
-- saem da mesma conta. O bônus chuva (0087) entra por cima, no trigger do pedido.

alter table public.config add column if not exists piso_entregador numeric(10,2) not null default 7.50;
alter table public.config drop constraint if exists config_piso_ok;
alter table public.config add constraint config_piso_ok check (piso_entregador >= 0 and piso_entregador <= 100);

-- A versão de 2 argumentos sai: com a de 4 (paradas/espera com default) a chamada
-- preco_por_config('moto', dist) ficava ambígua ("is not unique") e derrubava a cotação da API
-- (cotar_via_api) em produção. A de 4 argumentos atende as duas formas de chamada.
drop function if exists public.preco_por_config(vehicle_type, numeric);

create or replace function public.preco_por_config(p_veh vehicle_type, p_dist numeric, p_paradas integer default 0, p_espera_min integer default 0)
 returns jsonb language plpgsql stable set search_path to 'public'
as $function$
declare
  v_base numeric; v_perkm numeric; v_min numeric; v_take numeric; v_total numeric;
  v_parada numeric; v_espera_bloco numeric; v_bloco_min int; v_extras numeric;
  v_piso numeric; v_ent numeric; v_plat numeric;
begin
  select case p_veh when 'moto' then base_moto when 'carro' then base_carro else base_van end,
         case p_veh when 'moto' then per_km_moto when 'carro' then per_km_carro else per_km_van end,
         case p_veh when 'moto' then min_moto when 'carro' then min_carro else min_van end,
         coalesce(take_rate, 0.2),
         coalesce(valor_parada_extra, 3), coalesce(valor_espera_bloco, 4), coalesce(espera_bloco_min, 10),
         coalesce(piso_entregador, 0)
    into v_base, v_perkm, v_min, v_take, v_parada, v_espera_bloco, v_bloco_min, v_piso
    from config where id = 1;
  v_total := round((v_base + coalesce(p_dist,0) * v_perkm)::numeric, 2);
  if v_total < v_min then v_total := v_min; end if;
  v_extras := coalesce(p_paradas,0) * v_parada
            + ceil(coalesce(p_espera_min,0)::numeric / nullif(v_bloco_min,0)) * v_espera_bloco;
  v_total := round((v_total + coalesce(v_extras,0))::numeric, 2);
  v_plat := round(v_total * v_take, 2);
  v_ent  := round(v_total * (1 - v_take), 2);
  if v_ent < v_piso then v_ent := v_piso; v_total := v_ent + v_plat; end if;
  return jsonb_build_object('total', v_total, 'entregador', v_ent, 'plataforma', v_plat);
end;
$function$;
