"use client";

import { useEffect, useState } from "react";
import { getBrowserSupabase } from "./supabase/browser";

// Espera na coleta (migration 0083). O valor COBRADO é calculado no banco na hora da coleta
// (registrar_coleta → espera_extra_calc). Aqui é só a prévia que o entregador vê no relógio,
// com as mesmas regras e os números da config.
export type RegraEspera = { tolerancia: number; porMin: number; takeRate: number };
const PADRAO: RegraEspera = { tolerancia: 10, porMin: 0.4, takeRate: 0.2 };

export function useRegraEspera(): RegraEspera {
  const [r, setR] = useState(PADRAO);
  useEffect(() => {
    (async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data } = await sb.from("config").select("espera_tolerancia_min,valor_espera_bloco,espera_bloco_min,take_rate").eq("id", 1).maybeSingle();
      const d = data as { espera_tolerancia_min?: number; valor_espera_bloco?: number; espera_bloco_min?: number; take_rate?: number } | null;
      if (!d) return;
      const bloco = Number(d.espera_bloco_min) || 10;
      setR({
        tolerancia: Number.isFinite(Number(d.espera_tolerancia_min)) ? Number(d.espera_tolerancia_min) : PADRAO.tolerancia,
        porMin: Number.isFinite(Number(d.valor_espera_bloco)) ? Number(d.valor_espera_bloco) / bloco : PADRAO.porMin,
        takeRate: Number.isFinite(Number(d.take_rate)) ? Number(d.take_rate) : PADRAO.takeRate,
      });
    })();
  }, []);
  return r;
}

// Mesma conta do espera_extra_calc: declarado pela loja = pago adiantado; teto de 60 min no total.
export function esperaExtra(minEsperados: number, declarado: number, r: RegraEspera) {
  const min = Math.min(Math.max(0, 60 - declarado), Math.max(0, Math.floor(minEsperados) - r.tolerancia - declarado));
  const valor = Math.round(min * r.porMin * 100) / 100;
  return { min, valor, entregador: Math.round(valor * (1 - r.takeRate) * 100) / 100 };
}

// "Cheguei na coleta": o banco confere que o GPS está a até 300 m do ponto e liga o relógio.
export async function chegueiNaColeta(pedidoId: string, lng: number, lat: number): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const sb = getBrowserSupabase();
  if (!sb) return { ok: false, motivo: "sem-backend" };
  const { error } = await sb.rpc("cheguei_na_coleta", { p_pedido_id: pedidoId, p_lng: lng, p_lat: lat });
  if (error) return { ok: false, motivo: error.message };
  return { ok: true };
}

// relógio que anda a cada segundo a partir de um instante
export function useDesde(iso: string | null | undefined): number {
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    if (!iso) return;
    const t = setInterval(() => setAgora(Date.now()), 1000);
    return () => clearInterval(t);
  }, [iso]);
  return iso ? Math.max(0, (agora - new Date(iso).getTime()) / 1000) : 0;
}
