"use client";

import { useEffect, useState } from "react";
import { getBrowserSupabase } from "@/lib/supabase/browser";

// Código de entrega pra loja (padrão de mercado: o remetente vê o código e repassa pra quem recebe).
// A coluna está fechada pro client desde a 0072; quem devolve é a RPC codigo_entrega_loja (0080),
// que só responde a membro do estabelecimento do pedido e só com a corrida em andamento.
const EM_ANDAMENTO = ["aceito", "a_caminho_coleta", "coletado", "a_caminho_entrega"];

export default function CodigoEntregaLoja({ pedidoId, status, compacto }: { pedidoId: string; status: string; compacto?: boolean }) {
  const ativo = EM_ANDAMENTO.includes(status);
  const [codigo, setCodigo] = useState<{ id: string; v: string } | null>(null);
  // saiu de andamento (entregue, cancelado, voltou a buscar) ou trocou de pedido → limpa o código
  if (codigo && (!ativo || codigo.id !== pedidoId)) setCodigo(null);

  useEffect(() => {
    if (!ativo || codigo?.id === pedidoId) return;
    let vivo = true;
    const sb = getBrowserSupabase();
    if (!sb) return;
    sb.rpc("codigo_entrega_loja", { p_pedido_id: pedidoId }).then(({ data }) => {
      if (vivo && typeof data === "string" && data) setCodigo({ id: pedidoId, v: data });
    });
    return () => { vivo = false; };
  }, [ativo, pedidoId, codigo?.id]);

  if (!ativo || codigo?.id !== pedidoId) return null;
  return (
    <div className={`rs99-cod${compacto ? " ea99-cod" : ""}`}>
      <div className="l">Código de entrega</div>
      <div className="c">{codigo.v}</div>
      <p>Passe para quem vai receber. Sem o código, o entregador não fecha a entrega.</p>
    </div>
  );
}
