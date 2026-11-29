"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon, type IconName } from "../Icons";
import MapaBase, { type TemaMapa } from "./MapaBase";
import SlideConfirm from "../SlideConfirm";
import { money } from "@/lib/precos";
import { registerPush } from "@/lib/push";
import { liberarAudio, tocarAlerta, pararAlerta, prepararAudio } from "@/lib/alertaSom";
import { geoDist } from "@/lib/rota";
import { useStatusSistema } from "@/lib/statusSistema";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { useGeolocation } from "@/lib/useGeolocation";
import { useMinhaOferta } from "@/lib/oferta";
import { useCorridasDisponiveis } from "@/lib/corridas";
import { useDisponibilidade, useAtualizarPosicao } from "@/lib/disponibilidade";
import { useWakeLock } from "@/lib/useWakeLock";
import { useEntregador } from "./EntregadorContext";
import { useOcultarValores } from "./ocultarValores";

type PerfilMenu = { nome: string; rating: number | null; total_entregas: number; taxa_aceitacao: number | null; taxa_finalizacao: number | null };
type Resumo = { hoje: number; semana: number; entregasSemana: number; ultima: number | null };
type Pendencia = { id: string; ic: IconName; t: string; s: string; href?: string; acao?: () => void };

const iniciais = (nome: string) => nome.trim().split(/\s+/).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? "").join("");
const km1 = (n: number) => n.toFixed(1).replace(".", ",");
const inicioDoDia = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const VEIC: Record<string, string> = { moto: "Moto", carro: "Carro", van: "Van", bike: "Bike" };
const VEIC_IC: Record<string, IconName> = { moto: "moto", carro: "car", van: "van", bike: "moto" };

