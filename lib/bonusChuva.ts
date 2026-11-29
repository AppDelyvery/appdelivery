"use client";

import { useEffect, useState } from "react";
import { getBrowserSupabase } from "./supabase/browser";

// Bônus chuva vigente no ponto de coleta (0087). O banco é a fonte: o valor que vale
// é o travado no pedido na confirmação; aqui é só pra loja ver antes de confirmar.
// Reconsulta a cada 60 s enquanto a tela estiver aberta (o cron lê o clima a cada 10 min).
// O valor visto vai no pedido (bonus_chuva_esperado); se o banco recusar com 'bonus-mudou',
// a tela troca pelo novo com `definir` e a loja confirma de novo.
export function useBonusChuva(lat: number | null | undefined, lng: number | null | undefined): [number, (v: number) => void] {
  const [bonus, setBonus] = useState(0);
  useEffect(() => {
    if (lat == null || lng == null) { setBonus(0); return; }
    const sb = getBrowserSupabase();
    if (!sb) return;
    let vivo = true;
    const ler = async () => {
      const { data, error } = await sb.rpc("bonus_chuva_vigente", { p_lat: lat, p_lng: lng });
      if (vivo && !error) setBonus(Number(data ?? 0) || 0);
    };
    ler();
    const t = setInterval(ler, 60_000);
    return () => { vivo = false; clearInterval(t); };
  }, [lat, lng]);
  return [bonus, setBonus];
}
