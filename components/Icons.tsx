// Registro de ícones SVG inline — zero emoji (regra global Impulso).
// Portado 1:1 do protótipo. Tamanho/cor vêm do CSS do contexto (currentColor).
import type { SVGProps } from "react";

export type IconName =
  | "building" | "moto" | "chart" | "shield" | "check" | "checkThin"
  | "clock" | "pin" | "camera" | "pen" | "play" | "stop" | "refresh"
  | "pkg" | "star" | "upload" | "download" | "card" | "car" | "user" | "spinner"
  | "arrow" | "send" | "money" | "list" | "bolt" | "rain" | "van" | "menu" | "layers" | "report" | "target"
  | "help" | "alert" | "settings"
  | "eye" | "eyeOff" | "phone" | "more" | "nav" | "chev" | "x" | "logout";

const stroke = {
  fill: "none" as const,
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

const ICONS: Record<IconName, (p: SVGProps<SVGSVGElement>) => React.ReactElement> = {
  help: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.1 9a3 3 0 0 1 5.6 1c0 2-3 2.5-3 4" />
      <path d="M12 17h.01" />
    </svg>
  ),
  alert: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  ),
  settings: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H2a2 2 0 0 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H8a1.6 1.6 0 0 0 1-1.5V2a2 2 0 0 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H22a2 2 0 0 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" />
    </svg>
  ),
  building: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <rect x="4" y="2" width="16" height="20" rx="2" />
      <path d="M9 22v-4h6v4M8 6h.01M16 6h.01M8 10h.01M16 10h.01M8 14h.01M16 14h.01" />
    </svg>
  ),
  moto: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="5" cy="17" r="3" />
      <circle cx="19" cy="17" r="3" />
      <path d="M8 17h6l3-5h-3.5l-2-3H7" />
      <path d="M14 7h3" />
    </svg>
  ),
  chart: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M3 3v18h18" />
      <rect x="7" y="11" width="3" height="6" />
      <rect x="12" y="7" width="3" height="10" />
      <rect x="17" y="13" width="3" height="4" />
    </svg>
  ),
  shield: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <polyline points="9 12 11 14 15 10" />
    </svg>
  ),
  check: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} strokeWidth={3.2} {...p}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  ),
  checkThin: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} strokeWidth={2.4} {...p}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  ),
  clock: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </svg>
  ),
  pin: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M21 10c0 6-9 12-9 12s-9-6-9-12a9 9 0 0 1 18 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  ),
  camera: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M3 7h3l2-2h8l2 2h3v13H3z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  ),
  pen: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M12 19l7-7 3 3-7 7-3-3z" />
      <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18z" />
      <path d="M2 2l7.586 7.586" />
      <circle cx="11" cy="11" r="2" />
    </svg>
  ),
  play: (p) => (
    <svg viewBox="0 0 24 24" fill="currentColor" {...p}>
      <polygon points="6 4 20 12 6 20" />
    </svg>
  ),
  stop: (p) => (
    <svg viewBox="0 0 24 24" fill="currentColor" {...p}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  ),
  refresh: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  ),
  pkg: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M21 16V8l-9-5-9 5v8l9 5 9-5z" />
      <path d="M3.3 7L12 12l8.7-5M12 22V12" />
    </svg>
  ),
  star: (p) => (
    <svg viewBox="0 0 24 24" {...p}>
      <polygon points="12 2 15 9 22 9.3 16.5 14 18.5 21 12 17 5.5 21 7.5 14 2 9.3 9 9" />
    </svg>
  ),
  upload: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  ),
  download: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  ),
  menu: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  ),
  layers: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <polygon points="12 2 22 8.5 12 15 2 8.5 12 2" />
      <polyline points="2 15.5 12 22 22 15.5" />
    </svg>
  ),
  report: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M10.3 3.8 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  ),
  target: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" />
      <line x1="12" y1="1" x2="12" y2="4" />
      <line x1="12" y1="20" x2="12" y2="23" />
      <line x1="1" y1="12" x2="4" y2="12" />
      <line x1="20" y1="12" x2="23" y2="12" />
    </svg>
  ),
  card: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <line x1="2" y1="10" x2="22" y2="10" />
    </svg>
  ),
  car: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M5 13l2-5h10l2 5M3 13h18v5h-2v-2H5v2H3z" />
      <circle cx="7.5" cy="16.5" r="1" />
      <circle cx="16.5" cy="16.5" r="1" />
    </svg>
  ),
  user: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21v-1a7 7 0 0 1 14 0v1" />
    </svg>
  ),
  spinner: (p) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" {...p}>
      <path d="M12 3a9 9 0 1 0 9 9" />
    </svg>
  ),
  arrow: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} strokeWidth={2.4} {...p}>
      <line x1="5" y1="12" x2="19" y2="12" />
      <polyline points="12 5 19 12 12 19" />
    </svg>
  ),
  send: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </svg>
  ),
  money: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v10M9.5 9.2c0-1 1.1-1.7 2.5-1.7s2.5.7 2.5 1.7-1.1 1.6-2.5 1.6-2.5.7-2.5 1.7 1.1 1.7 2.5 1.7 2.5-.7 2.5-1.7" />
    </svg>
  ),
  list: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <circle cx="3.5" cy="6" r="1" />
      <circle cx="3.5" cy="12" r="1" />
      <circle cx="3.5" cy="18" r="1" />
    </svg>
  ),
  bolt: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10" />
    </svg>
  ),
  rain: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M20 16.6A5 5 0 0 0 18 7h-1.3A8 8 0 1 0 4 15.3" />
      <path d="M8 19v2" /><path d="M8 13v2" /><path d="M16 19v2" /><path d="M16 13v2" /><path d="M12 21v2" /><path d="M12 15v2" />
    </svg>
  ),
  van: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M1 6h13v10H1z" />
      <path d="M14 9h4l3 3v4h-7z" />
      <circle cx="6" cy="17.5" r="1.8" />
      <circle cx="17" cy="17.5" r="1.8" />
    </svg>
  ),
  eye: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ),
  eyeOff: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M9.9 4.2A9.6 9.6 0 0 1 12 4c6.5 0 10 8 10 8a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3.5 8 10 8a9.7 9.7 0 0 0 5.4-1.6" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
      <path d="m2 2 20 20" />
    </svg>
  ),
  phone: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z" />
    </svg>
  ),
  more: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <circle cx="5" cy="12" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="19" cy="12" r="1.4" />
    </svg>
  ),
  nav: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M3 11 22 2l-9 19-2-8-8-2z" />
    </svg>
  ),
  chev: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  ),
  x: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  ),
  logout: (p) => (
    <svg viewBox="0 0 24 24" {...stroke} {...p}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </svg>
  ),
};

export function Icon({ name, ...props }: { name: IconName } & SVGProps<SVGSVGElement>) {
  return ICONS[name](props);
}
