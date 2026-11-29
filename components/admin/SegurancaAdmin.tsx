"use client";

import { useCallback, useEffect, useState } from "react";
import AdminShell from "./AdminShell";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";

type Cadastro = { id: string; qr: string; secret: string };

// Verificação em 2 etapas do admin (TOTP). Depois de ativar, a conta só vale como admin com o código (0076).
export default function SegurancaAdmin({ obrigatorio = false }: { obrigatorio?: boolean }) {
  const [ativo, setAtivo] = useState<boolean | null>(null);
  const [cad, setCad] = useState<Cadastro | null>(null);
  const [codigo, setCodigo] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [ocupado, setOcupado] = useState(false);

  const ler = useCallback(async () => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    const { data } = await sb.auth.mfa.listFactors();
    setAtivo(!!data?.totp?.some((f) => f.status === "verified"));
  }, []);

  useEffect(() => {
    ler();
  }, [ler]);

  async function comecar() {
    const sb = getBrowserSupabase();
    if (!sb) return;
    setOcupado(true);
    setMsg(null);
    // cadastro abandonado antes deixa fator "unverified": limpa para não bater no limite
    const { data: atuais } = await sb.auth.mfa.listFactors();
    for (const f of atuais?.all ?? []) if (f.status !== "verified") await sb.auth.mfa.unenroll({ factorId: f.id });
    const { data, error } = await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: `Admin ${new Date().toLocaleDateString("pt-BR")}` });
    setOcupado(false);
    if (error || !data) return setMsg("Não foi possível iniciar o cadastro. Tente de novo.");
    setCad({ id: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
  }

  async function confirmar(e: React.FormEvent) {
    e.preventDefault();
    const sb = getBrowserSupabase();
    if (!sb || !cad) return;
    setOcupado(true);
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: cad.id, code: codigo.trim() });
    setOcupado(false);
    if (error) return setMsg("Código inválido. Confira o app autenticador e digite o código atual.");
    setCad(null);
    setCodigo("");
    await ler(); // read-after-write: o status vem do Auth, não do clique
    // a sessão já subiu para aal2: recarrega o painel de verdade
    if (obrigatorio) return window.location.assign("/admin");
    setMsg("Verificação em 2 etapas ativada. No próximo login o código será pedido.");
  }

  return (
    <AdminShell title="Segurança da conta">
      <div className="card">
        <div className="card-h">
          <Icon name="shield" />
          <h3>Verificação em 2 etapas</h3>
        </div>

        {ativo === null && <p className="hint">Carregando…</p>}

        {ativo === true && (
          <div className="trust-banner">
            <Icon name="check" />
            <div>Ativa. Esta conta só acessa o painel admin com o código do app autenticador.</div>
          </div>
        )}

        {ativo === false && !cad && (
          <>
            {obrigatorio && (
              <div className="trust-banner">
                <Icon name="shield" />
                <div>Para entrar no painel admin, ative a verificação em 2 etapas. Leva 1 minuto.</div>
              </div>
            )}
            <p className="hint">
              Quem tem acesso ao admin mexe em dinheiro, aprovação de entregador e antecedentes. Com a verificação em 2 etapas, a senha sozinha não
              basta: o login também pede um código do celular (Google Authenticator, Microsoft Authenticator ou similar).
            </p>
            <button className="btn btn-primary" onClick={comecar} disabled={ocupado}>
              <Icon name={ocupado ? "spinner" : "shield"} /> Ativar verificação em 2 etapas
            </button>
          </>
        )}

        {cad && (
          <form onSubmit={confirmar}>
            <p className="hint">1. No app autenticador, escaneie o QR code (ou digite a chave).</p>
            <img src={cad.qr} alt="QR code para o app autenticador" style={{ width: 200, height: 200, background: "#fff", borderRadius: 12, display: "block" }} />
            <p className="hint" style={{ wordBreak: "break-all" }}>
              Chave: <b>{cad.secret}</b>
            </p>
            <div className="field">
              <label>2. Digite o código de 6 dígitos que aparece no app</label>
              <input
                className="input"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={codigo}
                onChange={(e) => setCodigo(e.target.value.replace(/\D/g, ""))}
                required
              />
            </div>
            <button className="btn btn-primary" type="submit" disabled={ocupado || codigo.length !== 6}>
              <Icon name={ocupado ? "spinner" : "check"} /> Confirmar e ativar
            </button>
          </form>
        )}

        {msg && <p className="hint" style={{ marginTop: 10 }}>{msg}</p>}
      </div>
    </AdminShell>
  );
}
