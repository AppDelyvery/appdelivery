"use client";

import { useEffect, useState } from "react";
import AppShell, { type ShellNavGroup } from "../AppShell";
import AssinaturaCanvas from "../AssinaturaCanvas";
import BotaoSuporte from "../BotaoSuporte";
import SlideConfirm from "../SlideConfirm";
import AvisoForaDoLocal from "../AvisoForaDoLocal";
import CancelarCorrida from "../CancelarCorrida";
import NavExterna from "../NavExterna";
import AvaliarEntrega from "../AvaliarEntrega";
import { distanciaAte, estaLonge } from "@/lib/geofence";
import { Icon } from "../Icons";
import MapaAoVivo from "../MapaAoVivo";
import { useWakeLock } from "@/lib/useWakeLock";
import { hasSupabase } from "@/lib/integracoes";
import { usePedido, type PedidoAtivo } from "@/lib/pedido";
import { useTetoProtecao, cobertura } from "@/lib/protecao";
import EntregadorHome from "./EntregadorHome";
import { registrarColeta, registrarEntrega } from "@/lib/entrega";
import { abrirDisputa } from "@/actions/disputas";
import { useEnviarPosicao } from "@/lib/realtime";
import { useGeolocation } from "@/lib/useGeolocation";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { money, priceCalc } from "@/lib/precos";
import { DESTINO, ORIGEM, geoDist } from "@/lib/rota";
import { useEntregador, type EntregadorView } from "./EntregadorContext";
import { chegueiNaColeta, esperaExtra, useDesde, useRegraEspera } from "@/lib/espera";
import type { LngLat } from "@/lib/rota";

const km1 = (n: number) => n.toFixed(1).replace(".", ",");
const emCorridaGps = (v: EntregadorView) => v === "coleta" || v === "rota";

const TITLES: Record<EntregadorView, string> = {
  cadastro: "Cadastro e verificação",
  verificando: "Verificação",
  disponivel: "Corridas disponíveis",
  coleta: "Coleta",
  rota: "Minha corrida",
  finalizar: "Finalizar entrega",
  concluido: "Corrida concluída",
};

