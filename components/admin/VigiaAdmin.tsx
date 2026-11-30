"use client";

import { useCallback, useEffect, useState } from "react";
import AdminShell from "./AdminShell";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";

// Vigia (0089): métricas do despacho (10 min e 1 h), histórico de versões da config com botão de
// restaurar (só admin pleno; o banco barra o resto) e as últimas ações do vigia. Mobile primeiro.
type Metricas = {
  pedidos: number; aceites: number; aceite_medio_s: number | null; aceite_p90_s: number | null;
  sem_entregador: number; taxa_sem_entregador: number | null; sem_entregador_min: number;
  ofertas: number; respondidas: number; taxa_recusa: number | null; taxa_expira: number | null;
  cancelamentos: number; pedidos_cancelados: number; taxa_cancel: number | null;
};
type Versao = {
  versao: number; at: string; origem: "inicial" | "mudanca" | "restauracao"; restaurada_de: number | null; desfez?: number | null;
  status: "pendente" | "boa" | "ruim"; mudou: string[]; motivos: string[] | null; quem: string | null;
  dados: Record<string, unknown>;
};
type Acao = { at: string; acao: string; alvo: string | null; dados: Record<string, unknown> | null };
type Alerta = { id: string; at: string; tipo: string; titulo: string; texto: string; resolvido_at: string | null };
type Painel = {
  pode_mudar: boolean;
  cfg: { ativo: boolean; modo: "alertar" | "reverter"; janela_min: number; janela_max_min: number; base_dias: number; amostra_min_pedidos: number; sem_entregador_min: number; whatsapp_ligado: boolean };
  m10: Metricas; m60: Metricas; sem_entregador_agora: number;
  versoes: Versao[]; acoes: Acao[]; alertas: Alerta[];
};

