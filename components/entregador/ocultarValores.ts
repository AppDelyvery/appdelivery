"use client";

import { useCallback, useEffect, useState } from "react";

// Olho de "ocultar valores" do entregador (pílula, painel e Ganhos). É só
// preferência de tela, fica no aparelho. Sem localStorage, mostra os valores.
const CHAVE = "ent_ocultar_valores";

export function useOcultarValores() {
  const [oculto, setOculto] = useState(false);
  useEffect(() => {
    try { setOculto(localStorage.getItem(CHAVE) === "1"); } catch { /* sem storage */ }
  }, []);
  const alternar = useCallback(() => {
    setOculto((o) => {
      const n = !o;
      try { localStorage.setItem(CHAVE, n ? "1" : "0"); } catch { /* sem storage */ }
      return n;
    });
  }, []);
  return { oculto, alternar };
}