export default function EntregadorFlow() {
  const { view, setView, frac, running, done, eta, setRouteMeta, pedidoId, setPedidoId } = useEntregador();
  const pedidoCorrida = usePedido(pedidoId);
  const coletaPt = pedidoCorrida?.coleta_lat != null && pedidoCorrida?.coleta_lng != null ? { lat: pedidoCorrida.coleta_lat, lng: pedidoCorrida.coleta_lng } : null;
  const entregaPt = pedidoCorrida?.entrega_lat != null && pedidoCorrida?.entrega_lng != null ? { lat: pedidoCorrida.entrega_lat, lng: pedidoCorrida.entrega_lng } : null;

  // pedido CANCELADO (negócio/admin) durante a corrida → tira o entregador de campo
  const [cancelAviso, setCancelAviso] = useState(false);
  useEffect(() => {
    if (pedidoId && pedidoCorrida?.status === "cancelado") {
      setCancelAviso(true);
      setPedidoId(null);
      setView("disponivel");
    }
  }, [pedidoCorrida?.status, pedidoId, setPedidoId, setView]);
  useEffect(() => {
    if (!cancelAviso) return;
    const t = setTimeout(() => setCancelAviso(false), 6000);
    return () => clearTimeout(t);
  }, [cancelAviso]);

  // GPS real → Broadcast no canal do pedido (token), pra lojista e cliente verem ao vivo.
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      const sb = getBrowserSupabase();
      if (!sb || !pedidoId) {
        setToken(null);
        return;
      }
      const { data } = await sb.from("pedidos").select("tracking_token").eq("id", pedidoId).single();
      setToken((data as { tracking_token?: string } | null)?.tracking_token ?? null);
    })();
  }, [pedidoId]);
  const enviarPos = useEnviarPosicao(token);
  const { pos: gps } = useGeolocation(emCorridaGps(view));
  useEffect(() => {
    if (gps) enviarPos(gps);
  }, [gps, enviarPos]);
  const emCorrida = (["coleta", "rota", "finalizar", "concluido"] as EntregadorView[]).includes(view);
  const noMap = !(view === "coleta" || view === "rota");
  useWakeLock(!noMap); // tela do mapa (coleta/rota): mantém a tela acesa

  const nav: ShellNavGroup[] = [
    {
      group: "Corridas",
      items: [
        { ic: "bolt", label: "Disponíveis", active: view === "disponivel", onClick: () => setView("disponivel") },
        { ic: "moto", label: "Minha corrida", active: emCorrida, onClick: () => setView("rota"), disabled: !emCorrida },
      ],
    },
    {
      group: "Financeiro",
      items: [
        { ic: "money", label: "Ganhos", href: "/entregador/ganhos" },
        { ic: "card", label: "Carteira", href: "/entregador/carteira" },
      ],
    },
    {
      group: "Conta",
      items: [
        { ic: "user", label: "Meu perfil", href: "/entregador/perfil" },
        { ic: "star", label: "Avaliações", href: "/entregador/avaliacoes" },
        { ic: "send", label: "Comunicados", href: "/entregador/comunicados" },
        { ic: "help", label: "Central de ajuda", href: "/entregador/ajuda" },
        { ic: "settings", label: "Configurações", href: "/entregador/configuracoes" },
      ],
    },
    {
      group: "Sobre",
      items: [
        { ic: "report", label: "Termos de uso", href: "/termos" },
        { ic: "shield", label: "Privacidade", href: "/privacidade" },
      ],
    },
  ];

  const cancelToast = cancelAviso ? (
    <div style={{ position: "fixed", top: "calc(env(safe-area-inset-top, 0px) + 14px)", left: "50%", transform: "translateX(-50%)", zIndex: 600, background: "#dc2626", color: "#fff", fontWeight: 800, fontSize: 13.5, padding: "11px 18px", borderRadius: 999, boxShadow: "0 8px 24px rgba(220,38,38,.35)", display: "flex", alignItems: "center", gap: 8 }}>
      <Icon name="stop" /> Corrida cancelada pelo estabelecimento
    </div>
  ) : null;

  // Home imersiva (padrão 99): a tela principal é o MAPA. Resto no menu.
  if (view === "disponivel" && hasSupabase()) return (<>{cancelToast}<EntregadorHome /></>);

  // Corrida no padrão B: mapa cheio + cartão do endereço no topo + gaveta embaixo.
  if (emCorrida && hasSupabase()) {
    const p = pedidoCorrida;
    const kmColeta = gps && coletaPt ? km1(geoDist(gps, [coletaPt.lng, coletaPt.lat]) / 1000) : null;
    const chegada = new Date(Date.now() + eta.min * 60000).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    const topo =
      view === "coleta"
        ? { ic: "nav" as const, cab: "A caminho da coleta", t: p?.coleta_endereco ?? "Carregando endereço", s: kmColeta ? `${kmColeta} km de você` : "ponto de coleta", go: false }
        : view === "rota"
          ? { ic: "nav" as const, cab: done ? "Você chegou ao destino" : "A caminho da entrega", t: p?.entrega_endereco ?? "Carregando endereço", s: done ? (p?.cliente_final_nome ?? "ponto de entrega") : `${eta.min} min · ${eta.km.replace(".", ",")} km · chegada prevista ${chegada}`, go: false }
          : view === "finalizar"
            ? { ic: "pen" as const, cab: "Finalizar entrega", t: p?.entrega_endereco ?? "", s: `${p?.cliente_final_nome ? `${p.cliente_final_nome} · ` : ""}confira o código`, go: false }
            : { ic: "check" as const, cab: "Entrega concluída", t: p?.entrega_endereco ?? "", s: "comprovante enviado ao cliente", go: true };
    return (
      <>
        {cancelToast}
        <div className="c99">
          <MapaAoVivo frac={frac} running={running} done={done} eta={eta} onRouteMeta={setRouteMeta} idleLabel="Sua localização" posicaoReal={gps} origem={coletaPt} destino={entregaPt} fase={view === "coleta" ? "busca" : "entrega"} />
          <div className="c99-end">
            <span className={`i${topo.go ? " go" : ""}`}><Icon name={topo.ic} /></span>
            <div style={{ minWidth: 0 }}>
              <div className="cab">{topo.cab}</div>
              <div className="t">{topo.t}</div>
              <div className="s">{topo.s}</div>
            </div>
          </div>
          <div className={`c99-sheet${view === "finalizar" || view === "concluido" ? " alto" : ""}`}>
            <div className="emap-grab" />
            {view === "coleta" && <Coleta pedido={p} />}
            {view === "rota" && <Rota pedido={p} />}
            {view === "finalizar" && <Finalizar pedido={p} />}
            {view === "concluido" && <Concluido pedido={p} />}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {cancelToast}
      <AppShell title={TITLES[view]} nav={nav} demo="entregador" noMap={noMap}>
      <div className="panel">
        {view === "cadastro" && <Cadastro />}
        {view === "verificando" && <Verificando />}
        {view === "disponivel" && <Oferta />}
        {view === "coleta" && <Coleta pedido={pedidoCorrida} />}
        {view === "rota" && <Rota pedido={pedidoCorrida} />}
        {view === "finalizar" && <Finalizar pedido={pedidoCorrida} />}
        {view === "concluido" && <Concluido pedido={pedidoCorrida} />}
      </div>
      {!noMap && (
        <MapaAoVivo frac={frac} running={running} done={done} eta={eta} onRouteMeta={setRouteMeta} idleLabel="Sua localização · Palmas-TO" posicaoReal={gps} origem={coletaPt} destino={entregaPt} fase={view === "coleta" ? "busca" : "entrega"} />
      )}
      </AppShell>
    </>
  );
}

