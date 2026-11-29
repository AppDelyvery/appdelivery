"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import AppShell, { type ShellNavGroup, type ShellNavItem } from "../AppShell";
import type { IconName } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";

// Shell route-based da área do lojista (espelha o AdminShell). O fluxo de
// "Nova entrega" tem seu próprio shell com mapa (NovoPedidoFlow); as telas
// estáticas (histórico, carteira, comunicados, perfil) usam este.
// O drawer se adapta ao papel: operador não vê Financeiro/Integração nem gere Equipe.
// navNegocio/usePapelNegocio são a fonte única da nav do lojista (também usadas pelo NovoPedidoFlow).
export function usePapelNegocio(): string | null {
  const [papel, setPapel] = useState<string | null>(null);
  useEffect(() => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    sb.rpc("meu_papel_negocio").then(({ data }) => setPapel((data as string) ?? "operador"));
  }, []);
  return papel;
}

export function navNegocio(
  p: string,
  papel: string | null,
  opts?: { novaEntrega?: ShellNavItem; emAndamento?: ShellNavItem },
): ShellNavGroup[] {
  const it = (ic: IconName, label: string, href: string): ShellNavItem => ({ ic, label, href, active: p.startsWith(href) });
  const pleno = papel === "dono" || papel === "gerente";

  const gestao = [it("star", "Avaliações", "/negocio/avaliacoes")];
  if (pleno) {
    gestao.push(it("bolt", "Integração / API", "/negocio/integracao"));
    gestao.push(it("user", "Equipe", "/negocio/equipe"));
  }

  return [
    {
      group: "Operação",
      items: [
        opts?.novaEntrega ?? it("pkg", "Nova entrega", "/negocio/novo-pedido"),
        ...(opts?.emAndamento ? [opts.emAndamento] : []),
        it(opts?.emAndamento ? "pin" : "moto", "Entregas ativas", "/negocio/entregas"),
        it("list", "Histórico", "/negocio/historico"),
        it("chart", "Relatórios", "/negocio/relatorios"),
      ],
    },
    ...(pleno ? [{ group: "Financeiro", items: [it("money", "Carteira", "/negocio/carteira")] }] : []),
    { group: "Gestão", items: gestao },
    {
      group: "Conta",
      items: [
        it("building", "Meu negócio", "/negocio/perfil"),
        it("send", "Comunicados", "/negocio/comunicados"),
        it("help", "Central de ajuda", "/negocio/ajuda"),
        it("settings", "Configurações", "/negocio/configuracoes"),
      ],
    },
    {
      group: "Sobre",
      items: [
        it("report", "Termos de uso", "/termos"),
        it("shield", "Privacidade", "/privacidade"),
      ],
    },
  ];
}

export default function NegocioShell({ title, children }: { title: string; children: React.ReactNode }) {
  const p = usePathname();
  const papel = usePapelNegocio();
  const nav = navNegocio(p, papel);

  return (
    <AppShell title={title} nav={nav} demo="negocio" noMap topo>
      <div className="panel pg99">
        <h1 className="pg99-t">{title}</h1>
        {children}
      </div>
    </AppShell>
  );
}
