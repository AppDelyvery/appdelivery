"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Icon } from "../Icons";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { validarCnpjOuCpf, mascaraCnpjOuCpf, mascaraTelefone } from "@/lib/validacao";
import Turnstile, { TURNSTILE_ENABLED, mensagemErroAuth } from "./Turnstile";
import AddressAutocomplete, { type Lugar } from "../AddressAutocomplete";
import { registrarConsentimentos } from "@/lib/legal";
import LegalModal, { type LegalDoc } from "@/components/legal/LegalModal";

export default function CadastroNegocio() {
  const router = useRouter();
  const [form, setForm] = useState({
    nome: "",
    email: "",
    senha: "",
    telefone: "",
    razao: "",
    cnpj: "",
  });
  const [enderecoLugar, setEnderecoLugar] = useState<Lugar | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [captcha, setCaptcha] = useState<string | null>(null);
  const [captchaReset, setCaptchaReset] = useState(0); // token é de uso único
  const [aceiteTermos, setAceiteTermos] = useState(false);
  const [aceiteMkt, setAceiteMkt] = useState(false);
  const [modalDoc, setModalDoc] = useState<LegalDoc | null>(null);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setErro(null);
    const sb = getBrowserSupabase();
    if (!sb) {
      setErro("Supabase não configurado (.env.local).");
      return;
    }
    if (form.cnpj && !validarCnpjOuCpf(form.cnpj)) {
      setErro("CNPJ/CPF inválido. Confira os números (ou deixe em branco).");
      return;
    }
    if (TURNSTILE_ENABLED && !captcha) {
      setErro("Confirme o desafio anti-robô antes de continuar.");
      return;
    }
    if (!aceiteTermos) {
      setErro("Para criar a conta, é preciso aceitar os Termos de Uso e a Política de Privacidade.");
      return;
    }
    setCarregando(true);
    try {
      // 1) cria a conta (auth.users) com metadados do papel
      const { data: signup, error: e1 } = await sb.auth.signUp({
        email: form.email,
        password: form.senha,
        options: { data: { role: "estabelecimento", nome: form.nome }, captchaToken: captcha ?? undefined },
      });
      if (e1) throw e1;
      const user = signup.user;
      if (!user) throw new Error("Conta criada, mas sem sessão. Confirme se a confirmação de e-mail está desligada.");

      // 2) profile (RLS: id = auth.uid())
      const { error: e2 } = await sb
        .from("profiles")
        .insert({ id: user.id, role: "estabelecimento", nome: form.nome, telefone: form.telefone || null });
      if (e2) throw e2;

      // 3) estabelecimento (RLS: profile_id = auth.uid())
      const { error: e3 } = await sb.from("estabelecimentos").insert({
        profile_id: user.id,
        razao_social: form.razao,
        cnpj: form.cnpj || null,
        endereco: enderecoLugar?.endereco ?? null,
        lat: enderecoLugar?.lat ?? null,
        lng: enderecoLugar?.lng ?? null,
      });
      if (e3) throw e3;

      // 3.5) consentimentos LGPD (aceite demonstrável) + read-after-write interno
      await registrarConsentimentos(sb, user.id, [
        { tipo: "termos_negocio", aceito: true },
        { tipo: "privacidade", aceito: true },
        { tipo: "marketing", aceito: aceiteMkt },
      ]);

      // 4) read-after-write — a única prova de que gravou (λ.prova-na-fonte)
      const { data: check, error: e4 } = await sb
        .from("estabelecimentos")
        .select("id, razao_social")
        .eq("profile_id", user.id)
        .single();
      if (e4 || !check) throw e4 ?? new Error("Não consegui reler o estabelecimento após gravar.");

      router.push("/negocio/novo-pedido");
    } catch (err) {
      setErro(mensagemErroAuth(err, "Falha no cadastro."));
      setCaptchaReset((n) => n + 1);
    } finally {
      setCarregando(false);
    }
  }

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={enviar}>
        <div className="lg-logo">
          <div className="mark">
            <Icon name="moto" />
          </div>
          <div className="name">
            <b>APP</b>
            <span>DELYVERY</span>
          </div>
        </div>
        <div className="lg-sub">Cadastre seu negócio</div>

        <div className="field">
          <label>Nome do responsável</label>
          <input className="input" value={form.nome} onChange={set("nome")} required />
        </div>
        <div className="field">
          <label>E-mail</label>
          <input className="input" type="email" value={form.email} onChange={set("email")} required />
        </div>
        <div className="field">
          <label>Senha</label>
          <input className="input" type="password" value={form.senha} onChange={set("senha")} minLength={6} required />
        </div>
        <div className="field">
          <label>WhatsApp</label>
          <input className="input" value={form.telefone} onChange={(e) => setForm((f) => ({ ...f, telefone: mascaraTelefone(e.target.value) }))} inputMode="numeric" placeholder="(63) 90000-0000" />
        </div>
        <div className="field">
          <label>Nome do negócio</label>
          <input className="input" value={form.razao} onChange={set("razao")} required />
        </div>
        <div className="field">
          <label>CNPJ ou CPF (MEI)</label>
          <input className="input" value={form.cnpj} onChange={(e) => setForm((f) => ({ ...f, cnpj: mascaraCnpjOuCpf(e.target.value) }))} inputMode="numeric" placeholder="00.000.000/0000-00" />
        </div>
        <AddressAutocomplete label="Endereço de coleta padrão" valor={enderecoLugar} onSelecionar={setEnderecoLugar} placeholder="Rua, nº, bairro · Palmas-TO" />
        <p className="hint" style={{ marginTop: -2 }}>É daqui que suas entregas saem por padrão. Dá pra mudar a cada pedido.</p>

        <Turnstile onToken={setCaptcha} resetKey={captchaReset} />

        <label className="consent">
          <input type="checkbox" checked={aceiteTermos} onChange={(e) => setAceiteTermos(e.target.checked)} />
          <span className="ct">
            Li e concordo com os{" "}
            <button type="button" className="lk" onClick={() => setModalDoc("termos")}>Termos de Uso</button> e a{" "}
            <button type="button" className="lk" onClick={() => setModalDoc("privacidade")}>Política de Privacidade</button>.
          </span>
        </label>
        <label className="consent">
          <input type="checkbox" checked={aceiteMkt} onChange={(e) => setAceiteMkt(e.target.checked)} />
          <span className="ct">
            Aceito receber novidades e ofertas por WhatsApp e e-mail. <i>(Opcional)</i>
          </span>
        </label>

        {erro && (
          <div className="trust-banner" style={{ background: "var(--warn-bg)", borderColor: "#f3d6a8", color: "var(--warn)" }}>
            <Icon name="shield" />
            <div>{erro}</div>
          </div>
        )}

        <button className="btn btn-primary" type="submit" disabled={carregando} style={{ marginTop: 6 }}>
          <Icon name={carregando ? "spinner" : "checkThin"} /> {carregando ? "Criando conta…" : "Criar conta e começar"}
        </button>
        <div className="lg-foot">
          Já tem conta?{" "}
          <Link href="/login" style={{ color: "var(--brand)", fontWeight: 700 }}>
            Entrar
          </Link>
        </div>
      </form>
      <LegalModal doc={modalDoc} onClose={() => setModalDoc(null)} />
    </div>
  );
}
