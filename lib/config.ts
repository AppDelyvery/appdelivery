import type { SupabaseClient } from "@supabase/supabase-js";
import type { TabelaPreco } from "./precos";

// Config = tabela de preço (por veículo) + raio de matching + PIN do supervisor.
export type Config = TabelaPreco & {
  raioM: number;
  pin: string | null;
  protecaoTeto: number;
};

export const CONFIG_DEFAULT: Config = {
  baseMoto: 8, perKmMoto: 1.5, minMoto: 10,
  baseCarro: 13, perKmCarro: 2.5, minCarro: 15,
  baseVan: 20, perKmVan: 3.0, minVan: 25,
  driverPct: 0.8,
  valorParadaExtra: 3, valorEsperaBloco: 4, esperaBlocoMin: 10,
  raioM: 5000,
  pin: null,
  protecaoTeto: 300,
};

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function mapRow(r: Record<string, unknown> | null): Config {
  if (!r) return CONFIG_DEFAULT;
  return {
    baseMoto: num(r.base_moto, CONFIG_DEFAULT.baseMoto),
    perKmMoto: num(r.per_km_moto, CONFIG_DEFAULT.perKmMoto),
    minMoto: num(r.min_moto, CONFIG_DEFAULT.minMoto),
    baseCarro: num(r.base_carro, CONFIG_DEFAULT.baseCarro),
    perKmCarro: num(r.per_km_carro, CONFIG_DEFAULT.perKmCarro),
    minCarro: num(r.min_carro, CONFIG_DEFAULT.minCarro),
    baseVan: num(r.base_van, CONFIG_DEFAULT.baseVan),
    perKmVan: num(r.per_km_van, CONFIG_DEFAULT.perKmVan),
    minVan: num(r.min_van, CONFIG_DEFAULT.minVan),
    driverPct: 1 - num(r.take_rate, 0.2),
    valorParadaExtra: num(r.valor_parada_extra, CONFIG_DEFAULT.valorParadaExtra),
    valorEsperaBloco: num(r.valor_espera_bloco, CONFIG_DEFAULT.valorEsperaBloco),
    esperaBlocoMin: num(r.espera_bloco_min, CONFIG_DEFAULT.esperaBlocoMin),
    raioM: num(r.raio_m, CONFIG_DEFAULT.raioM),
    pin: (r.pin_supervisor as string | null) ?? null,
    protecaoTeto: num(r.protecao_teto, CONFIG_DEFAULT.protecaoTeto),
  };
}

// Lê a config (id=1). Aceita client de browser ou de server. Default se não houver.
export async function getConfig(sb: SupabaseClient | null): Promise<Config> {
  if (!sb) return CONFIG_DEFAULT;
  // PIN mora em config_privada desde a 0071 (só admin lê; para os demais volta vazio → pin null)
  const [{ data }, { data: priv }] = await Promise.all([
    sb.from("config").select("*").eq("id", 1).single(),
    sb.from("config_privada").select("pin_supervisor").eq("id", 1).maybeSingle(),
  ]);
  const r = data as Record<string, unknown> | null;
  return mapRow(r ? { ...r, pin_supervisor: priv?.pin_supervisor ?? null } : null);
}
