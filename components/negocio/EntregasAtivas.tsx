"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import NegocioShell from "./NegocioShell";
import { Icon } from "../Icons";
import CodigoEntregaLoja from "./CodigoEntregaLoja";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { money } from "@/lib/precos";

type Entrega = {
  id: string; status: string; coleta: string; entrega: string;
  created_at: string; token: string; preco: number | null; veiculo: string; entregador: string | null;
};

const LABEL: Record<string, string> = {
  buscando: "Procurando entregador", aceito: "Entregador a caminho da coleta",
  a_caminho_coleta: "A caminho da coleta", coletado: "Coletado", a_caminho_entrega: "A caminho da entrega",
};

const PILL: Record<string, string> = {
  buscando: "pend", aceito: "live", a_caminho_coleta: "live", coletado: "coletado", a_caminho_entrega: "ok",
};
function iniciais(nome: string) {
  const p = nome.trim().split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] ?? "") + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase() || "?";
}

function haMin(iso: string): string {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return min < 1 ? "agora" : min < 60 ? `há ${min} min` : `há ${Math.floor(min / 60)}h`;
}

export default function EntregasAtivas() {
  const [itens, setItens] = useState<Entrega[] | null>(null);

  useEffect(() => {
    let vivo = true;
    const puxar = async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data } = await sb.rpc("minhas_entregas_ativas");
      if (vivo) setItens((data as Entrega[]) ?? []);
    };
    puxar();
    const t = setInterval(puxar, 6000);
    return () => { vivo = false; clearInterval(t); };
  }, []);

  return (
    <NegocioShell title="Entregas ativas">
      <div className="pg99-cab">
        <p className="pg99-sub">Em andamento agora{itens ? ` · ${itens.length}` : ""}</p>
        <Link href="/negocio/novo-pedido" className="btn btn-primary pg99-acao">
          <Icon name="pkg" /> Nova entrega
        </Link>
      </div>

      {itens == null ? (
        <div className="card ea99-vazio">Carregando…</div>
      ) : itens.length === 0 ? (
        <div className="card ea99-vazio">
          <span className="i"><Icon name="pkg" /></span>
          <p>Nenhuma entrega ativa no momento.</p>
        </div>
      ) : (
        <div className="ea99-lista">
          {itens.map((e) => (
            <div key={e.id} className="card ea99">
              <div className="ea99-l1">
                <span className={`pill99 ${PILL[e.status] ?? "neutro"}`}>{LABEL[e.status] ?? e.status}</span>
                <span className="ea99-id">#{e.id.slice(0, 8)} · {haMin(e.created_at)}</span>
              </div>
              <div className="e99-rpts ea99-pts">
                <div className="p"><span className="m" /><div><div className="a">{e.coleta}</div><div className="s">coleta</div></div></div>
                <div className="p"><span className="m d" /><div><div className="a">{e.entrega}</div><div className="s">entrega</div></div></div>
              </div>
              <CodigoEntregaLoja pedidoId={e.id} status={e.status} compacto />
              <div className="ea99-pe">
                {e.entregador ? <span className="c99-av">{iniciais(e.entregador)}</span> : <span className="c99-av"><Icon name="spinner" /></span>}
                <div className="ea99-quem">
                  <b>{e.entregador ?? "Procurando entregador"}</b>
                  {e.preco != null && <span className="nw">{money(e.preco)}</span>}
                </div>
                <a href={`/rastreio/${e.token}`} target="_blank" rel="noreferrer" className="btn btn-primary ea99-btn">
                  Acompanhar
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </NegocioShell>
  );
}