function Cadastro() {
  const { cnhUp, crlvUp, selfieUp, setCnhUp, setCrlvUp, setSelfieUp, setView } = useEntregador();
  const ok = cnhUp && crlvUp && selfieUp;
  return (
    <>
      <div className="card">
        <div className="card-h">
          <Icon name="user" />
          <h3>Cadastro de entregador</h3>
        </div>
        <div className="field">
          <label>Nome completo</label>
          <input className="input" placeholder="Seu nome completo" />
        </div>
        <div className="field">
          <label>CPF</label>
          <input className="input" inputMode="numeric" placeholder="000.000.000-00" />
        </div>
        <div className="field">
          <label>Veículo</label>
          <div className="veh-toggle">
            <div className="veh-opt sel">
              <Icon name="moto" />
              <span className="vl">Moto</span>
            </div>
            <div className="veh-opt">
              <Icon name="car" />
              <span className="vl">Carro</span>
            </div>
            <div className="veh-opt">
              <Icon name="van" />
              <span className="vl">Van</span>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-h">
          <Icon name="card" />
          <h3>Documentos</h3>
          <span className="right">obrigatório</span>
        </div>
        <div className={`upload${cnhUp ? " done" : ""}`} onClick={() => setCnhUp(true)} style={{ marginBottom: 10 }}>
          <div className="ic">
            <Icon name={cnhUp ? "checkThin" : "upload"} />
          </div>
          <div>
            <div className="ut">CNH (categoria A)</div>
            <div className="us">{cnhUp ? "cnh-frente.jpg · enviado" : "toque para enviar a foto"}</div>
          </div>
        </div>
        <div className={`upload${crlvUp ? " done" : ""}`} onClick={() => setCrlvUp(true)} style={{ marginBottom: 10 }}>
          <div className="ic">
            <Icon name={crlvUp ? "checkThin" : "upload"} />
          </div>
          <div>
            <div className="ut">CRLV do veículo</div>
            <div className="us">{crlvUp ? "crlv-2026.pdf · enviado" : "toque para enviar"}</div>
          </div>
        </div>
        <div className={`upload${selfieUp ? " done" : ""}`} onClick={() => setSelfieUp(true)}>
          <div className="ic">
            <Icon name={selfieUp ? "checkThin" : "camera"} />
          </div>
          <div>
            <div className="ut">Selfie com documento</div>
            <div className="us">{selfieUp ? "selfie.jpg · enviado" : "prova de vida"}</div>
          </div>
        </div>
      </div>

      <button className="btn btn-primary" disabled={!ok} onClick={() => setView("verificando")}>
        <Icon name="shield" /> Enviar para verificação
      </button>
      <p className="hint">
        {ok ? "Tudo pronto. Vamos checar antecedentes e habilitação." : "Envie os 3 documentos para continuar."}
      </p>
    </>
  );
}

const CHECKS = [
  { ic: "card" as const, t: "Validando CNH no Senatran", s: "categoria, validade e situação" },
  { ic: "shield" as const, t: "Consultando antecedentes", s: "processos e restrições por CPF" },
  { ic: "user" as const, t: "Conferindo identidade", s: "prova de vida x documento" },
];

