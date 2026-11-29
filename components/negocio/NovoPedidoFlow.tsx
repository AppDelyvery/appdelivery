"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { navNegocio, usePapelNegocio } from "./NegocioShell";
import AppShell, { type ShellNavGroup } from "../AppShell";
import BotaoSuporte from "../BotaoSuporte";
import SlideConfirm from "../SlideConfirm";
import CancelarCorrida from "../CancelarCorrida";
import AvaliarEntrega from "../AvaliarEntrega";
import AddressAutocomplete, { type Lugar } from "../AddressAutocomplete";
import ChatBox from "../Chat";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { useTetoProtecao } from "@/lib/protecao";
import { Icon } from "../Icons";
import CodigoEntregaLoja from "./CodigoEntregaLoja";
import MapaAoVivo from "../MapaAoVivo";
import { useChatAuth } from "@/lib/chat";
import { usePosicaoAoVivo } from "@/lib/realtime";
import { criarPedido } from "@/actions/criarPedido";
import { abrirDisputa } from "@/actions/disputas";
import { registerPush } from "@/lib/push";
import { prepararSomStatus, liberarSomStatus, tocarSomStatus } from "@/lib/somStatus";
import { hasSupabase } from "@/lib/integracoes";
import { useRegraEspera } from "@/lib/espera";
import { money, PRICE, priceCalc, faixaDoVeiculo, VEICULOS, type Veiculo } from "@/lib/precos";
import { STEPS } from "@/lib/rota";
import { fetchDirections } from "@/lib/mapbox";
import { useEntrega, type NegocioView } from "./EntregaContext";
import { useBonusChuva } from "@/lib/bonusChuva";

const MOTIVO: Record<string, string> = {
  "supabase-nao-configurado": "Backend não configurado.",
  "nao-autenticado": "Faça login para criar pedidos.",
  "estabelecimento-nao-encontrado": "Conta sem estabelecimento. Refaça o cadastro.",
  "nao-confirmado-na-fonte": "O pedido não confirmou no banco. Tente de novo.",
  "saldo-insuficiente": "Saldo insuficiente na carteira. Recarregue para criar a entrega.",
  "negocio-suspenso": "Sua conta está suspensa. Fale com o suporte.",
  "bonus-esperado-ausente": "Não deu pra conferir o bônus chuva. Recarregue a tela e confirme de novo.",
  "fora-da-area": "Endereço fora da área de cobertura (Palmas e região). Confira a coleta e a entrega.",
};
const traduzMotivo = (m: string) => MOTIVO[m] ?? `Falha ao criar o pedido (${m}).`;

const km1 = (n: number) => n.toFixed(1).replace(".", ",");
const MAX_PARADAS = 5;
const MAX_ESPERA_MIN = 60;

const TITLES: Record<NegocioView, string> = {
  form: "Nova entrega",
  matching: "Buscando entregador",
  tracking: "Entrega em andamento",
  done: "Entrega concluída",
};

export default function NovoPedidoFlow() {
  const { view, setView, frac, running, done, eta, setRouteMeta, pedido } = useEntrega();
  const posReal = usePosicaoAoVivo(pedido?.token ?? null);
  const emAndamento = (["matching", "tracking", "done"] as NegocioView[]).includes(view);
  const pathname = usePathname();
  const papelNegocio = usePapelNegocio();
  // coleta/entrega vivem no pai p/ o mapa de prévia (rota negócio→destino) refletir as escolhas.
  const [coleta, setColeta] = useState<Lugar | null>(null);
  const [entrega, setEntrega] = useState<Lugar | null>(null);

  // status REAL do pedido no pai (serve o mapa fase + o acompanhamento). Poll único.
  const [statusReal, setStatusReal] = useState<StatusNeg | null>(null);
  useEffect(() => {
    if (!pedido?.id || !emAndamento) { setStatusReal(null); return; }
    let vivo = true;
    const puxar = async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data } = await sb.rpc("status_pedido_negocio", { p_pedido_id: pedido.id });
      if (vivo && data) setStatusReal(data as StatusNeg);
    };
    puxar();
    const t = setInterval(puxar, 4000);
    return () => { vivo = false; clearInterval(t); };
  }, [pedido?.id, emAndamento]);
  const faseNeg: "busca" | "entrega" | undefined =
    statusReal && ["coletado", "a_caminho_entrega"].includes(statusReal.status) ? "entrega"
      : statusReal && ["aceito", "a_caminho_coleta"].includes(statusReal.status) ? "busca"
        : undefined;

  // #11: alerta (som curto + toast) quando o status do pedido muda
  const prevStatusRef = useRef<string | null>(null);
  const [toastStatus, setToastStatus] = useState<string | null>(null);
  useEffect(() => { void prepararSomStatus(); }, []);
  useEffect(() => {
    const s = statusReal?.status;
    if (!s) { prevStatusRef.current = null; return; }
    const prev = prevStatusRef.current;
    prevStatusRef.current = s;
    if (prev && prev !== s && TOAST_STATUS[s]) {
      tocarSomStatus();
      setToastStatus(TOAST_STATUS[s]);
    }
  }, [statusReal?.status]);
  useEffect(() => {
    if (!toastStatus) return;
    const t = setTimeout(() => setToastStatus(null), 4500);
    return () => clearTimeout(t);
  }, [toastStatus]);

  const nav: ShellNavGroup[] = navNegocio(pathname, papelNegocio, {
    novaEntrega: { ic: "pkg", label: "Nova entrega", active: view === "form", onClick: () => setView("form") },
    emAndamento: { ic: "moto", label: "Em andamento", active: emAndamento, onClick: () => setView("tracking"), disabled: !emAndamento },
  });

  const topo = topoAcompanhamento(view, statusReal);

  return (
    <AppShell title={TITLES[view]} nav={nav} demo="negocio" topo>
      {toastStatus && (
        <div className="status-toast"><Icon name="checkThin" /> {toastStatus}</div>
      )}
      {view === "form" ? (
        <FormScreen coleta={coleta} setColeta={setColeta} entrega={entrega} setEntrega={setEntrega} />
      ) : (
        <>
          {topo && (
            <div className="lj99-topo">
              <span className={`i${topo.go ? " go" : ""}`}><Icon name={topo.ic} /></span>
              <div style={{ minWidth: 0 }}>
                <div className="cab">{topo.cab}</div>
                <div className="t">{topo.t}</div>
                <div className="s">#{pedido ? pedido.id.slice(0, 8) : "4821"}{entrega ? ` · ${entrega.endereco}` : ""}</div>
              </div>
            </div>
          )}
          <div className="panel lj99">
            {view === "matching" && <MatchingScreen />}
            {view === "tracking" && <TrackingScreen real={statusReal} posReal={posReal} entrega={entrega} />}
            {view === "done" && <DoneScreen />}
          </div>
        </>
      )}
      {view === "form" ? (
        <MapaAoVivo preview origem={coleta} destino={entrega} idleLabel="Escolha o destino — a rota sai do seu negócio" frac={0} running={false} done={false} eta={{ min: 0, km: "" }} />
      ) : (
        <MapaAoVivo frac={frac} running={running} done={done} eta={eta} onRouteMeta={setRouteMeta} posicaoReal={posReal} origem={coleta} destino={entrega} fase={faseNeg} />
      )}
    </AppShell>
  );
}

