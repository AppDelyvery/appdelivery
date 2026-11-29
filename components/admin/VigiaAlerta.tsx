"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";

// Faixa do Dashboard: alertas do vigia (0089) abertos nas últimas 24 h. Some quando não há nada.
type Alerta = { id: string; at: string; tipo: string; titulo: string; texto: string };

export default function VigiaAlerta() {
  const [alertas, setAlertas] = useState<Alerta[]>([]);

  const carregar = useCallback(async () => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    const { data, error } = await sb.rpc("admin_vigia_alertas_abertos");
    if (!error) setAlertas((data ?? []) as Alerta[]);
  }, []);

  useEffect(() => {
    carregar();
    const t = setInterval(carregar, 60_000);
    return () => clearInterval(t);
  }, [carregar]);

  if (alertas.length === 0) return null;
  return (
    <div className="trust-banner lj99-alerta" style={{ marginBottom: 15 }}>
      <Icon name="alert" />
      <div style={{ minWidth: 0 }}>
        {alertas.slice(0, 3).map((a) => (
          <div key={a.id} style={{ overflowWrap: "anywhere" }}><b>Vigia: {a.titulo}.</b> {a.texto}</div>
        ))}
        <Link href="/admin/vigia" style={{ fontWeight: 700 }}>
          {alertas.length > 3 ? `Ver os ${alertas.length} alertas` : "Abrir o vigia"}
        </Link>
      </div>
    </div>
  );
}
