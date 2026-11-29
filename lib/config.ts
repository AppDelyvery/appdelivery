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
  // O PIN mora em config_privada (0071) e desde a 0084 só o admin pleno lê: getConfig não traz
  // mais o PIN (pin fica null). Para conferir o PIN digitado, use conferirPin.
  const { data } = await sb.from("config").select("*").eq("id", 1).single();
  return mapRow((data as Record<string, unknown> | null) ?? null);
}

// Confere o PIN de supervisor no banco (RPC pin_confere, 0084) sem expor o valor a quem digita.
// Sem PIN cadastrado → libera, como antes. Se a RPC ainda não existe (banco sem a 0084), cai no
// caminho antigo: lê o PIN de config_privada (que, nesse banco, o admin/operador ainda lê).
export async function conferirPin(sb: SupabaseClient, pin: string): Promise<boolean> {
  const { data, error } = await sb.rpc("pin_confere", { p_pin: pin });
  if (!error) return data === true;
  // fallback SÓ quando a função não existe (banco sem a 0084); qualquer outro erro nega (fail-closed)
  const semFuncao = error.code === "42883" || error.code === "PGRST202";
  if (!semFuncao) return false;
  const { data: priv } = await sb.from("config_privada").select("pin_supervisor").eq("id", 1).maybeSingle();
  const atual = (priv as { pin_supervisor?: string | null } | null)?.pin_supervisor ?? null;
  return !atual || atual === pin;
}
