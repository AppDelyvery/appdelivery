"use client";
// Widget Cloudflare Turnstile (anti-bot) para o cadastro. O token gerado vai pro
// auth.signUp({ options: { captchaToken } }) — o Supabase Auth valida server-side no
// próprio endpoint de signup (proteção real do client signUp; captcha só no form seria teatro).
//
// Degrada gracioso: SEM `NEXT_PUBLIC_TURNSTILE_SITE_KEY` o widget não renderiza e o cadastro
// segue como hoje. Vira proteção quando a chave entra E o captcha é ligado no Supabase Auth.
//
// Onde fica a chave SECRETA: no painel do Supabase (Authentication > Bot and Abuse Protection >
// Turnstile), NÃO na Vercel. Login e cadastro vão do navegador direto pro Supabase Auth; quem
// confere o token é o servidor do Supabase. Uma checagem nossa na Vercel com o mesmo token não
// serve: o token do Turnstile vale UMA vez (a 2ª conferência volta timeout-or-duplicate) e o robô
// chamaria o /auth/v1 direto, sem passar por nós.
//
// Token é de uso único: depois de QUALQUER tentativa (certa ou errada) o form chama `reset`
// (muda `resetKey`) para o widget gerar um token novo. Sem isso, a 2ª tentativa cai em captcha_failed.
import { useEffect, useRef } from "react";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
// exposto pro form decidir se exige o token antes de enviar
export const TURNSTILE_ENABLED = !!SITE_KEY;

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string;
      remove: (id: string) => void;
      reset: (id: string) => void;
    };
  }
}

let scriptPromise: Promise<void> | null = null;
function loadScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (window.turnstile) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("turnstile load failed"));
      document.head.appendChild(s);
    });
  }
  return scriptPromise;
}

// Mensagem amigável para erro do Supabase Auth ligado a captcha (captcha_failed / sem token).
export function mensagemErroAuth(err: unknown, padrao: string): string {
  const msg = err instanceof Error ? err.message : "";
  if (/captcha/i.test(msg)) return "Não deu pra confirmar o desafio anti-robô. Marque de novo e tente outra vez.";
  return msg || padrao;
}

export default function Turnstile({ onToken, resetKey = 0 }: { onToken: (t: string | null) => void; resetKey?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onToken);
  cb.current = onToken;
  const widgetId = useRef<string | null>(null);

  useEffect(() => {
    if (!SITE_KEY || !ref.current) return;
    let cancelled = false;
    loadScript()
      .then(() => {
        if (cancelled || !window.turnstile || !ref.current) return;
        widgetId.current = window.turnstile.render(ref.current, {
          sitekey: SITE_KEY,
          callback: (t: string) => cb.current(t),
          "expired-callback": () => cb.current(null),
          "error-callback": () => cb.current(null),
        });
      })
      .catch(() => cb.current(null));
    return () => {
      cancelled = true;
      if (widgetId.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetId.current);
        } catch {}
      }
    };
  }, []);

  // token gasto: pede outro ao widget (e zera o do form até o novo chegar)
  useEffect(() => {
    if (!resetKey || !widgetId.current || !window.turnstile) return;
    cb.current(null);
    try {
      window.turnstile.reset(widgetId.current);
    } catch {}
  }, [resetKey]);

  if (!SITE_KEY) return null;
  return <div ref={ref} className="my-2" />;
}
