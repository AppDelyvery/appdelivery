"use client";

import { useEffect, useState } from "react";
import BotaoSuporte from "../BotaoSuporte";
import ChatBox from "../Chat";
import { Icon } from "../Icons";
import MapaAoVivo from "../MapaAoVivo";
import { useChatPublico } from "@/lib/chat";
import { usePosicaoAoVivo } from "@/lib/realtime";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import { STEPS, STATUS_STEP } from "@/lib/rota";
import { useSim } from "../useSim";

type Info = {
  status: string;
  entregador_nome: string | null;
  entregador_veiculo: string | null;
  entregador_placa: string | null;
  entregador_rating: number | null;
  entregador_verificado: boolean | null;
  codigo_entrega: string | null;
  entregue_at: string | null;
  comprovante_foto: string | null;
  comprovante_assinatura: string | null;
  coleta_lat: number | null;
  coleta_lng: number | null;
  entrega_lat: number | null;
  entrega_lng: number | null;
};

const VEIC: Record<string, string> = { moto: "Moto", carro: "Carro", van: "Van" };
function iniciais(nome: string) {
  const p = nome.trim().split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] ?? "") + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase() || "?";
}

// Cliente final acompanha a entrega pelo link — sem login, só leitura.
// Status e entregador vêm do banco real (get_rastreio_publico, poll 6s); a posição
// no mapa vem do GPS ao vivo (Realtime) com fallback de simulação visual.
export default function RastreioPublico({ token }: { token: string }) {
  const { frac, running, eta, start, setRouteMeta } = useSim();
  const chat = useChatPublico(token);
  const posReal = usePosicaoAoVivo(token);
  const [info, setInfo] = useState<Info | null>(null);
  const [nota, setNota] = useState(0);
  const [hov, setHov] = useState(0);
  const [comAv, setComAv] = useState("");
  const [avaliando, setAvaliando] = useState(false);
  const [avaliado, setAvaliado] = useState(false);
  // link encerrado: corrida terminou há mais de 48 h (0074) ou token não existe
  const [encerrado, setEncerrado] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => start(), 900);
    return () => clearTimeout(t);
  }, [start]);

  useEffect(() => {
    let ativo = true;
    const sb = getBrowserSupabase();
    if (!sb) return;
    const buscar = async () => {
      const { data, error } = await sb.rpc("get_rastreio_publico", { p_token: token });
      const row = (data as Info[] | null)?.[0];
      if (!ativo) return;
      if (row) { setInfo(row); setEncerrado(false); }
      else if (!error) setEncerrado(true);
    };
    buscar();
    const id = setInterval(buscar, 6000);
    return () => {
      ativo = false;
      clearInterval(id);
    };
  }, [token]);

  const temEntregador = !!info?.entregador_nome;
  const done = info?.status === "entregue";
  const cancelado = info?.status === "cancelado";
  const stepIdx = done ? 4 : info ? STATUS_STEP[info.status] ?? -1 : -1;
  const codigo = info?.codigo_entrega ?? null;
  // rota REAL do pedido (coleta→entrega) — fim da rota fixa de demo no rastreio
  const coleta = info?.coleta_lat != null && info?.coleta_lng != null ? { lat: info.coleta_lat, lng: info.coleta_lng } : null;
  const entrega = info?.entrega_lat != null && info?.entrega_lng != null ? { lat: info.entrega_lat, lng: info.entrega_lng } : null;
  const titulo = cancelado
    ? "Entrega cancelada"
    : done
    ? "Sua encomenda foi entregue"
    : temEntregador
    ? "Sua encomenda está a caminho"
    : "Procurando um entregador";

  async function avaliar() {
    setAvaliando(true);
    const sb = getBrowserSupabase();
    if (sb) {
      const { data } = await sb.rpc("avaliar_por_token", { p_token: token, p_nota: nota, p_comentario: comAv });
      if (String(data) === "ok") setAvaliado(true);
    }
    setAvaliando(false);
  }

  // Só o que get_rastreio_publico devolve aparece aqui. "Verificado" vem do booleano
  // entregador_verificado; nenhum detalhe de antecedentes é mostrado ao cliente final.
  const verificado = info?.entregador_verificado === true;
  const quando = info?.entregue_at
    ? new Date(info.entregue_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    : null;

  const topo = (
    <div className="lj99-topo rs99-topo">
      <span className="i"><Icon name="moto" /></span>
      <div className="tx">
        <div className="rs99-nm"><b>APP</b>DELYVERY</div>
        <div className="s">Acompanhe sua entrega</div>
      </div>
      <span className="rs99-tk"><Icon name="pin" /> #{token.slice(0, 6)}</span>
    </div>
  );

  if (encerrado)
    return (
      <div className="rs99-tela">
        <div className="rs99-vazio">
          <span className="i"><Icon name="pin" /></span>
          <h2>Este link de acompanhamento foi encerrado</h2>
          <p>O rastreio fica disponível durante a entrega e até 48 horas depois. Para qualquer dúvida, fale com a loja que enviou o pedido.</p>
        </div>
      </div>
    );

  return (
    <div className="rs99-tela">
      <div className="content rs99">
        {topo}
        <div className="panel lj99 rs99-panel">
          <div className="emap-grab so-cel" />
          <div className="c99-quem">
            <span className={`c99-av rs99-st${cancelado ? " cancel" : done ? " ok" : ""}`}>
              <Icon name={cancelado ? "x" : done ? "check" : temEntregador ? "moto" : "refresh"} />
            </span>
            <div className="who">
              <h2 style={{ margin: 0 }}>{titulo}</h2>
            </div>
          </div>

          <div className="rs99-blk">
            {temEntregador ? (
              <>
                <div className="c99-quem lj99-quem">
                  <span className="c99-av lj99-av">{iniciais(info!.entregador_nome!)}{!done && <i />}</span>
                  <div className="who">
                    <div className="n">{info!.entregador_nome}</div>
                    <div className="r">
                      {VEIC[info!.entregador_veiculo ?? ""] ?? "Veículo"}
                      {info!.entregador_placa ? ` · ${info!.entregador_placa}` : ""}
                      {info!.entregador_rating != null && (
                        <> · <Icon name="star" /> {Number(info!.entregador_rating).toFixed(1).replace(".", ",")}</>
                      )}
                    </div>
                  </div>
                </div>
                {verificado && (
                  <div className="trust-banner lj99-ok" style={{ marginTop: 10, marginBottom: 0 }}>
                    <Icon name="shield" />
                    <div>Entregador <b>verificado pela APPDELYVERY</b>. Você acompanha em tempo real.</div>
                  </div>
                )}
              </>
            ) : (
              <div className="c99-quem">
                <span className={`c99-av${cancelado ? "" : " girando"}`}><Icon name={cancelado ? "x" : "spinner"} /></span>
                <div className="who">
                  <div className="n">{cancelado ? "Entrega cancelada" : "Procurando entregador"}</div>
                  <div className="r">{cancelado ? "Este pedido foi cancelado." : "Assim que um entregador verificado aceitar, ele aparece aqui."}</div>
                </div>
              </div>
            )}
          </div>

          {codigo && temEntregador && !done && (
            <div className="rs99-cod">
              <div className="l">Código de entrega</div>
              <div className="c">{codigo}</div>
              <p>Informe ao entregador na hora de receber. Sem o código, ele não fecha a entrega.</p>
            </div>
          )}

          {temEntregador && !done && (
            <div className="rs99-blk">
              <h4><Icon name="clock" /> Chega em</h4>
              <div className="c99-etas" style={{ marginTop: 0 }}>
                <div><b>{eta.min}</b><span>minutos</span></div>
                <div><b>{eta.km.replace(".", ",")}</b><span>km restantes</span></div>
              </div>
              <p className="rs99-hint">Estimativa pela rota.</p>
            </div>
          )}

          {done && temEntregador && (
            <div className="rs99-blk">
              {avaliado ? (
                <p className="rs99-obg"><Icon name="checkThin" /> Obrigado por avaliar!</p>
              ) : (
                <>
                  <h4 style={{ justifyContent: "center" }}>Como foi a entrega?</h4>
                  <div className="rs99-estrelas">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button key={n} type="button" onClick={() => setNota(n)} onMouseEnter={() => setHov(n)} onMouseLeave={() => setHov(0)} aria-label={`${n} estrela(s)`}>
                        <svg width={34} height={34} viewBox="0 0 24 24" fill={(hov || nota) >= n ? "#f59e0b" : "var(--line-2)"} aria-hidden><polygon points="12 2 15 9 22 9.3 16.5 14 18.5 21 12 17 5.5 21 7.5 14 2 9.3 9 9" /></svg>
                      </button>
                    ))}
                  </div>
                  <textarea className="input" rows={2} value={comAv} onChange={(e) => setComAv(e.target.value)} placeholder="Comentário (opcional)" />
                  <button className="btn btn-primary lj99-cta" disabled={avaliando || nota < 1} onClick={avaliar}>
                    <Icon name={avaliando ? "spinner" : "star"} /> {avaliando ? "Enviando…" : "Avaliar entregador"}
                  </button>
                </>
              )}
            </div>
          )}

          {done && info?.comprovante_foto && (
            <div className="rs99-blk">
              <h4><Icon name="camera" /> Comprovante de entrega</h4>
              <img src={info.comprovante_foto} alt="Foto da entrega" className="rs99-foto" />
              {info.comprovante_assinatura && (
                <img src={info.comprovante_assinatura} alt="Assinatura do recebedor" className="rs99-foto ass" />
              )}
              <p className="rs99-hint">Foto registrada na entrega{quando ? ` em ${quando}` : ""}.</p>
            </div>
          )}

          {!cancelado && (
            <div className="rs99-blk">
              <h4><Icon name="list" /> Status</h4>
              <div className="lj99-timeline" style={{ marginTop: 0 }}>
                {STEPS.map((st, i) => {
                  const cls = i < stepIdx ? "done" : i === stepIdx ? (done ? "done" : "active") : "pending";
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
            </div>
          )}

          <div className="rs99-blk">
            <ChatBox msgs={chat.msgs} enviar={chat.enviar} meuPapel="cliente_final" titulo="Fale com o entregador" />
          </div>

          <div className="rs99-blk">
            <BotaoSuporte
              onEnviar={async (t, d) => {
                const sb = getBrowserSupabase();
                if (!sb) return "sem-backend";
                const { data } = await sb.rpc("abrir_disputa_rastreio", { p_token: token, p_tipo: t, p_descricao: d });
                return data === "ok" ? "ok" : String(data);
              }}
            />
            <p className="rs99-hint">Você está acompanhando como cliente final. Link seguro, sem login, válido só para esta entrega.</p>
          </div>
        </div>

        <MapaAoVivo
          frac={frac}
          running={running && temEntregador}
          done={done}
          eta={eta}
          onRouteMeta={setRouteMeta}
          idleLabel={temEntregador ? "Localizando entregador…" : "Aguardando um entregador aceitar…"}
          posicaoReal={posReal}
          origem={coleta}
          destino={entrega}
        />
      </div>
    </div>
  );
}