// Cartão flutuante sobre o mapa no acompanhamento (padrão 99): fase + previsão.
function topoAcompanhamento(view: NegocioView, real: StatusNeg | null): { ic: "moto" | "pkg" | "check" | "spinner"; cab: string; t: string; go?: boolean } | null {
  if (view === "matching") return { ic: "spinner", cab: "Pedido criado", t: "Procurando entregador" };
  if (view === "done") return { ic: "check", cab: "Entrega concluída", t: "Comprovante registrado", go: true };
  if (!real) return null;
  switch (real.status) {
    case "buscando": return { ic: "spinner", cab: "Pedido criado", t: "Procurando entregador" };
    case "aceito":
    case "a_caminho_coleta": return { ic: "moto", cab: "Entregador a caminho", t: "Indo buscar a encomenda" };
    case "coletado":
    case "a_caminho_entrega": return { ic: "moto", cab: "A caminho da entrega", t: "Encomenda coletada", go: true };
    case "entregue": return { ic: "check", cab: "Entregue", t: "Entrega concluída", go: true };
    case "cancelado": return { ic: "pkg", cab: "Pedido cancelado", t: "Esta entrega foi cancelada" };
    default: return null;
  }
}

function FormScreen({ coleta, setColeta, entrega, setEntrega }: {
  coleta: Lugar | null;
  setColeta: Dispatch<SetStateAction<Lugar | null>>;
  entrega: Lugar | null;
  setEntrega: Dispatch<SetStateAction<Lugar | null>>;
}) {
  const { veh, setVeh, distKm, durMin, setView, setPedido } = useEntrega();
  const teto = useTetoProtecao();
  const [rota, setRota] = useState<{ distKm: number; durMin: number } | null>(null);
  const [conteudo, setConteudo] = useState("");
  const [valor, setValor] = useState("");
  const [retornar, setRetornar] = useState(false);
  const [paradasExtras, setParadasExtras] = useState(0);
  const [minutosEspera, setMinutosEspera] = useState(0);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [negocioEndereco, setNegocioEndereco] = useState<Lugar | null>(null);
  const [saldo, setSaldo] = useState<number | null>(null); // só carregado pra dono/gerente
  const [pleno, setPleno] = useState(false);
  const [passo, setPasso] = useState<"destino" | "veiculo" | "confirmar">("destino");
  const [trocarColeta, setTrocarColeta] = useState(false);
  const [recentes, setRecentes] = useState<{ endereco: string; lat: number; lng: number; nome: string | null }[]>([]);

  // coleta semi-automática + saldo: começa do endereço cadastrado do negócio (só semeia se ainda
  // não escolheu); carrega o saldo apenas pra dono/gerente (operador não vê financeiro).
  useEffect(() => {
    (async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      // loja do usuário pelo mesmo caminho da RLS/criarPedido (estab_do_usuario): admin ou conta
      // com vínculo duplo não pega "uma loja qualquer".
      const { data: estId } = await sb.rpc("estab_do_usuario");
      if (!estId) return;
      const { data } = await sb.from("estabelecimentos").select("endereco,lat,lng").eq("id", estId as string).maybeSingle();
      const d = data as { endereco: string | null; lat: number | null; lng: number | null } | null;
      if (d?.endereco && d.lat != null && d.lng != null) {
        const lugar = { endereco: d.endereco, lat: d.lat, lng: d.lng };
        setNegocioEndereco(lugar);
        setColeta((c) => c ?? lugar);
      }
      // recentes: últimos destinos da própria loja (filtro explícito por loja, além da RLS)
      const { data: ult } = await sb.from("pedidos").select("entrega_endereco,entrega_lat,entrega_lng,cliente_final_nome").eq("estabelecimento_id", estId as string).order("created_at", { ascending: false }).limit(15);
      const vistos = new Set<string>();
      const recs: { endereco: string; lat: number; lng: number; nome: string | null }[] = [];
      for (const r of (ult ?? []) as { entrega_endereco: string | null; entrega_lat: number | null; entrega_lng: number | null; cliente_final_nome: string | null }[]) {
        if (!r.entrega_endereco || r.entrega_lat == null || r.entrega_lng == null || vistos.has(r.entrega_endereco)) continue;
        vistos.add(r.entrega_endereco);
        recs.push({ endereco: r.entrega_endereco, lat: r.entrega_lat, lng: r.entrega_lng, nome: r.cliente_final_nome });
        if (recs.length === 3) break;
      }
      setRecentes(recs);
      const { data: papel } = await sb.rpc("meu_papel_negocio");
      if (papel === "dono" || papel === "gerente") {
        setPleno(true);
        const { data: sd } = await sb.from("estabelecimentos").select("saldo_carteira").eq("id", estId as string).maybeSingle();
        setSaldo((sd as { saldo_carteira?: number } | null)?.saldo_carteira ?? 0);
      }
    })();
  }, []);

  // distância/preço a partir dos endereços REAIS escolhidos (fallback = simulação demo)
  useEffect(() => {
    if (!coleta || !entrega) { setRota(null); return; }
    let vivo = true;
    (async () => {
      const r = await fetchDirections([coleta.lng, coleta.lat], [entrega.lng, entrega.lat]);
      if (vivo && r) setRota({ distKm: r.distKm, durMin: r.durMin });
    })();
    return () => { vivo = false; };
  }, [coleta, entrega]);

  // celular: sem destino, a folha fica no passo 1
  const passoEf = entrega ? passo : "destino";

  const distReal = rota?.distKm ?? distKm;
  const durReal = rota?.durMin ?? durMin;
  const pc = priceCalc(veh, distReal, PRICE, { paradasExtras, minutosEspera });
  // bônus chuva (0087): 100% do entregador, a loja paga; trava no pedido ao confirmar
  const [bonusChuva, setBonusChuva] = useBonusChuva(coleta?.lat, coleta?.lng);
  const totalLoja = +(pc.total + bonusChuva).toFixed(2);
  const prontoBackend = hasSupabase();
  const podeEnviar = !prontoBackend || (!!coleta && !!entrega);
  const temDestino = !!coleta && !!entrega;
  const calculandoRota = temDestino && !rota;

  // Devolve false em falha: o SlideConfirm volta ao início para a loja tentar de novo.
  async function solicitar(): Promise<boolean> {
    setErro(null);
    registerPush(); // gesto do usuário: autoriza push pra receber updates da entrega
    liberarSomStatus(); // destrava o som de status (aceito/coletado/entregue) no iOS
    // Sem backend configurado → mantém a simulação (demo).
    if (!prontoBackend) {
      setView("matching");
      return true;
    }
    if (!coleta || !entrega) {
      setErro("Escolha o endereço de coleta e de entrega na lista de sugestões.");
      return false;
    }
    setEnviando(true);
    try {
      const valorNum = Number(valor.replace(/[^\d,]/g, "").replace(",", ".")) || undefined;
      const r = await criarPedido({
        coletaEndereco: coleta.endereco,
        coletaLat: coleta.lat,
        coletaLng: coleta.lng,
        entregaEndereco: entrega.endereco,
        entregaLat: entrega.lat,
        entregaLng: entrega.lng,
        veiculo: veh,
        conteudo: conteudo || undefined,
        valorDeclarado: valorNum,
        distanciaKm: distReal,
        duracaoMin: durReal,
        retornar,
        paradasExtras,
        minutosEspera,
        bonusChuvaEsperado: bonusChuva, // a loja paga o que viu (0087)
      });
      if (!r.ok) {
        if (r.motivo === "bonus-mudou" && typeof r.bonusAtual === "number") {
          setBonusChuva(r.bonusAtual); // o resumo passa a mostrar o valor novo; nada foi cobrado
          setErro(r.bonusAtual > 0
            ? `O bônus chuva mudou para ${money(r.bonusAtual)}, confirme de novo.`
            : "O bônus chuva acabou (agora é R$ 0,00), confirme de novo.");
          return false;
        }
        setErro(traduzMotivo(r.motivo));
        return false;
      }
      setPedido({ id: r.pedidoId, token: r.trackingToken });
      setView("matching");
      return true;
    } catch (e) {
      setErro(e instanceof Error ? e.message : "Falha ao criar o pedido.");
      return false;
    } finally {
      setEnviando(false);
    }
  }

  const vehNome = VEICULOS.find((v) => v.id === veh)?.nome ?? "";
  const semSaldo = pleno && saldo != null && temDestino && saldo < totalLoja;
  const coletaDoNegocio = !!coleta && !!negocioEndereco && coleta.endereco === negocioEndereco.endereco;
  const prontoPreco = temDestino && !calculandoRota;

  const pontos = (
    <div className="e99-rpts lj99-rpts">
      <div className="p">
        <span className="m" />
        <div style={{ minWidth: 0 }}>
          <div className="a">{coleta?.endereco ?? "Escolha a coleta"}</div>
          <div className="s">coleta</div>
        </div>
      </div>
      <div className="p">
        <span className="m d" />
        <div style={{ minWidth: 0 }}>
          <div className="a">{entrega?.endereco ?? "Escolha a entrega"}</div>
          <div className="s">entrega{prontoPreco ? ` · ${km1(distReal)} km` : ""}</div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div className="panel lj99" data-passo={passoEf}>
        {/* 1 · destino */}
        <section className="lj-s" data-s="destino">
          <h2 className="so-cel">Para onde vai a encomenda?</h2>
          <h2 className="so-pc">Nova entrega</h2>
          <p className="sub so-pc">Solicitar entrega</p>
          {coletaDoNegocio && !trocarColeta ? (
            <div className="lj99-saindo">
              <span className="m" />
              <span className="tx">Saindo de <b>{coleta!.endereco}</b></span>
              <button type="button" className="lnk" onClick={() => { setTrocarColeta(true); setColeta(null); }}>Usar outro endereço</button>
            </div>
          ) : (
            <>
              <AddressAutocomplete label="Local de coleta" valor={coleta} onSelecionar={setColeta} placeholder="Ex.: Ótica Visão Center, Q.104 Norte" complemento={false} />
              {negocioEndereco && !coletaDoNegocio ? (
                <button type="button" className="lnk lj99-volta" onClick={() => { setTrocarColeta(false); setColeta(negocioEndereco); }}>
                  <Icon name="building" /> Sair do endereço do meu negócio
                </button>
              ) : !coleta && !negocioEndereco ? (
                <div className="trust-banner" style={{ marginBottom: 10 }}>
                  <Icon name="building" />
                  <div>Defina o <Link href="/negocio/perfil" style={{ color: "var(--brand)", fontWeight: 700 }}>endereço do seu negócio</Link> pra toda entrega já sair de lá automaticamente.</div>
                </div>
              ) : null}
            </>
          )}
          <AddressAutocomplete label="Local de entrega" valor={entrega} onSelecionar={setEntrega} placeholder="Endereço de entrega" />
          {!entrega && recentes.length > 0 && (
            <div className="lj99-recentes">
              <div className="cab">Recentes</div>
              {recentes.map((r) => (
                <button type="button" key={r.endereco} className="lj99-rec" onClick={() => setEntrega({ endereco: r.endereco, lat: r.lat, lng: r.lng })}>
                  <span className="ic"><Icon name="clock" /></span>
                  <span className="tx">
                    <span className="a">{r.endereco}</span>
                    {r.nome && <span className="s">{r.nome}</span>}
                  </span>
                  <Icon name="chev" className="chev" />
                </button>
              ))}
            </div>
          )}
          {entrega && (
            <button type="button" className="btn btn-primary so-cel lj99-cta" onClick={() => setPasso("veiculo")}>
              Escolher veículo
            </button>
          )}
        </section>

        {/* 2 · veículo + detalhes */}
        <section className="lj-s" data-s="veiculo">
          <div className="so-cel">
            {pontos}
            <div className="lj99-cab">Escolha o veículo</div>
            {!temDestino ? (
              <p className="sub">Escolha o local de entrega pra ver o veículo e o preço.</p>
            ) : calculandoRota ? (
              <p className="sub">Calculando a rota…</p>
            ) : (
              <VeiculoLista modo="cel" veh={veh} setVeh={setVeh} distKm={distReal} durMin={durReal} bonus={bonusChuva} />
            )}
          </div>
          <div className="lj99-cab">Detalhes da entrega</div>
          <div className="field">
            <label>O que será enviado</label>
            <input className="input" value={conteudo} placeholder="Ex.: Documentos, 1 par de óculos" onChange={(e) => setConteudo(e.target.value)} />
          </div>
          <div className="field">
            <label>Valor declarado da encomenda</label>
            <div className="with-icon">
              <Icon name="money" />
              <input className="input" inputMode="decimal" value={valor} placeholder="R$ 0,00" onChange={(e) => setValor(e.target.value)} />
            </div>
          </div>
          <button type="button" className="opt-row" onClick={() => setRetornar((r) => !r)}>
            <div className="opt-txt">
              <div className="opt-t">Entregador retorna à loja</div>
              <div className="opt-s">Se o cliente não receber, a encomenda volta pra você</div>
            </div>
            <span className={`opt-switch${retornar ? " on" : ""}`}><span className="opt-knob" /></span>
          </button>
          <div className="lj99-cont">
            <div className="tx">
              <div className="t">Paradas extras</div>
              <div className="s">{money(PRICE.valorParadaExtra)} cada, além da entrega</div>
            </div>
            <div className="ctl">
              <button type="button" onClick={() => setParadasExtras((n) => Math.max(0, n - 1))} aria-label="Menos paradas">−</button>
              <b>{paradasExtras}</b>
              <button type="button" onClick={() => setParadasExtras((n) => Math.min(MAX_PARADAS, n + 1))} aria-label="Mais paradas">+</button>
            </div>
          </div>
          <div className="lj99-cont">
            <div className="tx">
              <div className="t">Espera na coleta</div>
              <div className="s">{money(PRICE.valorEsperaBloco)} a cada {PRICE.esperaBlocoMin} min</div>
            </div>
            <div className="ctl">
              <button type="button" onClick={() => setMinutosEspera((n) => Math.max(0, n - PRICE.esperaBlocoMin))} aria-label="Menos espera">−</button>
              <b>{minutosEspera} min</b>
              <button type="button" onClick={() => setMinutosEspera((n) => Math.min(MAX_ESPERA_MIN, n + PRICE.esperaBlocoMin))} aria-label="Mais espera">+</button>
            </div>
          </div>
          <div className="trust-banner so-cel" style={{ marginTop: 4 }}>
            <Icon name="shield" />
            <div>Proteção de carga inclusa (até {money(teto)}).</div>
          </div>
          <div className="lj99-pe so-cel">
            <button type="button" className="btn btn-primary lj99-cta" disabled={!prontoPreco} onClick={() => setPasso("confirmar")}>
              Escolher {vehNome}{prontoPreco ? <> · <span className="nw">{money(totalLoja)}</span></> : null}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setPasso("destino")}>Voltar</button>
          </div>
        </section>

        {/* 3 · confirmar */}
        <section className="lj-s" data-s="confirmar">
          <div className="so-cel">
            <h2>Confirmar pedido</h2>
            <p className="sub">Confira antes de chamar o entregador.</p>
            {pontos}
          </div>
          {prontoPreco ? (
            <div className="lj99-resumo">
              <div className="ln"><span>Veículo</span><b>{vehNome} · ~{durReal} min</b></div>
              <div className="ln"><span>Bandeirada</span><b>{money(faixaDoVeiculo(veh).base)}</b></div>
              <div className="ln"><span>Distância · {km1(distReal)} km × {money(faixaDoVeiculo(veh).perKm)}</span><b>{money(pc.dist)}</b></div>
              {pc.aplicouMin && <div className="ln"><span>Valor mínimo ({vehNome})</span><b>{money(faixaDoVeiculo(veh).min)}</b></div>}
              {pc.extras > 0 && <div className="ln"><span>Espera + paradas extras</span><b>{money(pc.extras)}</b></div>}
              {pc.ajustePiso > 0 && <div className="ln"><span>Piso do entregador</span><b>+{money(pc.ajustePiso)}</b></div>}
              {bonusChuva > 0 && <div className="ln bonus-chuva"><span><Icon name="rain" /> Bônus chuva</span><b>+{money(bonusChuva)}</b></div>}
              <div className="ln tot"><span>Valor da entrega</span><b>{money(totalLoja)}</b></div>
              <div className="ln"><span>Pagamento</span><b>Saldo da carteira</b></div>
              {pleno && saldo != null && (
                <div className="ln"><span>Saldo depois</span><b className={semSaldo ? "neg" : ""}>{money(saldo - totalLoja)}</b></div>
              )}
              <div className="pe">Rota real Mapbox · o entregador recebe {money(pc.driver + bonusChuva)} ({bonusChuva > 0 ? "inclui 100% do bônus chuva" : pc.ajustePiso > 0 ? "piso do entregador" : `${PRICE.driverPct * 100}%`})</div>
            </div>
          ) : (
            <p className="sub so-pc">{calculandoRota ? "Calculando a rota…" : "Escolha o local de entrega pra ver o veículo e o preço."}</p>
          )}
          {pleno && saldo != null && (
            <div className="lj99-saldo so-pc">
              <span>Saldo em carteira</span>
              <b className={semSaldo ? "neg" : ""}>{money(saldo)}</b>
              <Link href="/negocio/carteira" className="btn btn-ghost"><Icon name="upload" /> Recarregar</Link>
            </div>
          )}
          {semSaldo && (
            <div className="trust-banner lj99-alerta">
              <Icon name="alert" />
              <div>Saldo insuficiente pra esta entrega ({money(totalLoja)}). <Link href="/negocio/carteira" style={{ fontWeight: 800, color: "inherit" }}>Recarregue a carteira</Link> antes de solicitar.</div>
            </div>
          )}
          {erro && (
            <div className="trust-banner lj99-alerta">
              <Icon name="shield" />
              <div>{erro}</div>
            </div>
          )}
          <div className="trust-banner lj99-ok so-cel">
            <Icon name="checkThin" />
            <div>Quem recebe acompanha pelo link de rastreio e confirma com o código de entrega.</div>
          </div>
          <div className="lj99-pe">
            <SlideConfirm label={prontoPreco ? `Confirmar · ${money(totalLoja)}` : "Solicitar entrega"} icon="send" color="brand" busy={enviando} disabled={!podeEnviar || semSaldo} onConfirm={solicitar} />
            <button type="button" className="btn btn-ghost so-cel" onClick={() => setPasso("veiculo")}>Voltar</button>
          </div>
        </section>
      </div>

      {/* desktop: veículos como cartões sobre o mapa (padrão B) */}
      {prontoPreco && (
        <div className="lj99-vstrip so-pc">
          <VeiculoLista modo="pc" veh={veh} setVeh={setVeh} distKm={distReal} durMin={durReal} bonus={bonusChuva} />
        </div>
      )}
      <div className="lj99-aviso so-pc">
        <Icon name="shield" />
        <div>Esta entrega tem <b>proteção de carga inclusa</b> (até {money(teto)}) e entregador com <b>antecedentes verificados</b>.</div>
      </div>
    </>
  );
}