// Home do entregador no padrão de mercado (redesign B): mapa tela cheia, ganhos
// numa pílula que abre o painel, Conectar grande no polegar e pendências reais
// quando offline. A oferta vira um cartão com o valor como destaque.
export default function EntregadorHome() {
  const router = useRouter();
  const { setView, setPedidoId } = useEntregador();
  const { pos: gps, erro: gpsErro } = useGeolocation(true);
  const { online, pausado, busy, erro, alternar, pausar } = useDisponibilidade();
  useAtualizarPosicao(online, gps);
  useWakeLock(true);
  const { oferta, perdida, aceitar, recusar } = useMinhaOferta(online);
  // lista aberta (estágio 3 da cascata): só busca quando está online e sem oferta na tela
  const { corridas, aceitar: pegarCorrida } = useCorridasDisponiveis(online && !oferta);
  const [pegando, setPegando] = useState<string | null>(null);
  const status = useStatusSistema(online, gps);
  const { oculto, alternar: alternarOculto } = useOcultarValores();
  const fmt = (v: number) => (oculto ? "R$ ••••" : money(v));

  const [tema, setTema] = useState<TemaMapa>("auto");
  const [menu, setMenu] = useState(false);
  const [painel, setPainel] = useState(false);
  const [seletorTema, setSeletorTema] = useState(false);
  const [pendAberta, setPendAberta] = useState(true);
  const [perfil, setPerfil] = useState<PerfilMenu | null>(null);
  const [resumo, setResumo] = useState<Resumo>({ hoje: 0, semana: 0, entregasSemana: 0, ultima: null });
  const [cadastro, setCadastro] = useState<{ status: string | null; pix: boolean } | null>(null);
  const [permGps, setPermGps] = useState<string | null>(null);
  const [permNotif, setPermNotif] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const recenterRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    (async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data: e } = await sb.from("entregadores").select("nome,status,chave_pix").limit(1).maybeSingle();
      const ent = e as { nome?: string; status?: string | null; chave_pix?: string | null } | null;
      setCadastro({ status: ent?.status ?? null, pix: !!ent?.chave_pix });
      const { data: m } = await sb.rpc("metricas_entregador");
      const met = (m ?? {}) as { rating?: number | null; total_entregas?: number; taxa_aceitacao?: number | null; taxa_finalizacao?: number | null };
      setPerfil({
        nome: ent?.nome ?? "Entregador",
        rating: met.rating ?? null,
        total_entregas: met.total_entregas ?? 0,
        taxa_aceitacao: met.taxa_aceitacao ?? null,
        taxa_finalizacao: met.taxa_finalizacao ?? null,
      });
      // só os últimos 7 dias (não depende do corte de 1000 linhas do PostgREST)
      const desde = new Date(Date.now() - 7 * 86400000).toISOString();
      const { data: p } = await sb
        .from("pedidos")
        .select("preco_entregador,status,entregue_at")
        .eq("status", "entregue")
        .gte("entregue_at", desde)
        .order("entregue_at", { ascending: false });
      if (p) {
        const lista = (p as { preco_entregador: number | null; entregue_at: string | null }[]).filter((x) => x.entregue_at);
        const t = (x: { entregue_at: string | null }) => new Date(x.entregue_at as string).getTime();
        const soma = (l: typeof lista) => l.reduce((s, x) => s + (x.preco_entregador ?? 0), 0);
        const hoje = lista.filter((x) => t(x) >= inicioDoDia());
        const semana = lista.filter((x) => t(x) >= Date.now() - 7 * 86400000);
        // última corrida: a última de sempre (query própria), não só a dos últimos 7 dias
        const { data: u } = await sb
          .from("pedidos")
          .select("preco_entregador,entregue_at")
          .eq("status", "entregue")
          .not("entregue_at", "is", null)
          .order("entregue_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const ult = u as { preco_entregador: number | null } | null;
        setResumo({ hoje: soma(hoje), semana: soma(semana), entregasSemana: semana.length, ultima: ult ? ult.preco_entregador ?? 0 : null });
      }
    })();
  }, []);

  // permissões reais do aparelho (viram pendências quando faltam)
  useEffect(() => {
    if (typeof navigator !== "undefined" && navigator.permissions?.query) {
      navigator.permissions.query({ name: "geolocation" as PermissionName }).then((r) => {
        setPermGps(r.state);
        r.onchange = () => setPermGps(r.state);
      }).catch(() => {});
    }
    if (typeof Notification !== "undefined") setPermNotif(Notification.permission);
  }, []);

  const ateColeta = (lat: number | null, lng: number | null) => {
    if (!gps || lat == null || lng == null) return null;
    return geoDist(gps, [lng, lat]) / 1000;
  };

  // contador regressivo (o servidor é a fonte da verdade via expira_at)
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!oferta) return;
    const t = setInterval(() => setTick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, [oferta]);
  const segRestantes = oferta ? Math.max(0, Math.round((new Date(oferta.expira_at).getTime() - Date.now()) / 1000)) : 0;
  void tick;

  useEffect(() => { void prepararAudio(); }, []);
  useEffect(() => {
    if (oferta) tocarAlerta();
    else pararAlerta();
    return () => pararAlerta();
  }, [oferta?.oferta_id]);

  const onAceitar = async (): Promise<boolean> => {
    if (!oferta) return false;
    setMsg(null);
    const r = await aceitar(oferta.oferta_id);
    if (r === "ok") {
      setPedidoId(oferta.pedido_id);
      setView("coleta");
      return true;
    } else if (r === "expirada") setMsg("Essa oferta expirou.");
    else if (r === "indisponivel" || r === "ja-aceita") setMsg("Corrida já aceita por outro entregador.");
    else if (r === "nao-aprovado") setMsg("Seu cadastro ainda não foi aprovado.");
    else if (r === "ocupado") setMsg("Finalize a corrida atual antes de aceitar outra.");
    else if (r === "veiculo-incompativel") setMsg("Essa corrida é para outro tipo de veículo.");
    else if (r === "longe-da-coleta") setMsg("Você está longe demais da coleta para essa corrida.");
    else if (r === "sem-gps") setMsg("Sem localização recente. Ative o GPS e tente de novo.");
    else setMsg("Não foi possível aceitar agora.");
    return false; // SlideConfirm volta ao início
  };

  // oferta que some da tela porque outro entregador aceitou antes
  useEffect(() => {
    if (perdida) setMsg("Corrida já aceita por outro entregador.");
  }, [perdida]);

  const onPegar = async (pedidoId: string) => {
    setMsg(null);
    setPegando(pedidoId);
    const r = await pegarCorrida(pedidoId);
    setPegando(null);
    if (r === "ok") {
      setPedidoId(pedidoId);
      setView("coleta");
    } else if (r === "ja-aceita" || r === "indisponivel") setMsg("Corrida já aceita por outro entregador.");
    else if (r === "em-oferta") setMsg("Essa corrida ainda está em oferta para outro entregador.");
    else if (r === "longe-da-coleta") setMsg("Você está longe demais da coleta para essa corrida.");
    else if (r === "sem-gps") setMsg("Sem localização recente. Ative o GPS e tente de novo.");
    else if (r === "ocupado") setMsg("Finalize a corrida atual antes de pegar outra.");
    else setMsg("Não foi possível pegar essa corrida agora.");
  };

  const conectar = () => { liberarAudio(); registerPush(); alternar(true, gps); };

  // pendências: só o que o banco e o aparelho confirmam que falta
  const pend: Pendencia[] = [];
  if (cadastro && cadastro.status && cadastro.status !== "aprovado")
    pend.push({ id: "cad", ic: "shield", t: "Cadastro em análise", s: "Você recebe corridas assim que a verificação for aprovada.", href: "/entregador/perfil" });
  if (permGps === "denied" || (gpsErro && !gps))
    pend.push({ id: "gps", ic: "pin", t: "Ative a localização", s: "As corridas usam sua posição. Libere o GPS nas permissões do navegador." });
  if (cadastro && !cadastro.pix)
    pend.push({ id: "pix", ic: "card", t: "Cadastre sua chave Pix", s: "Sem a chave você não consegue sacar seus ganhos.", href: "/entregador/carteira" });
  if (permNotif === "default" || permNotif === "denied")
    pend.push({
      id: "notif", ic: "bolt", t: "Ative as notificações",
      s: permNotif === "denied" ? "Bloqueadas no navegador. Libere nas configurações do site." : "Pra ser avisado de corrida nova com a tela apagada.",
      acao: permNotif === "default" ? () => { void registerPush().finally(() => setPermNotif(Notification.permission)); } : undefined,
    });

  const temOferta = online && !!oferta;

  return (
    <div className="e99">
      <MapaBase
        pos={gps}
        tema={tema}
        recenterRef={recenterRef}
        oferta={oferta && oferta.coleta_lat != null && oferta.coleta_lng != null
          ? { coletaLat: oferta.coleta_lat, coletaLng: oferta.coleta_lng, entregaLat: oferta.entrega_lat, entregaLng: oferta.entrega_lng }
          : null}
      />

      {temOferta ? (
        <div className="e99-naoafeta"><Icon name="shield" /> Recusar não afeta sua taxa</div>
      ) : (
        <div className="e99-topo">
          <button className="e99-fab" onClick={() => setMenu(true)} aria-label="Menu"><Icon name="menu" /></button>
          <button className={`e99-pil${painel ? " open" : ""}`} onClick={() => setPainel((v) => !v)} aria-expanded={painel} aria-label="Ganhos de hoje">
            {fmt(resumo.hoje)} <span className="cv" />
          </button>
          <span className="e99-esp" />
        </div>
      )}

      {painel && !temOferta && (
        <>
          <button className="e99-veu" aria-label="Fechar painel" onClick={() => setPainel(false)} />
          <div className="e99-painel">
            <div className="e99-painel-h">
              <span className="t">Ganhos de hoje</span>
              <button className="e99-eye" onClick={alternarOculto} aria-label={oculto ? "Mostrar valores" : "Ocultar valores"}>
                <Icon name={oculto ? "eyeOff" : "eye"} />
              </button>
            </div>
            <div className="e99-pg">
              <div><span>Última corrida</span><b>{resumo.ultima == null ? "Nenhuma" : fmt(resumo.ultima)}</b></div>
              <div><span>Ganhos em 7 dias</span><b>{fmt(resumo.semana)}</b></div>
              <div><span>Entregas em 7 dias</span><b>{resumo.entregasSemana}</b></div>
              {perfil?.taxa_aceitacao != null && <div><span>Taxa de aceitação</span><b>{perfil.taxa_aceitacao}%</b></div>}
            </div>
            <button className="e99-lk" onClick={() => router.push("/entregador/ganhos")}>Ver central de ganhos <Icon name="chev" /></button>
          </div>
        </>
      )}

      {temOferta && oferta ? (
        (() => {
          const dc = ateColeta(oferta.coleta_lat, oferta.coleta_lng);
          const frac = Math.max(0, Math.min(1, segRestantes / (oferta.duracao_s || 30)));
          const trecho = [oferta.distancia_km ? `${km1(oferta.distancia_km)} km` : null, oferta.duracao_min ? `${oferta.duracao_min} min` : null].filter(Boolean).join(" · ");
          return (
            <div className="e99-ofbase">
              <div className="e99-of">
                <div className="e99-of-h">
                  <span className="cab">Nova entrega</span>
                  <span className="e99-cnt">{segRestantes} s</span>
                </div>
                <div className="e99-val">{money(oferta.preco_entregador ?? 0)}</div>
                <div className="e99-val-s">já é o seu líquido, com a taxa descontada</div>
                {(oferta.bonus_chuva ?? 0) > 0 && (
                  <div className="e99-bonus"><Icon name="rain" /> inclui bônus chuva +{money(oferta.bonus_chuva ?? 0)}</div>
                )}
                <div className="e99-tm"><i style={{ width: `${frac * 100}%` }} /></div>
                <div className="e99-rpts">
                  <div className="p"><span className="m" /><div><div className="a">{oferta.coleta_endereco}</div><div className="s">{dc != null ? `coleta · ${km1(dc)} km de você` : "coleta"}</div></div></div>
                  <div className="p"><span className="m d" /><div><div className="a">{oferta.entrega_endereco}</div><div className="s">{trecho ? `entrega · ${trecho}` : "entrega"}</div></div></div>
                </div>
                <div className="e99-chips">
                  <span className="e99-chip"><Icon name={VEIC_IC[oferta.vehicle_type] ?? "moto"} /> {VEIC[oferta.vehicle_type] ?? oferta.vehicle_type}</span>
                  <span className="e99-chip go"><Icon name="shield" /> Carga protegida</span>
                </div>
                {msg && <div className="e99-msg">{msg}</div>}
                <div className="e99-acao">
                  <button className="e99-rec" aria-label="Recusar" onClick={() => { setMsg(null); recusar(oferta.oferta_id); }}><Icon name="x" /></button>
                  <SlideConfirm label="Aceitar" icon="checkThin" color="go" onConfirm={onAceitar} />
                </div>
                <div className="e99-hint">Deslize para aceitar</div>
              </div>
            </div>
          );
        })()
      ) : (
        <div className="e99-base">
          <div className="e99-flt">
            <button className="e99-fab go" onClick={() => router.push("/entregador/perfil")} aria-label="Verificação e segurança"><Icon name="shield" /></button>
            <div className="col">
              {seletorTema && (
                <div className="e99-temas">
                  {(["auto", "dia", "noite"] as TemaMapa[]).map((t) => (
                    <button key={t} className={tema === t ? "on" : ""} onClick={() => { setTema(t); setSeletorTema(false); }}>
                      {t === "auto" ? "Automático" : t === "dia" ? "Dia" : "Noite"}
                    </button>
                  ))}
                </div>
              )}
              <button className="e99-fab br" onClick={() => recenterRef.current?.()} aria-label="Centralizar no meu local"><Icon name="target" /></button>
              <button className="e99-fab br" onClick={() => setSeletorTema((s) => !s)} aria-label="Tema do mapa"><Icon name="layers" /></button>
            </div>
          </div>

          {(erro || msg) && <div className="e99-erro">{erro ?? msg}</div>}

          {online ? (
            <>
            {corridas.length > 0 && (
              <div className="e99-lista" aria-label="Corridas abertas perto de você">
                <div className="h">Corridas abertas perto de você <span className="n">{corridas.length}</span></div>
                {corridas.slice(0, 4).map((cr) => {
                  const dc = ateColeta(cr.coleta_lat, cr.coleta_lng);
                  return (
                    <div key={cr.id} className="it">
                      <div className="tx">
                        <b>{fmt(cr.preco_entregador ?? 0)}</b>
                        <span>{cr.coleta_endereco}</span>
                        <span className="s">{[dc != null ? `${km1(dc)} km de você` : null, cr.distancia_km ? `entrega ${km1(cr.distancia_km)} km` : null].filter(Boolean).join(" · ")}</span>
                      </div>
                      <button className="btn btn-primary" disabled={pegando != null} onClick={() => onPegar(cr.id)}>
                        {pegando === cr.id ? "Pegando..." : "Pegar"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className={`e99-st ${status.nivel}`}>
              <span className="d">{status.nivel === "conectado" ? (pausado ? <Icon name="clock" /> : <span className="e99-radar" />) : <Icon name="alert" />}</span>
              <div>
                <div className="t">{status.nivel !== "conectado" ? status.texto : pausado ? "Ofertas pausadas" : "Procurando entregas"}</div>
                <div className="s">
                  {status.nivel !== "conectado"
                    ? status.detalhe
                    : pausado
                      ? "Você segue online, mas não recebe corrida nova até retomar."
                      : "Fique por perto. A próxima entrega da sua região aparece aqui."}
                </div>
              </div>
              <button
                className={`e99-pausa${pausado ? " on" : ""}`}
                role="switch"
                aria-checked={pausado}
                disabled={busy}
                onClick={() => pausar(!pausado)}
              >
                {pausado ? <Icon name="play" /> : <Icon name="stop" />}
                {pausado ? "Retomar" : "Pausar"}
              </button>
            </div>
            </>
          ) : (
            <div className="e99-pend">
              <button className="e99-grab" onClick={() => setPendAberta((v) => !v)} aria-label={pendAberta ? "Recolher" : "Expandir"}><i /></button>
              {pend.length > 0 ? (
                <>
                  <h3>Pendências <span className="n">{pend.length}</span></h3>
                  {pendAberta && (
                    <>
                      <div className="sub">Resolva pra não perder corridas.</div>
                      {pend.map((p) => (
                        <button key={p.id} className="e99-pd" onClick={() => (p.href ? router.push(p.href) : p.acao?.())}>
                          <span className="i"><Icon name={p.ic} /></span>
                          <span><span className="t">{p.t}</span><span className="s">{p.s}</span></span>
                          {(p.href || p.acao) && <Icon name="chev" />}
                        </button>
                      ))}
                    </>
                  )}
                </>
              ) : (
                <>
                  <h3>Você está offline</h3>
                  {pendAberta && <div className="sub" style={{ paddingBottom: 10 }}>Tudo em dia. Conecte pra receber entregas da sua região.</div>}
                </>
              )}
            </div>
          )}

          <div className="e99-bar">
            <button className="e99-lado" onClick={() => router.push("/entregador/configuracoes")}><Icon name="settings" />Preferências</button>
            {online ? (
              <button className="e99-conn off" disabled={busy} onClick={() => alternar(false, gps)}><Icon name="stop" />{busy ? "Aguarde" : "Desconectar"}</button>
            ) : (
              <button className="e99-conn" disabled={busy} onClick={conectar}><Icon name="bolt" />{busy ? "Aguarde" : "Conectar"}</button>
            )}
            <button className="e99-lado" onClick={() => router.push("/entregador/comunicados")}><Icon name="send" />Avisos</button>
          </div>
        </div>
      )}

      {menu && <MenuDrawer perfil={perfil} onFechar={() => setMenu(false)} />}
    </div>
  );
}

function MenuDrawer({ perfil, onFechar }: { perfil: PerfilMenu | null; onFechar: () => void }) {
  const router = useRouter();
  const ir = (href: string) => { onFechar(); router.push(href); };
  const sair = async () => {
    const sb = getBrowserSupabase();
    if (sb) await sb.auth.signOut();
    router.push("/");
  };
  const item = (ic: IconName, label: string, href: string, on = false) => (
    <button className={`e99-gav-i${on ? " on" : ""}`} onClick={() => (on ? onFechar() : ir(href))}><Icon name={ic} /><span>{label}</span></button>
  );
  const ta = perfil?.taxa_aceitacao ?? null;
  const tf = perfil?.taxa_finalizacao ?? null;
  return (
    <>
      <button className="e99-gav-veu" aria-label="Fechar menu" onClick={onFechar} />
      <aside className="e99-gav">
        <div className="e99-gav-h">
          <div className="e99-gav-p">
            <div className="e99-gav-av">{iniciais(perfil?.nome ?? "E")}</div>
            <div>
              <div className="e99-gav-n">{perfil?.nome ?? "Entregador"}</div>
              <div className="e99-gav-r">
                {perfil?.rating != null && <><Icon name="star" /> {String(perfil.rating).replace(".", ",")} ·</>} {perfil?.total_entregas ?? 0} entregas
              </div>
              <button className="e99-gav-vp" onClick={() => ir("/entregador/perfil")}>Ver perfil <Icon name="chev" /></button>
            </div>
          </div>
          {(ta != null || tf != null) && (
            <div className="e99-gav-tx">
              {ta != null && <div><b>{ta}%</b><span>Taxa de Aceitação</span></div>}
              {tf != null && <div><b>{tf}%</b><span>Taxa de Finalização</span></div>}
            </div>
          )}
        </div>
        <div className="e99-gav-g">
          <div className="gh">Corridas</div>
          {item("bolt", "Início", "/entregador", true)}
        </div>
        <div className="e99-gav-g">
          <div className="gh">Financeiro</div>
          {item("money", "Ganhos", "/entregador/ganhos")}
          {item("card", "Carteira", "/entregador/carteira")}
        </div>
        <div className="e99-gav-g">
          <div className="gh">Conta</div>
          {item("user", "Meu perfil", "/entregador/perfil")}
          {item("star", "Avaliações", "/entregador/avaliacoes")}
          {item("send", "Comunicados", "/entregador/comunicados")}
          {item("help", "Central de ajuda", "/entregador/ajuda")}
          {item("settings", "Configurações", "/entregador/configuracoes")}
        </div>
        <div className="e99-gav-g">
          <div className="gh">Sobre</div>
          {item("report", "Termos de uso", "/termos")}
          {item("shield", "Privacidade", "/privacidade")}
        </div>
        <div className="e99-gav-sair">
          <button className="e99-gav-i" onClick={sair}><Icon name="logout" /><span>Sair</span></button>
        </div>
      </aside>
    </>
  );
}
