"use client";

import { useCallback, useEffect, useState } from "react";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { money } from "@/lib/precos";

// Bônus chuva (0087): estado por região, alerta de fonte de clima fora e chave manual.
// A chave só funciona pro admin pleno (o banco barra o resto) e toda mudança vai pro audit_log.
// `compacto` = só o aviso (Dashboard); sem isso = painel completo (Configurações).
type Regiao = {
  id: number; nome: string; modo: "auto" | "ligado" | "desligado"; estado: "seco" | "leve" | "forte";
  efetivo: "seco" | "leve" | "forte"; bonus: number; mm_h: number | null;
  ultima_leitura_ok_at: string | null; fonte_fora: boolean; pode_mudar: boolean;
};

const MODOS: { k: Regiao["modo"]; txt: string }[] = [
  { k: "auto", txt: "Automático" },
  { k: "ligado", txt: "Forçar ligado" },
  { k: "desligado", txt: "Forçar desligado" },
];
const hora = (s: string | null) => (s ? new Date(s).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "nunca");

export default function ClimaPainel({ compacto = false }: { compacto?: boolean }) {
  const [regioes, setRegioes] = useState<Regiao[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [mudando, setMudando] = useState<number | null>(null);

  const carregar = useCallback(async () => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    const { data, error } = await sb.rpc("admin_clima_status");
    if (!error) setRegioes((data ?? []) as Regiao[]);
  }, []);

  useEffect(() => {
    carregar();
    const t = setInterval(carregar, 60_000);
    return () => clearInterval(t);
  }, [carregar]);

  async function mudar(r: Regiao, modo: Regiao["modo"]) {
    if (modo === r.modo) return;
    const sb = getBrowserSupabase();
    if (!sb) return;
    setMudando(r.id);
    setMsg(null);
    const { data, error } = await sb.rpc("admin_clima_modo", { p_regiao: r.id, p_modo: modo });
    // read-after-write: o que vale é o modo que voltou do banco, não o clique
    await carregar();
    setMudando(null);
    setMsg(error || data !== "ok" ? "Não mudou: só o admin principal liga ou desliga o bônus chuva." : null);
  }

  if (!regioes) return null;
  const fora = regioes.filter((r) => r.fonte_fora);

  if (compacto) {
    const ativas = regioes.filter((r) => r.bonus > 0);
    if (fora.length === 0 && ativas.length === 0) return null;
    return (
      <div className="trust-banner lj99-alerta" style={{ marginBottom: 15 }}>
        <Icon name={fora.length ? "alert" : "rain"} />
        <div>
          {fora.length > 0 && <div><b>Fonte de clima fora</b> em {fora.map((r) => r.nome).join(", ")}: o bônus chuva automático fica desligado até a leitura voltar.</div>}
          {ativas.length > 0 && <div>Bônus chuva ligado: {ativas.map((r) => `${r.nome} +${money(r.bonus)}`).join(" · ")}.</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-h"><Icon name="rain" /><h3>Bônus chuva</h3></div>
      {regioes.length === 0 && <p className="hint">Nenhuma região de clima ativa.</p>}
      {regioes.map((r) => (
        <div key={r.id} style={{ padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
            <b style={{ fontSize: 13.5 }}>{r.nome}</b>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: r.bonus > 0 ? "var(--go)" : "var(--muted)" }}>
              {r.bonus > 0 ? `ligado · +${money(r.bonus)} por entrega` : "sem bônus agora"}
            </span>
          </div>
          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>
            Chuva lida: {r.mm_h != null ? `${Number(r.mm_h).toLocaleString("pt-BR")} mm/h` : "—"} · estado {r.estado} · última leitura {hora(r.ultima_leitura_ok_at)}
          </div>
          {r.fonte_fora && (
            <div className="trust-banner lj99-alerta" style={{ marginTop: 8 }}>
              <Icon name="alert" />
              <div><b>Fonte de clima fora.</b> Sem leitura válida há mais de 30 min: o automático não liga o bônus. Se estiver chovendo, force ligado.</div>
            </div>
          )}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
            {MODOS.map((m) => (
              <button key={m.k} type="button" className={`btn ${r.modo === m.k ? "btn-primary" : "btn-ghost"}`}
                style={{ width: "auto", padding: "6px 12px", fontSize: 12 }}
                disabled={!r.pode_mudar || mudando === r.id} aria-pressed={r.modo === m.k} onClick={() => mudar(r, m.k)}>
                {m.txt}
              </button>
            ))}
          </div>
        </div>
      ))}
      {msg && <p className="hint" style={{ color: "var(--warn, #b45309)" }}>{msg}</p>}
      <p className="hint">
        Liga com 2 leituras seguidas acima do limite e desliga com 3 abaixo (leitura a cada 10 min). O bônus vai 100% pro entregador,
        a loja paga e o valor trava na confirmação do pedido. {regioes.some((r) => !r.pode_mudar) ? "Só o admin principal muda a chave." : "Toda mudança fica registrada na auditoria."}
      </p>
    </div>
  );
}
