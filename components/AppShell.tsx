"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Icon, type IconName } from "./Icons";
import UserMenu from "./UserMenu";

export type Persona = "negocio" | "entregador" | "admin";
export type ShellNavItem = {
  ic: IconName;
  label: string;
  active?: boolean;
  badge?: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
};
export type ShellNavGroup = { group: string; items: ShellNavItem[] };

export default function AppShell({
  title,
  nav,
  noMap = false,
  topo = false,
  children,
}: {
  title: string;
  nav: ShellNavGroup[];
  demo?: Persona; // mantido só p/ compatibilidade dos callers; não há mais troca de persona
  noMap?: boolean;
  /** Redesign B: navegação no topo (menus por grupo) no computador; no celular, logo + menu. */
  topo?: boolean;
  children: React.ReactNode;
}) {
  const [navOpen, setNavOpen] = useState(false);
  const [grupoAberto, setGrupoAberto] = useState<string | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const fechar = () => {
    setNavOpen(false);
    setGrupoAberto(null);
  };
  useEffect(() => {
    if (!grupoAberto) return;
    const fora = (e: MouseEvent) => {
      if (navRef.current && !navRef.current.contains(e.target as Node)) setGrupoAberto(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setGrupoAberto(null);
    document.addEventListener("mousedown", fora);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", fora);
      document.removeEventListener("keydown", esc);
    };
  }, [grupoAberto]);

  const itemTopo = (it: ShellNavItem, cls: string) =>
    it.href ? (
      <Link key={it.label} href={it.href} className={`${cls}${it.active ? " on" : ""}`} onClick={fechar}>
        {cls === "tn99-mi" && <Icon name={it.ic} />}
        <span>{it.label}</span>
      </Link>
    ) : (
      <button key={it.label} type="button" className={`${cls}${it.active ? " on" : ""}`} disabled={it.disabled} onClick={() => { it.onClick?.(); fechar(); }}>
        {cls === "tn99-mi" && <Icon name={it.ic} />}
        <span>{it.label}</span>
      </button>
    );

  return (
    <div className={`shell${topo ? " tn99" : ""}`}>
      {navOpen && <div className="nav-scrim" onClick={fechar} />}
      <aside className={`sidebar${navOpen ? " open" : ""}`}>
        <div className="sb-logo">
          <div className="mark">
            <Icon name="moto" />
          </div>
          <div>
            <div className="name">
              <b>APP</b>
              <span>DELYVERY</span>
            </div>
            <div className="sub">Palmas-TO</div>
          </div>
        </div>

        {nav.map((gr) => (
          <div className="sb-group" key={gr.group}>
            <div className="gh">{gr.group}</div>
            {gr.items.map((it) =>
              it.href ? (
                <Link key={it.label} href={it.href} className={`sb-item${it.active ? " active" : ""}`} onClick={fechar}>
                  <Icon name={it.ic} />
                  <span>{it.label}</span>
                  {it.badge && <span className="badge">{it.badge}</span>}
                </Link>
              ) : (
                <button
                  key={it.label}
                  className={`sb-item${it.active ? " active" : ""}`}
                  disabled={it.disabled}
                  onClick={() => {
                    it.onClick?.();
                    fechar();
                  }}
                >
                  <Icon name={it.ic} />
                  <span>{it.label}</span>
                  {it.badge && <span className="badge">{it.badge}</span>}
                </button>
              ),
            )}
          </div>
        ))}

      </aside>

      <main className="main">
        {topo && (
          <header className="tn99-bar">
            <div className="tn99-logo">
              <span className="mark"><Icon name="moto" /></span>
              <span className="name"><b>APP</b>DELYVERY</span>
            </div>
            <nav className="tn99-nav" ref={navRef} aria-label="Menu principal">
              {nav.map((gr) =>
                gr.items.length === 1 ? (
                  itemTopo(gr.items[0], "tn99-g")
                ) : (
                  <div className="tn99-dd" key={gr.group}>
                    <button
                      type="button"
                      className={`tn99-g${gr.items.some((i) => i.active) ? " on" : ""}`}
                      aria-expanded={grupoAberto === gr.group}
                      onClick={() => setGrupoAberto(grupoAberto === gr.group ? null : gr.group)}
                    >
                      <span>{gr.group}</span>
                      <Icon name="chev" />
                    </button>
                    {grupoAberto === gr.group && <div className="tn99-menu">{gr.items.map((it) => itemTopo(it, "tn99-mi"))}</div>}
                  </div>
                ),
              )}
            </nav>
            <div className="tn99-dir">
              <UserMenu />
              <button className="nav-toggle tn99-tg" onClick={() => setNavOpen(true)} aria-label="Abrir menu">
                <Icon name="menu" />
              </button>
            </div>
          </header>
        )}
        <div className="topbar">
          <div className="topbar-l">
            <button className="nav-toggle" onClick={() => setNavOpen(true)} aria-label="Abrir menu">
              <Icon name="menu" />
            </button>
            <div>
              <div className="tt">{title}</div>
              <div className="ts">APPDELYVERY · Logística sob demanda · Palmas-TO</div>
            </div>
          </div>
          <div className="right">
            <UserMenu />
          </div>
        </div>
        <div className={`content${noMap ? " no-map" : ""}`}>{children}</div>
      </main>
    </div>
  );
}