function Verificando() {
  const { setView } = useEntregador();
  const [status, setStatus] = useState<("idle" | "run" | "ok")[]>(["idle", "idle", "idle"]);
  const [aprovado, setAprovado] = useState(false);

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    CHECKS.forEach((_, i) => {
      timers.push(setTimeout(() => setStatus((s) => s.map((v, j) => (j === i ? "run" : v))), i * 1100 + 200));
      timers.push(setTimeout(() => setStatus((s) => s.map((v, j) => (j === i ? "ok" : v))), i * 1100 + 1100));
    });
    timers.push(setTimeout(() => setAprovado(true), 3700));
    return () => timers.forEach(clearTimeout);
  }, []);

  return (
    <>
      <div className="card">
        <div className="card-h">
          <Icon name="shield" />
          <h3>Verificação de segurança</h3>
        </div>
        {CHECKS.map((c, i) => (
          <div className={`vcheck${status[i] === "run" ? " run" : status[i] === "ok" ? " ok" : ""}`} key={c.t}>
            <div className="vc-ic">
              <Icon name={status[i] === "run" ? "spinner" : status[i] === "ok" ? "checkThin" : c.ic} />
            </div>
            <div>
              <div className="vc-t">{c.t}</div>
              <div className="vc-s">{c.s}</div>
            </div>
          </div>
        ))}
      </div>
      {aprovado && (
        <>
          <div className="card">
            <div className="done-hero">
              <div className="circle" style={{ background: "var(--brand-light)" }}>
                <Icon name="shield" style={{ color: "var(--brand)" }} />
              </div>
              <div className="t">Cadastro aprovado</div>
              <div className="s">Você é um entregador verificado APPDELYVERY</div>
            </div>
          </div>
          <button className="btn btn-go" onClick={() => setView("disponivel")}>
            <Icon name="moto" /> Começar a rodar
          </button>
        </>
      )}
    </>
  );
}

function Oferta() {
  const { distKm, durMin, setView } = useEntregador();
  const pc = priceCalc("moto", distKm);
  return (
    <>
      <div className="card">
        <div className="card-h">
          <Icon name="bolt" />
          <h3>Nova corrida</h3>
          <span className="right">você verificado</span>
        </div>
        <div className="offer-amount">+ {money(pc.driver)}</div>
        <div className="offer-sub">
          você recebe 80% · entrega de {km1(distKm)} km · ~{durMin} min
        </div>
        <div className="route-pts">
          <div className="rpt">
            <div className="pin o" />
            <div className="txt">
              <div className="a">{ORIGEM.nome}</div>
              <div className="b">{ORIGEM.end} · coleta</div>
            </div>
          </div>
          <div className="rpt">
            <div className="pin d" />
            <div className="txt">
              <div className="a">{DESTINO.nome}</div>
              <div className="b">{DESTINO.end} · entrega</div>
            </div>
          </div>
        </div>
      </div>
      <button className="btn btn-go" onClick={() => setView("coleta")}>
        <Icon name="checkThin" /> Aceitar corrida
      </button>
      <button className="btn btn-ghost" style={{ marginTop: 10 }} onClick={() => setView("disponivel")}>
        Recusar
      </button>
      <p className="countdown">
        Oferta passa para o próximo em <b>28s</b>
      </p>
      <p className="hint">
        No app real chega por push com som. O entregador
        <br />
        tem segundos para aceitar (matching por proximidade).
      </p>
    </>
  );
}

// Cancelar a corrida pelo entregador ANTES da coleta (padrão 99 Entrega / Uber Flash / Bee Delivery):
// a RPC 0043 devolve a corrida pra fila e conta contra a confiabilidade. Devolve o erro (ou null) pra
// tela não sair da corrida achando que cancelou quando o banco recusou.
function useCancelarCorrida() {
  const { setView, pedidoId, setPedidoId, setColetaFoto } = useEntregador();
  return async (motivo: string): Promise<string | null> => {
    const sb = getBrowserSupabase();
    if (sb && pedidoId) {
      const { error } = await sb.rpc("cancelar_corrida_entregador", { p_pedido_id: pedidoId, p_motivo: motivo });
      if (error)
        return error.message.includes("encomenda coletada")
          ? "A encomenda já foi coletada e a corrida não pode ser cancelada pelo app. Use \"Problema com a entrega\" no menu Mais para acionar o suporte."
          : "Não foi possível cancelar a corrida. Tente de novo ou fale com o suporte.";
    }
    setColetaFoto(false);
    setPedidoId(null);
    setView("disponivel");
    return null;
  };
}

// Única porta pro suporte com a encomenda na mão: cobre também o que o botão genérico tinha (atraso,
// extravio, cobrança), no ponto de vista do entregador.
const TIPOS_PROBLEMA_ENTREGA = [
  "Quem recebe não atende / não foi localizado",
  "Endereço de entrega errado",
  "Atraso na entrega",
  "Encomenda avariada",
  "Roubo ou extravio da encomenda",
  "Área de risco",
  "Problema no veículo",
  "Cobrança ou pagamento da corrida",
  "Outro",
];

