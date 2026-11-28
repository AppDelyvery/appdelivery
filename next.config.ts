import type { NextConfig } from "next";

// Headers de segurança (Onda 2). CSP só com diretivas que não quebram Next/Mapbox/Turnstile:
// bloqueia iframe de terceiros (clickjacking), <object>, troca de <base> e post de form para fora.
// CSP de script com nonce fica para depois (exige render dinâmico em todas as rotas).
const seguranca = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "Permissions-Policy", value: "geolocation=(self), camera=(self), microphone=(), payment=(), usb=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: seguranca }];
  },
  // A página principal (/) serve a vitrine premium estática (public/site).
  // As rotas do app (/login, /cadastro, /negocio, /entregador, /admin) seguem normais.
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/", destination: "/site/index.html" },
        { source: "/seja-entregador", destination: "/site/entregador.html" },
      ],
    };
  },
};

export default nextConfig;