function VeiculoLista({ modo, veh, setVeh, distKm, durMin, bonus = 0 }: { modo: "cel" | "pc"; veh: Veiculo; setVeh: (v: Veiculo) => void; distKm: number; durMin: number; bonus?: number }) {
  return (
    <>
      {VEICULOS.map((v) => {
        const p = priceCalc(v.id, distKm);
        const ic = v.id === "carro" ? "car" : v.id === "van" ? "van" : "moto";
        return (
          <button key={v.id} type="button" className={`lj99-vc ${modo}${veh === v.id ? " sel" : ""}`} onClick={() => setVeh(v.id)} aria-pressed={veh === v.id}>
            <span className="ic"><Icon name={ic} /></span>
            <span className="meta">
              <span className="n">{v.nome}</span>
              <span className="d">{modo === "pc" ? v.desc : `~${durMin} min de rota`}</span>
            </span>
            <span className="p">{money(+(p.total + bonus).toFixed(2))}</span>
          </button>
        );
      })}
    </>
  );
}

function MatchingScreen() {
  const { setView, start, pedido } = useEntrega();
  useEffect(() => {
    const t = setTimeout(() => {
      setView("tracking");
      if (!(hasSupabase() && pedido)) start(); // simulação só no modo demo (sem pedido real)
    }, 2300);
    return () => clearTimeout(t);
  }, [setView, start, pedido]);

  return (
    <>
      <div className="emap-grab so-cel" />
      <div style={{ textAlign: "center" }}>
        <div className="radar-wrap">
          <div className="radar">
            <div className="rc">
              <Icon name="moto" />
            </div>
          </div>
        </div>
        <h2 style={{ marginTop: 14 }}>Procurando entregador</h2>
        <p className="sub">Buscando o verificado mais próximo da coleta…</p>
        <span className="e99-chip go"><Icon name="shield" /> só entregadores com antecedentes OK</span>
      </div>
      <p className="c99-dica">O sistema acha quem está mais perto e online e oferta a corrida.</p>
    </>
  );
}