// Menu "Mais" da corrida (padrão B): endereços e ajuda. Antes da coleta: "Cancelar corrida".
// Com a encomenda na mão: "Problema com a entrega", que abre chamado pro suporte (a encomenda volta
// ao remetente pela operação; o entregador não cancela sozinho). O telefone de quem recebe não aparece.
function MaisCorrida({ pedido, onFechar, onCancelar, problema }: { pedido: PedidoAtivo | null; onFechar: () => void; onCancelar?: () => void; problema?: boolean }) {
  const { pedidoId } = useEntregador();
  return (
    <div className="c99-veu" onClick={onFechar}>
      <div className="c99-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Mais opções da corrida">
        <div className="c99-modal-h">
          <h3>Mais opções</h3>
          <button className="c99-cir" onClick={onFechar} aria-label="Fechar"><Icon name="x" /></button>
        </div>
        <div className="gh">Trajeto</div>
        <div className="e99-rpts">
          <div className="p"><span className="m" /><div><div className="a">{pedido?.coleta_endereco ?? "—"}</div><div className="s">coleta</div></div></div>
          <div className="p"><span className="m d" /><div><div className="a">{pedido?.entrega_endereco ?? "—"}</div><div className="s">{pedido?.cliente_final_nome ? `entrega · ${pedido.cliente_final_nome}` : "entrega"}</div></div></div>
        </div>
        <div className="gh">Contato e ajuda</div>
        <a className="c99-op" href="/entregador/ajuda"><Icon name="help" /> Central de ajuda <Icon name="chev" className="chev" /></a>
        {!problema && pedidoId && <BotaoSuporte onEnviar={(t, d) => abrirDisputa(pedidoId, "entregador", t, d).then((r) => (r.ok ? "ok" : r.motivo))} />}
        {onCancelar && (
          <>
            <div className="gh">Corrida</div>
            <button className="c99-op dg" onClick={onCancelar}><Icon name="stop" /> Cancelar corrida <Icon name="chev" className="chev" /></button>
          </>
        )}
        {problema && pedidoId && (
          <>
            <div className="gh">Corrida</div>
            <BotaoSuporte
              rotulo="Problema com a entrega"
              titulo="Problema com a entrega"
              tipos={TIPOS_PROBLEMA_ENTREGA}
              menu
              aviso="Com a encomenda na mão, a corrida não é cancelada pelo app. O suporte fala com você e combina a devolução ao remetente."
              onEnviar={(t, d) => abrirDisputa(pedidoId, "entregador", t, d).then((r) => (r.ok ? "ok" : r.motivo))}
            />
          </>
        )}
      </div>
    </div>
  );
}

