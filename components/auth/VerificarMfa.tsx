"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";

// 2ª etapa do login do admin (0076): sem ela a conta não vale como admin nem no banco.
export default function VerificarMfa() {
  const router = useRouter();
  const [factorId, setFactorId] = useState<string | null>(null);
  const [codigo, setCodigo] = useState("");
  const [erro, setErro] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);

  useEffect(() => {
    const sb = getBrowserSupabase();
    if (!sb) return;
    sb.auth.mfa.listFactors().then(({ data }) => {
      const f = data?.totp?.find((x) => x.status === "verified");
      if (f) setFactorId(f.id);
      else router.replace("/admin");
    });
  }, [router]);

  async function verificar(e: React.FormEvent) {
    e.preventDefault();
    const sb = getBrowserSupabase();
    if (!sb || !factorId) return;
    setCarregando(true);
    setErro(null);
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId, code: codigo.trim() });
    if (error) {
      setErro("Código inválido ou vencido. Confira o app autenticador e tente de novo.");
      setCarregando(false);
      return;
    }
    router.replace("/admin");
    router.refresh();
  }

  async function sair() {
    await getBrowserSupabase()?.auth.signOut();
    router.replace("/login");
  }

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={verificar}>
        <div className="lg-logo">
          <div className="mark">
            <Icon name="shield" />
          </div>
          <div className="name">
            <b>APP</b>
            <span>DELYVERY</span>
          </div>
        </div>
        <div className="lg-sub">Verificação em 2 etapas</div>
        <p className="hint" style={{ marginTop: 0 }}>Abra o app autenticador no celular e digite o código de 6 dígitos.</p>

        <div className="field">
          <label>Código</label>
          <input
            className="input"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={codigo}
            onChange={(e) => setCodigo(e.target.value.replace(/\D/g, ""))}
            autoFocus
            required
          />
        </div>

        {erro && (
          <div className="trust-banner" style={{ background: "var(--warn-bg)", borderColor: "#f3d6a8", color: "var(--warn)" }}>
            <Icon name="shield" />
            <div>{erro}</div>
          </div>
        )}

        <button className="btn btn-primary" type="submit" disabled={carregando || !factorId || codigo.length !== 6} style={{ marginTop: 6 }}>
          <Icon name={carregando ? "spinner" : "check"} /> {carregando ? "Verificando…" : "Confirmar"}
        </button>
        <div className="lg-foot">
          <button type="button" onClick={sair} style={{ background: "none", border: 0, color: "var(--brand)", fontWeight: 700, cursor: "pointer" }}>
            Sair e entrar com outra conta
          </button>
        </div>
      </form>
    </div>
  );
}