type StatusNeg = {
  status: string;
  // espera na coleta (0083): ausentes enquanto o banco não tiver a migration
  chegou_coleta_at?: string | null;
  minutos_espera?: number | null;
  espera_extra_valor?: number | null;
  entregador: { nome: string; vehicle_type: string; placa: string | null; rating: number | null } | null;
};
const STATUS_TXT: Record<string, string> = {
  buscando: "Procurando entregador verificado",
  aceito: "Entregador a caminho da coleta",
  a_caminho_coleta: "Entregador a caminho da coleta",
  coletado: "Encomenda coletada",
  a_caminho_entrega: "A caminho da entrega",
  entregue: "Entrega concluída",
  cancelado: "Pedido cancelado",
};
const TOAST_STATUS: Record<string, string> = {
  aceito: "Entregador aceitou a corrida!",
  coletado: "Encomenda coletada!",
  a_caminho_entrega: "A caminho da entrega!",
  entregue: "Entrega concluída!",
  cancelado: "Pedido cancelado.",
};
const inic = (n: string) => n.trim().split(/\s+/).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? "").join("");
const VEH_TXT: Record<string, string> = { moto: "Moto", carro: "Carro", van: "Van", bike: "Bike" };

function TrackingScreen({ real, posReal, entrega }: { real: StatusNeg | null; posReal: [number, number] | null; entrega: Lugar | null }) {
  const { step, done, running, eta, start, reset, setView, pedido, setPedido } = useEntrega();
  const chat = useChatAuth(pedido?.id ?? null, "estabelecimento");
  const [cancelar, setCancelar] = useState(false);

  const ent = real?.entregador ?? null;
  // havendo pedido REAL, timeline/ETA seguem o status do banco — não a simulação demo.
  const STATUS_STEP: Record<string, number> = { buscando: -1, aceito: 0, a_caminho_coleta: 1, coletado: 2, a_caminho_entrega: 3, entregue: 4, cancelado: -1 };
  const usarReal = !!real;
  const stepEff = real ? (STATUS_STEP[real.status] ?? -1) : step;
  const doneEff = real ? real.status === "entregue" : done;
  const finalizado = real ? (real.status === "entregue" || real.status === "cancelado") : done;

  // ETA ao vivo: distância do entregador (GPS real) até o destino, em tempo real.
  const etaVivo = (() => {
    if (!real || real.status === "entregue" || !posReal || !entrega) return null;
    if (!["aceito", "a_caminho_coleta", "coletado", "a_caminho_entrega"].includes(real.status)) return null;
    const R = 6371, rd = (d: number) => (d * Math.PI) / 180;
    const dLat = rd(entrega.lat - posReal[1]), dLng = rd(entrega.lng - posReal[0]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(rd(posReal[1])) * Math.cos(rd(entrega.lat)) * Math.sin(dLng / 2) ** 2;
    const km = 2 * R * Math.asin(Math.sqrt(s));
    return { min: Math.max(1, Math.round(km / 0.4)), km: km.toFixed(1).replace(".", ",") };
  })();

  // feedback de busca (#10): tempo procurando + entregadores disponíveis na praça
  const procurando = usarReal && real?.status === "buscando";
  const [segsBusca, setSegsBusca] = useState(0);
  const [qtdPraca, setQtdPraca] = useState<number | null>(null);
  useEffect(() => {
    if (!procurando) { setSegsBusca(0); return; }
    const t0 = Date.now();
    const t = setInterval(() => setSegsBusca(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [procurando]);
  useEffect(() => {
    if (!procurando || !pedido?.id) { setQtdPraca(null); return; }
    let vivo = true;
    const puxar = async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data } = await sb.rpc("qtd_entregadores_praca", { p_pedido_id: pedido.id });
      if (vivo) setQtdPraca(typeof data === "number" ? data : null);
    };
    puxar();
    const t = setInterval(puxar, 8000);
    return () => { vivo = false; clearInterval(t); };
  }, [procurando, pedido?.id]);
  const tempoBusca = segsBusca >= 60 ? `${Math.floor(segsBusca / 60)} min` : `${segsBusca}s`;

  const cancelarPedido = async (motivo: string) => {
    const sb = getBrowserSupabase();
    if (sb && pedido) await sb.rpc("cancelar_pedido_estabelecimento", { p_pedido_id: pedido.id, p_motivo: motivo });
    setCancelar(false);
    reset();
    setPedido(null);
    setView("form");
  };

  const chatRef = useRef<HTMLDivElement | null>(null);
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setAgora(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  const regraEsp = useRegraEspera();
  const [copiado, setCopiado] = useState(false);
  const linkCliente = pedido ? `/rastreio/${pedido.token}` : "";
  const copiarLink = async () => {
    if (!pedido) return;
    const url = `${window.location.origin}${linkCliente}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2500);
    } catch {
      window.open(linkCliente, "_blank", "noopener");
    }
  };
  const minEta = usarReal ? (doneEff ? 0 : etaVivo ? etaVivo.min : null) : done ? 0 : eta.min;
  const kmEta = usarReal ? (doneEff ? "0,0" : etaVivo ? etaVivo.km : null) : done ? "0,0" : eta.km.replace(".", ",");
  const chegaAs = minEta != null && minEta > 0 ? new Date(agora + minEta * 60000).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : null;

  return (
    <>
      <div className="emap-grab so-cel" />
      {ent ? (
        // entregador REAL designado
        <>
          <div className="c99-quem lj99-quem">
            <span className="c99-av lj99-av">{inic(ent.nome)}<i /></span>
            <div className="who">
              <div className="n">{ent.nome}</div>
              <div className="r">
                {VEH_TXT[ent.vehicle_type] ?? ent.vehicle_type}{ent.placa ? ` · ${ent.placa}` : ""} · <Icon name="star" /> {ent.rating ?? "—"}
              </div>
            </div>
          </div>
          <div className="e99-chips">
            <span className="e99-chip go"><Icon name="shield" /> Antecedentes OK</span>
            <span className="e99-chip go"><Icon name="checkThin" /> CNH válida</span>
            <span className="e99-chip go"><Icon name="checkThin" /> Identidade</span>
          </div>
          {real?.chegou_coleta_at && ["aceito", "a_caminho_coleta"].includes(real.status) && (
            <div className="trust-banner" style={{ marginTop: 10 }}>
              <Icon name="clock" />
              <div>
                <b>{ent.nome.split(" ")[0]} chegou na coleta</b> há {Math.max(0, Math.floor((agora - new Date(real.chegou_coleta_at).getTime()) / 60000))} min.
                {" "}Espera grátis até {regraEsp.tolerancia + Number(real.minutos_espera ?? 0)} min; depois disso cada minuto entra no frete.
              </div>
            </div>
          )}
          {Number(real?.espera_extra_valor ?? 0) > 0 && (
            <div className="trust-banner" style={{ marginTop: 10 }}>
              <Icon name="clock" />
              <div>Espera na coleta: <b>{money(Number(real?.espera_extra_valor))}</b> somados ao frete.</div>
            </div>
          )}
        </>
      ) : usarReal || running || !done ? (
        // ainda sem entregador designado → procurando (com feedback real)
        <>
          <div className="c99-quem lj99-quem">
            <span className="c99-av girando"><Icon name="spinner" /></span>
            <div className="who">
              <div className="n">{real ? STATUS_TXT[real.status] ?? "Em andamento" : "Procurando entregador"}{procurando && segsBusca >= 10 ? ` · ${tempoBusca}` : ""}</div>
              <div className="r">
                {qtdPraca === 0
                  ? "Nenhum entregador disponível na praça agora."
                  : qtdPraca != null
                    ? `${qtdPraca} entregador${qtdPraca > 1 ? "es" : ""} online · ofertando ao mais próximo`
                    : "Ofertando pro entregador verificado mais próximo"}
              </div>
            </div>
          </div>
          {qtdPraca === 0 && (
            <div className="trust-banner lj99-alerta" style={{ marginTop: 10 }}>
              <Icon name="alert" />
              <div>Nenhum entregador online agora. Você pode <b>aguardar</b> (avisamos quando aparecer) ou <b>cancelar</b> abaixo.</div>
            </div>
          )}
          {qtdPraca !== 0 && segsBusca >= 60 && (
            <div className="trust-banner" style={{ marginTop: 10 }}>
              <Icon name="clock" />
              <div>A busca está demorando um pouco. Assim que um entregador aceitar, você é avisado.</div>
            </div>
          )}
        </>
      ) : null}

      <div className="c99-etas">
        <div><b>{minEta ?? "—"}</b><span>{chegaAs ? `min · chega ${chegaAs}` : "minutos"}</span></div>
        <div><b>{kmEta ?? "—"}</b><span>km restantes</span></div>
      </div>

      {real && pedido && <CodigoEntregaLoja pedidoId={pedido.id} status={real.status} />}

      <div className="lj99-timeline">
        {STEPS.map((st, i) => {
          const cls = i < stepEff ? "done" : i === stepEff ? (doneEff ? "done" : "active") : "pending";
          return (
            <div className={`st ${cls}`} key={st.t}>
              <span className="dot"><Icon name="checkThin" /></span>
              <div className="tx">
                <div className="t">{st.t}</div>
                <div className="s">{st.s}</div>
              </div>
            </div>
          );
        })}
      </div>

      {pedido && (
        <div className="btn-row lj99-btns">
          <button type="button" className="btn btn-ghost" onClick={copiarLink}>
            <Icon name="send" /> {copiado ? "Link copiado" : "Link do cliente"}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => chatRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>
            <Icon name="list" /> Conversa
          </button>
        </div>
      )}
      {pedido && (
        <div className="lj99-link">
          O cliente acompanha sem instalar app e recebe o código de entrega por esse link:{" "}
          <a href={linkCliente} target="_blank" rel="noreferrer">{linkCliente}</a>
        </div>
      )}

      <div ref={chatRef}>
        {pedido && <ChatBox msgs={chat.msgs} enviar={chat.enviar} meuPapel="estabelecimento" />}
      </div>
      {pedido && <BotaoSuporte onEnviar={(t, d) => abrirDisputa(pedido.id, "estabelecimento", t, d).then((r) => (r.ok ? "ok" : r.motivo))} />}

      <div className="c99-pe">
        {usarReal ? (
          doneEff && (
            <button className="btn btn-go" onClick={() => setView("done")}>
              <Icon name="arrow" /> Ver comprovante
            </button>
          )
        ) : running ? (
          <button
            className="btn btn-ghost"
            onClick={() => {
              reset();
              setPedido(null);
              setView("form");
            }}
          >
            <Icon name="stop" /> Encerrar simulação
          </button>
        ) : done ? (
          <button className="btn btn-go" onClick={() => setView("done")}>
            <Icon name="arrow" /> Ver comprovante
          </button>
        ) : (
          <button className="btn btn-primary" onClick={() => start()}>
            <Icon name="play" /> Simular entrega ao vivo
          </button>
        )}
        {pedido && !finalizado && (
          <button className="btn btn-ghost lj99-cancel" onClick={() => setCancelar(true)}>
            <Icon name="stop" /> Cancelar pedido
          </button>
        )}
      </div>
      {cancelar && (
        <CancelarCorrida
          titulo="Cancelar pedido"
          motivos={["Não preciso mais da entrega", "Cliente cancelou a compra", "Vou levar eu mesmo", "Erro no pedido (endereço/itens)", "Demora pra achar entregador", "Outro"]}
          onConfirmar={cancelarPedido}
          onFechar={() => setCancelar(false)}
        />
      )}
      <p className="c99-dica">Entregador verificado pela APPDELYVERY: antecedentes criminais e habilitação checados.</p>
    </>
  );
}

function DoneScreen() {
  const { veh, distKm, reset, setView, setPedido, pedido } = useEntrega();
  // valor REAL cobrado (preco_total do pedido, coluna já liberada pro negócio); sem pedido = demo.
  const [totalReal, setTotalReal] = useState<number | null>(null);
  useEffect(() => {
    if (!pedido?.id) return;
    let vivo = true;
    (async () => {
      const sb = getBrowserSupabase();
      if (!sb) return;
      const { data } = await sb.from("pedidos").select("preco_total").eq("id", pedido.id).maybeSingle();
      const v = (data as { preco_total?: number | null } | null)?.preco_total;
      if (vivo && v != null) setTotalReal(Number(v));
    })();
    return () => { vivo = false; };
  }, [pedido?.id]);
  const total = pedido?.id ? totalReal : priceCalc(veh, distKm).total;
  return (
    <>
      <div className="emap-grab so-cel" />
      <div className="done-hero lj99-done">
        <div className="circle">
          <Icon name="check" />
        </div>
        <div className="t">Entrega concluída</div>
        <div className="s">Comprovante registrado e enviado</div>
      </div>

      <div className="lj99-resumo">
        <div className="ln"><span><Icon name="camera" /> Foto da entrega</span><b>com GPS e horário</b></div>
        <div className="ln"><span><Icon name="pen" /> Assinatura</span><b>do destinatário</b></div>
        <div className="ln tot"><span>Total pago</span><b>{total != null ? money(total) : "—"}</b></div>
      </div>

      {pedido?.id && <AvaliarEntrega pedidoId={pedido.id} dePapel="estabelecimento" alvo="o entregador" />}
      <div className="c99-pe">
        <button
          className="btn btn-primary"
          onClick={() => {
            reset();
            setPedido(null);
            setView("form");
          }}
        >
          <Icon name="refresh" /> Nova entrega
        </button>
      </div>
      <p className="c99-dica">Foto geolocalizada + assinatura = trilha de auditoria que protege você e o cliente.</p>
    </>
  );
}