// Relógio de espera na coleta (0083, padrão 99 Entrega / Lalamove): "Cheguei" liga o relógio (o banco
// confere 300 m do ponto); tolerância grátis e depois por minuto. A prévia aqui usa a mesma conta do
// banco; o valor que vale é o que o banco grava na coleta.
function EsperaColeta({ pedido, gps }: { pedido: PedidoAtivo | null; gps: LngLat | null }) {
  const regra = useRegraEspera();
  const [chegouLocal, setChegouLocal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const inicio = pedido?.chegou_coleta_at ?? chegouLocal;
  const seg = useDesde(inicio);
  // sem pedido real ou banco sem a 0083 (coluna não veio): sem relógio
  if (!pedido || pedido.chegou_coleta_at === undefined) return null;
  const declarado = Number(pedido.minutos_espera ?? 0);

  const marcar = async () => {
    setErro(null);
    if (!gps) { setErro("Ative o GPS para marcar a chegada."); return; }
    setBusy(true);
    const r = await chegueiNaColeta(pedido.id, gps[0], gps[1]);
    setBusy(false);
    if (r.ok) { setChegouLocal(new Date().toISOString()); return; }
    const longe = r.motivo.match(/longe-da-coleta (\d+)/);
    setErro(longe ? `Você está a ${longe[1]} m da coleta. O relógio liga a até 300 m do ponto.`
      : r.motivo.includes("status-invalido") ? "Essa corrida não está na etapa de coleta."
      : r.motivo.includes("sem-coordenada-coleta") ? "Essa coleta está sem localização no mapa, então o relógio de espera não liga. Fale com o suporte se a espera passar de 10 min."
      : "Não deu para marcar a chegada. Tente de novo.");
  };

  if (!inicio) {
    return (
      <>
        <button className="btn btn-go" style={{ width: "100%", marginBottom: 10 }} disabled={busy} onClick={() => void marcar()}>
          <Icon name="clock" /> {busy ? "Marcando..." : "Cheguei na coleta"}
        </button>
        <div className="c99-dica" style={{ marginTop: -4, marginBottom: 10 }}>
          Marque ao chegar: depois de {regra.tolerancia + declarado} min de espera, cada minuto vira ganho extra.
        </div>
        {erro && <div className="c99-dica" style={{ color: "var(--warn)", marginBottom: 10 }}>{erro}</div>}
      </>
    );
  }
  const min = Math.floor(seg / 60);
  const mmss = `${String(min).padStart(2, "0")}:${String(Math.floor(seg % 60)).padStart(2, "0")}`;
  const gratis = regra.tolerancia + declarado;
  const x = esperaExtra(min, declarado, regra);
  return (
    <div className="c99-ganho" style={{ marginTop: 0, marginBottom: 10 }} role="timer" aria-live="off">
      <span className="i"><Icon name="clock" /></span>
      <div>
        <div className="l">Esperando há {mmss}</div>
        <div style={{ fontSize: 13, color: "var(--go-dark)" }}>
          {x.valor > 0
            ? `+${money(x.entregador)} pra você pela espera (${x.min} min além de ${gratis})`
            : `Grátis para a loja até ${gratis} min · depois ${money(regra.porMin * (1 - regra.takeRate))}/min pra você`}
        </div>
      </div>
    </div>
  );
}

function Coleta({ pedido }: { pedido: PedidoAtivo | null }) {
  const { coletaFoto, setColetaFoto, setView, start, pedidoId } = useEntregador();
  const [foto, setFoto] = useState<File | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const { pos: gps } = useGeolocation(true);
  const teto = useTetoProtecao();
  const [aviso, setAviso] = useState<number | null>(null); // distância em metros se longe
  const [mais, setMais] = useState(false);
  const [cancelar, setCancelar] = useState(false);
  const cancelarCorrida = useCancelarCorrida();
  // cancelar x "Problema com a entrega" pelo status do BANCO (encomenda na mão = coletado/a_caminho_entrega);
  // sem pedido real (demo, sem Supabase) cai no estado local da coleta.
  const comEncomenda = pedido ? pedido.status === "coletado" || pedido.status === "a_caminho_entrega" : coletaFoto;

  const colLat = pedido?.coleta_lat ?? null;
  const colLng = pedido?.coleta_lng ?? null;
  const colEnd = pedido?.coleta_endereco ?? ORIGEM.end;

  // gate de geofence: se o GPS diz que está longe, pede confirmação consciente
  const registrar = async () => {
    if (estaLonge(gps, colLat, colLng)) {
      setAviso(distanciaAte(gps, colLat, colLng));
      return;
    }
    await executar();
  };

  const executar = async () => {
    setAviso(null);
    setErro(null);
    if (!hasSupabase() || !pedidoId) {
      setColetaFoto(true);
      return;
    }
    setEnviando(true);
    const r = await registrarColeta(pedidoId, foto);
    setEnviando(false);
    if (r === "ok") setColetaFoto(true);
    else
      setErro(
        r === "status-invalido"
          ? "Essa corrida não está na etapa de coleta."
          : r === "nao-e-sua-corrida"
            ? "Essa corrida não é sua."
            : "Falha ao registrar a coleta.",
      );
  };

  return (
    <>
      <div className="c99-quem">
        <span className="c99-av"><Icon name="pkg" /></span>
        <div className="who">
          <div className="n">{pedido?.descricao || "Encomenda"}</div>
          <div className="r">
            {pedido?.valor_declarado ? `valor declarado ${money(pedido.valor_declarado)}` : "retire no ponto de coleta"}
          </div>
        </div>
        <button className="c99-cir" onClick={() => setMais(true)} aria-label="Mais opções"><Icon name="more" /></button>
      </div>
      <div className="e99-chips" style={{ marginTop: 10 }}>
        <span className="e99-chip go"><Icon name="shield" /> Carga protegida até {money(cobertura(pedido?.valor_declarado, teto))}</span>
        {pedido?.retornar ? <span className="e99-chip"><Icon name="refresh" /> Retorna à loja</span> : null}
        {pedido?.cliente_final_nome ? <span className="e99-chip"><Icon name="user" /> {pedido.cliente_final_nome}</span> : null}
      </div>
      <NavExterna lat={colLat} lng={colLng} label="Ir até a coleta" />

      <div className="c99-pe">
        {coletaFoto ? (
          <>
            <div className="c99-ganho" style={{ marginTop: 0, marginBottom: 10 }}>
              <span className="i"><Icon name="check" /></span>
              <div><div className="l">Coleta registrada</div><div style={{ fontSize: 13, color: "var(--go-dark)" }}>{colEnd}</div></div>
            </div>
            <SlideConfirm
              label="Iniciar entrega"
              icon="arrow"
              color="brand"
              onConfirm={() => {
                setView("rota");
                start();
              }}
            />
          </>
        ) : (
          <>
            <EsperaColeta pedido={pedido} gps={gps} />
            <label className="upload" style={{ marginBottom: 10 }}>
              <div className="ic">
                <Icon name={foto ? "checkThin" : "camera"} />
              </div>
              <div>
                <div className="ut">{foto ? foto.name : "Foto da encomenda na coleta"}</div>
                <div className="us">{foto ? "pronta pra enviar" : "toque para tirar ou escolher a foto"}</div>
              </div>
              <input type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={(e) => setFoto(e.target.files?.[0] ?? null)} />
            </label>
            {erro && (
              <div className="trust-banner" style={{ background: "var(--warn-bg)", borderColor: "#f3d6a8", color: "var(--warn)", marginBottom: 10 }}>
                <Icon name="shield" />
                <div>{erro}</div>
              </div>
            )}
            <SlideConfirm label="Cheguei, registrar coleta" icon="camera" busy={enviando} onConfirm={registrar} />
          </>
        )}
        <div className="c99-dica">A foto na coleta entra na trilha de auditoria da encomenda.</div>
      </div>
      {aviso != null && <AvisoForaDoLocal distancia={aviso} acao="registrar a coleta" onConfirmar={() => void executar()} onCancelar={() => setAviso(null)} />}
      {mais && (comEncomenda
        ? <MaisCorrida pedido={pedido} onFechar={() => setMais(false)} problema />
        : <MaisCorrida pedido={pedido} onFechar={() => setMais(false)} onCancelar={() => { setMais(false); setCancelar(true); }} />)}
      {cancelar && (
        <CancelarCorrida
          titulo="Cancelar corrida"
          aviso="Cancelar depois de aceitar conta na sua confiabilidade. A corrida volta para outros entregadores."
          onConfirmar={async (m) => {
            const e = await cancelarCorrida(m);
            if (e) return e; // fica no modal, com o erro à vista
            setCancelar(false);
          }}
          onFechar={() => setCancelar(false)}
        />
      )}
    </>
  );
}

function Rota({ pedido }: { pedido: PedidoAtivo | null }) {
  const { done, eta, distKm, setView } = useEntregador();
  const pcSim = priceCalc("moto", distKm);
  const ganho = pedido?.preco_entregador ?? pcSim.driver;
  const [mais, setMais] = useState(false);

  return (
    <>
      <div className="c99-quem">
        <span className="c99-av"><Icon name="user" /></span>
        <div className="who">
          <div className="n">{pedido?.cliente_final_nome || "Quem recebe"}</div>
          <div className="r">{pedido?.descricao || "Encomenda"}</div>
        </div>
        <button className="c99-cir" onClick={() => setMais(true)} aria-label="Mais opções"><Icon name="more" /></button>
      </div>
      <div className="c99-etas">
        <div><b>{done ? 0 : eta.min}</b><span>minutos</span></div>
        <div><b>{done ? "0,0" : eta.km.replace(".", ",")}</b><span>km restantes</span></div>
      </div>
      <NavExterna lat={pedido?.entrega_lat ?? null} lng={pedido?.entrega_lng ?? null} label="Ir até a entrega" />
      <div className="c99-ganho">
        <span className="i"><Icon name="money" /></span>
        <div><div className="l">Seu ganho</div><b>{money(ganho)}</b></div>
      </div>
      <div className="c99-pe">
        {done ? (
          <SlideConfirm label="Cheguei, finalizar entrega" icon="pen" onConfirm={() => setView("finalizar")} />
        ) : (
          <button className="btn btn-primary" disabled>
            <Icon name="moto" /> Em rota, GPS ativo
          </button>
        )}
        <div className="c99-dica">O GPS do seu celular alimenta o mapa do cliente em tempo real.</div>
      </div>
      {mais && <MaisCorrida pedido={pedido} onFechar={() => setMais(false)} problema />}
    </>
  );
}

function Finalizar({ pedido }: { pedido: PedidoAtivo | null }) {
  const { setSigData, sigData, setView, pedidoId } = useEntregador();
  const [foto, setFoto] = useState<File | null>(null);
  const [codigo, setCodigo] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const { pos: gps } = useGeolocation(true);
  const [aviso, setAviso] = useState<number | null>(null);

  const confirmar = async () => {
    if (estaLonge(gps, pedido?.entrega_lat ?? null, pedido?.entrega_lng ?? null)) {
      setAviso(distanciaAte(gps, pedido?.entrega_lat ?? null, pedido?.entrega_lng ?? null));
      return;
    }
    await executar();
  };

  const executar = async () => {
    setAviso(null);
    setErro(null);
    if (!hasSupabase() || !pedidoId) {
      setView("concluido");
      return;
    }
    setEnviando(true);
    const r = await registrarEntrega(pedidoId, foto, sigData, codigo);
    setEnviando(false);
    if (r === "ok") setView("concluido");
    else
      setErro(
        r === "codigo-invalido"
          ? "Código do cliente incorreto — confira com quem recebeu."
          : r === "bloqueado-tentativas"
            ? "Muitas tentativas de código. Peça o código certo a quem recebeu ou acione o suporte."
            : r === "status-invalido"
              ? "Essa corrida não está na etapa de entrega."
              : "Falha ao registrar a entrega.",
      );
  };

  return (
    <>
      <div className="card">
        <div className="card-h">
          <Icon name="pen" />
          <h3>Assinatura do destinatário</h3>
        </div>
        <p style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 10 }}>
          Peça para quem recebeu assinar abaixo confirmando a entrega.
        </p>
        <AssinaturaCanvas onChange={setSigData} />
      </div>
      <div className="card">
        <div className="card-h">
          <Icon name="shield" />
          <h3>Código do cliente</h3>
        </div>
        <p style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 8 }}>
          Peça o código de 4 dígitos que aparece no rastreio do cliente.
        </p>
        <input
          className="input"
          inputMode="numeric"
          maxLength={4}
          placeholder="0000"
          value={codigo}
          onChange={(e) => setCodigo(e.target.value.replace(/\D/g, "").slice(0, 4))}
          style={{ fontSize: 22, textAlign: "center", letterSpacing: 8, fontWeight: 800 }}
        />
      </div>
      <label className="upload" style={{ marginBottom: 10 }}>
        <div className="ic">
          <Icon name={foto ? "checkThin" : "camera"} />
        </div>
        <div>
          <div className="ut">{foto ? foto.name : "Foto da entrega"}</div>
          <div className="us">{foto ? "pronta pra enviar" : "toque para tirar/escolher a foto"}</div>
        </div>
        <input type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={(e) => setFoto(e.target.files?.[0] ?? null)} />
      </label>
      {erro && (
        <div className="trust-banner" style={{ background: "var(--warn-bg)", borderColor: "#f3d6a8", color: "var(--warn)", marginBottom: 10 }}>
          <Icon name="shield" />
          <div>{erro}</div>
        </div>
      )}
      <SlideConfirm label="Confirmar entrega" icon="check" busy={enviando} onConfirm={confirmar} />
      <p className="hint">Foto + assinatura fecham o ciclo e geram o comprovante do cliente.</p>
      {aviso != null && <AvisoForaDoLocal distancia={aviso} acao="registrar a entrega" onConfirmar={executar} onCancelar={() => setAviso(null)} />}
    </>
  );
}