const hora = (s: string) => new Date(s).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const seg = (s: number | null) => (s == null ? "—" : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 6) / 10} min`);
const pct = (x: number | null) => (x == null ? "—" : `${Math.round(x * 100)}%`);

const ACOES: Record<string, string> = {
  vigia_conserto: "Consertou travado",
  vigia_alerta: "Alerta",
  vigia_alerta_piora: "Piora detectada",
  vigia_rollback: "Config revertida",
  vigia_versao_boa: "Versão aprovada",
  vigia_alerta_visto: "Alerta visto",
  config_restaurada: "Versão restaurada",
  config_alterada: "Vigia ajustado",
};
const COR_STATUS: Record<Versao["status"], string> = { boa: "var(--go)", ruim: "var(--danger, #dc2626)", pendente: "var(--muted)" };
const TXT_STATUS: Record<Versao["status"], string> = { boa: "boa", ruim: "ruim", pendente: "em avaliação" };

function Bloco({ titulo, m }: { titulo: string; m: Metricas }) {
  const linhas: [string, string][] = [
    ["Pedidos", String(m.pedidos)],
    ["Até o aceite (média)", seg(m.aceite_medio_s)],
    ["Até o aceite (p90)", seg(m.aceite_p90_s)],
    [`Sem entregador > ${m.sem_entregador_min} min`, `${m.sem_entregador} (${pct(m.taxa_sem_entregador)})`],
    ["Ofertas", String(m.ofertas)],
    ["Recusa", pct(m.taxa_recusa)],
    ["Expiração", pct(m.taxa_expira)],
    ["Cancelamentos", String(m.cancelamentos)],
  ];
  return (
    <div style={{ flex: "1 1 260px", minWidth: 0 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "var(--muted)", textTransform: "uppercase", letterSpacing: ".04em", marginBottom: 4 }}>{titulo}</div>
      {linhas.map(([k, v]) => (
        <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0", borderBottom: "1px solid var(--line)", fontSize: 13.5 }}>
          <span style={{ color: "var(--muted)" }}>{k}</span>
          <b>{v}</b>
        </div>
      ))}
    </div>
  );
}

export default function VigiaAdmin() {
  const [p, setP] = useState<Painel | null>(null);
  const [erro, setErro] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [aberta, setAberta] = useState<number | null>(null);

  const carregar = useCallback(async () => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    const { data, error } = await sb.rpc("admin_vigia_painel");
    if (error || !data) { setErro(true); return; }
    setErro(false);
    setP(data as Painel);
  }, []);

  useEffect(() => {
    carregar();
    const t = setInterval(carregar, 60_000);
    return () => clearInterval(t);
  }, [carregar]);

  async function restaurar(v: Versao) {
    if (!window.confirm(`Voltar a configuração para a versão ${v.versao} (${hora(v.at)})? Cobrança e URL de push não mudam.`)) return;
    const sb = getBrowserSupabase();
    if (!sb) return;
    setOcupado(`v${v.versao}`);
    setMsg(null);
    const { data, error } = await sb.rpc("config_restaurar", { p_versao: v.versao });
    await carregar(); // read-after-write: o histórico que volta do banco é a prova
    setOcupado(null);
    setMsg(
      error ? "Não restaurou: erro no banco." :
      data === "ok" ? `Configuração voltou para a versão ${v.versao}.` :
      data === "sem-mudanca" ? "Essa versão já é a que está valendo." :
      data === "versao-ruim" ? "Essa versão piorou a operação e não pode voltar." :
      data === "nao-autorizado" ? "Só o admin principal restaura versões." : `Não restaurou (${String(data)}).`,
    );
  }

  async function ajustar(patch: Record<string, unknown>, chave: string) {
    const sb = getBrowserSupabase();
    if (!sb) return;
    setOcupado(chave);
    setMsg(null);
    const { data, error } = await sb.rpc("admin_vigia_config", { p: patch });
    await carregar();
    setOcupado(null);
    if (error || data !== "ok") setMsg("Não mudou: só o admin principal mexe no vigia.");
  }

  async function visto(a: Alerta) {
    const sb = getBrowserSupabase();
    if (!sb) return;
    setOcupado(a.id);
    await sb.rpc("admin_vigia_alerta_visto", { p_id: a.id });
    await carregar();
    setOcupado(null);
  }

  return (
    <AdminShell title="Vigia do despacho">
      {erro && !p && <div className="card"><p className="hint">Não deu pra carregar o vigia. Só admin e operador veem esta tela.</p></div>}
      {!p && !erro && <div className="card"><p className="hint">Carregando…</p></div>}
      {p && (
        <>
          {/* chave geral e modo */}
          <div className="card">
            <div className="card-h"><Icon name="shield" /><h3>Vigia</h3></div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
              <span className="pill99" style={{ color: p.cfg.ativo ? "var(--go)" : "var(--muted)", fontWeight: 700 }}>{p.cfg.ativo ? "Ligado" : "Desligado"}</span>
              <span className="pill99">{p.cfg.modo === "alertar" ? "Modo: só alertar" : "Modo: reverter sozinho"}</span>
              {p.sem_entregador_agora > 0 && (
                <span className="pill99" style={{ color: "var(--danger, #dc2626)", fontWeight: 700 }}>{p.sem_entregador_agora} sem entregador agora</span>
              )}
            </div>
            <p className="hint">
              A cada 5 min o vigia conserta o que travou e compara a operação antes e depois de cada mudança de configuração
              (de {p.cfg.janela_min} a {p.cfg.janela_max_min} min depois, contra o mesmo horário dos {p.cfg.base_dias} dias anteriores, mínimo de {p.cfg.amostra_min_pedidos} pedidos em cada lado).
              {p.cfg.modo === "alertar" ? " Se piorar, avisa. Não volta nada sozinho." : " Se piorar, desfaz só o que aquela mudança mexeu e avisa."}
              {" "}Aviso: push para os admins e faixa no Dashboard{p.cfg.whatsapp_ligado ? "" : " (WhatsApp ainda sem provedor)"}.
            </p>
            {p.pode_mudar && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button className={`btn ${p.cfg.ativo ? "btn-ghost" : "btn-primary"}`} disabled={!!ocupado} onClick={() => ajustar({ ativo: !p.cfg.ativo }, "ativo")}>
                  <Icon name={ocupado === "ativo" ? "spinner" : p.cfg.ativo ? "stop" : "play"} /> {p.cfg.ativo ? "Desligar vigia" : "Ligar vigia"}
                </button>
                <button className="btn btn-ghost" disabled={!!ocupado} onClick={() => ajustar({ modo: p.cfg.modo === "alertar" ? "reverter" : "alertar" }, "modo")}>
                  <Icon name={ocupado === "modo" ? "spinner" : "refresh"} /> {p.cfg.modo === "alertar" ? "Deixar reverter sozinho" : "Voltar para só alertar"}
                </button>
              </div>
            )}
            {msg && <p className="hint" style={{ marginTop: 10 }}>{msg}</p>}
          </div>

          {/* alertas abertos */}
          {p.alertas.some((a) => !a.resolvido_at) && (
            <div className="card">
              <div className="card-h"><Icon name="alert" /><h3>Alertas</h3></div>
              {p.alertas.filter((a) => !a.resolvido_at).map((a) => (
                <div key={a.id} style={{ display: "flex", gap: 10, justifyContent: "space-between", alignItems: "flex-start", padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ fontSize: 13.5 }}>{a.titulo}</b>
                    <div style={{ fontSize: 13, color: "var(--muted)", overflowWrap: "anywhere" }}>{a.texto}</div>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{hora(a.at)}</div>
                  </div>
                  <button className="btn btn-ghost" style={{ flexShrink: 0 }} disabled={!!ocupado} onClick={() => visto(a)}>
                    <Icon name={ocupado === a.id ? "spinner" : "check"} /> Visto
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* métricas */}
          <div className="card">
            <div className="card-h"><Icon name="chart" /><h3>Despacho agora</h3></div>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
              <Bloco titulo="Últimos 10 min" m={p.m10} />
              <Bloco titulo="Última 1 h" m={p.m60} />
            </div>
          </div>

          {/* versões da config */}
          <div className="card">
            <div className="card-h"><Icon name="layers" /><h3>Versões da configuração</h3></div>
            {p.versoes.length === 0 && <p className="hint">Nenhuma versão ainda.</p>}
            {p.versoes.map((v, i) => (
              <div key={v.versao} style={{ padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                  <b style={{ fontSize: 13.5 }}>
                    v{v.versao}{i === 0 ? " · valendo" : ""}
                  </b>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: COR_STATUS[v.status] }}>{TXT_STATUS[v.status]}</span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--muted)", overflowWrap: "anywhere" }}>
                  {hora(v.at)} · {v.quem ?? "admin"} ·{" "}
                  {v.origem === "inicial" ? "versão inicial" : v.origem === "restauracao" ? (v.desfez ? `vigia desfez a v${v.desfez}` : `restaurou a v${v.restaurada_de}`) : `mudou ${v.mudou.join(", ")}`}
                </div>
                {v.motivos && v.motivos.length > 0 && (
                  <div style={{ fontSize: 12.5, color: "var(--danger, #dc2626)" }}>{v.motivos.join(" · ")}</div>
                )}
                <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
                  <button className="btn btn-ghost" onClick={() => setAberta(aberta === v.versao ? null : v.versao)}>
                    <Icon name="eye" /> {aberta === v.versao ? "Esconder" : "Ver valores"}
                  </button>
                  {p.pode_mudar && i > 0 && v.status !== "ruim" && (
                    <button className="btn btn-ghost" disabled={!!ocupado} onClick={() => restaurar(v)}>
                      <Icon name={ocupado === `v${v.versao}` ? "spinner" : "refresh"} /> Restaurar
                    </button>
                  )}
                </div>
                {aberta === v.versao && (
                  <pre style={{ fontSize: 11.5, background: "var(--bg-soft, #f6f7fb)", padding: 10, borderRadius: 8, marginTop: 6, maxHeight: 260, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {Object.entries(v.dados).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => `${k}: ${JSON.stringify(val)}`).join("\n")}
                  </pre>
                )}
              </div>
            ))}
            {!p.pode_mudar && <p className="hint" style={{ marginTop: 8 }}>Só o admin principal restaura versões.</p>}
          </div>

          {/* últimas ações */}
          <div className="card">
            <div className="card-h"><Icon name="list" /><h3>Últimas ações do vigia</h3></div>
            {p.acoes.length === 0 && <p className="hint">Nada ainda.</p>}
            {p.acoes.map((a, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0", borderBottom: "1px solid var(--line)", fontSize: 13 }}>
                <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <b>{ACOES[a.acao] ?? a.acao}</b>
                  {typeof a.dados?.titulo === "string" ? ` · ${a.dados.titulo}` : ""}
                  {a.acao === "vigia_rollback" && a.dados?.voltou_para ? ` · voltou pra v${String(a.dados.voltou_para)}` : ""}
                  {a.acao === "config_restaurada" && a.alvo ? ` · v${a.alvo}` : ""}
                </span>
                <span style={{ color: "var(--muted)", flexShrink: 0 }}>{hora(a.at)}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </AdminShell>
  );
}