function Concluido({ pedido }: { pedido: PedidoAtivo | null }) {
  const { distKm, setView, setColetaFoto, setSigData, reset, pedidoId } = useEntregador();
  const ganho = pedido?.preco_entregador ?? (hasSupabase() ? null : priceCalc("moto", distKm).driver);
  return (
    <>
      <div className="card">
        <div className="done-hero">
          <div className="circle">
            <Icon name="check" />
          </div>
          <div className="t">Entrega concluída</div>
          <div className="s">Comprovante enviado ao cliente</div>
        </div>
      </div>
      <div className="card">
        <div className="card-h">
          <Icon name="money" />
          <h3>Você ganhou</h3>
        </div>
        <div className="earn-big" style={{ whiteSpace: "nowrap" }}>{ganho == null ? "—" : `+ ${money(ganho)}`}</div>
        <div style={{ textAlign: "center", fontSize: 12, color: "var(--muted)" }}>
          creditado na sua conta · repasse automático
        </div>
      </div>
      {pedidoId && <AvaliarEntrega pedidoId={pedidoId} dePapel="entregador" alvo="o cliente" />}
      <button
        className="btn btn-go"
        onClick={() => {
          setColetaFoto(false);
          setSigData(null);
          reset();
          setView("disponivel");
        }}
      >
        <Icon name="bolt" /> Buscar nova corrida
      </button>
    </>
  );
}
