# Auditoria pesada do backend · AppDelyvery · 28/11/2026

Feita na retomada do projeto. Quatro frentes do Crivo trabalharam em paralelo. Toda prova rodou no banco de produção como o usuário atacante, pelo `scripts/audit/sandbox.mjs`, que sempre faz ROLLBACK. Conferido depois: nenhum dado mudou (0 recargas, 0 saques, 9 pedidos, fila `net` vazia, 7 push_subscriptions intactas).

| Frente | Arquivo | Crítico | Alto | Médio | Baixo |
|---|---|---|---|---|---|
| Dinheiro | `01-dinheiro.md` | 4 | 5 | 5 | 2 |
| Acesso / RLS | `02-acesso-rls.md` | 3 | 3 | 10 | 5 |
| Estados, despacho, jobs | `03-estados-despacho-jobs.md` | 4 | 5 | 5 | 3 |
| Server Next | `04-server-next.md` | 5 | 5 | 10 | 5 |

São 79 registros com muita sobreposição, porque várias frentes acharam o mesmo furo por caminhos diferentes. Eles se resumem a 8 raízes.

## Contexto de risco hoje
- Não há dinheiro real em jogo: `ASAAS_API_KEY` não existe em produção e a base é de teste. Os furos de saldo ainda não tiram dinheiro de ninguém. Viram fraude no dia em que o Asaas for ligado.
- Os riscos que valem hoje, sem Asaas, são: SSRF pelo banco (R3), segredo de push e chaves de push expostos (R4), CVE crítica do Next (R7) e PII no rastreio público (R7).

## As 8 raízes

**R1 · O cliente escreve direto em tabela de dinheiro e de estado.** As policies `for all` do dono (0002/0042) e `pedidos_party_upd` sem WITH CHECK deixam o usuário dar UPDATE em `saldo`, `saldo_carteira`, `preco_*`, `status`, `entregador_id`, `ativo`, `rating`, `codigo_entrega`/`codigo_tentativas`, `abandonos`, `vehicle_type` e `webhook_url`. O INSERT em `entregadores` não tem guard, então o próprio usuário se cadastra já `aprovado`.
→ DIN-02/03/05/06/08, SRV-03/04, EST-02/03/06/07, ACE-01/03/06/07.

**R2 · As flags de "sistema" são setáveis pelo usuário.** Qualquer logado roda `set_config('app.via_registrar','on')` e `set_config('app.sys_entregador','on')`. Com isso marca `entregue` sem comprovante (e é pago) ou se reaprova.
→ EST-01, EST-03.

**R3 · Funções SECURITY DEFINER e `net.*` abertas a PUBLIC.** Estão expostas `confirmar_recarga` (recarga forjada: +R$ 100.000), `reservar_saque`/`finalizar_saque` (estorno de saque pago), `ofertar_proximo`/`processar_ofertas`/`liberar_aceites_travados`, `detectar_pedidos_em_risco`, `notificar_evento`, `find_entregadores_proximos` (localização de entregador para anon) e `net.http_get/post` mais `net._http_response`, que dão SSRF com leitura da resposta para anon. Cerca de 20 funções não têm `search_path`.
→ DIN-01/07/16, SRV-01/06/24, EST-04/10/16, ACE-02/15/16/17/18.

**R4 · Segredos legíveis.** `config_read using(true)` entrega o `push_dispatch_secret` ao anon. Com ele dá para ler e apagar as assinaturas de push de qualquer usuário e disparar push. O membro comum lê o `webhook_secret` da loja, e o entregador lê o `codigo_entrega`.
→ SRV-07, EST-05, ACE-05/09.

**R5 · RPCs sem validação de entrada nem de estado.** Paradas e espera negativas geram preço negativo e crédito (−R$ 2.984,50). A mesma disputa reembolsa várias vezes. Dá para abrir disputa em pedido de outro já com status `resolvida`. O webhook aceita URL interna (169.254.169.254) e o HMAC não assina o body. A foto aceita URL arbitrária. As RPCs por token não têm rate limit nem limite de tamanho.
→ DIN-04/11, SRV-05, EST-14, ACE-08/11/20.

**R6 · Fluxo Asaas não está fail-closed.** O webhook aceita tudo em produção (token não configurado, comparação com `!==`, responde sempre 200, ignora o valor pago e o `externalReference`). `confirmar_recarga` não tem lock, o que permite crédito em dobro. O saque fica 'pago' sem webhook de TRANSFER e sem conciliação. A cobrança é criada antes da recarga. `asaas_subconta_id` é editável e zera a taxa.
→ SRV-02/19/20/21/22, DIN-09/10/12.

**R7 · Server e infraestrutura.**
- Next 16.2.7 tem CVE crítica de RCE; a correção é 16.4.6.
- O convite de equipe usa senha `<nome>2026` e devolve a senha ao client.
- O captcha não é imposto no Supabase Auth.
- Faltam CSP e X-Frame, e não há `proxy.ts` (a sessão não é renovada).
- Erros 500 vazam a mensagem do Postgres.
- Não há rate limit, e o Mapbox é chamado antes de validar a chave.
- O bucket `comprovantes` é público e aceita escrita em qualquer caminho.
- O Realtime `pedido:{token}` é público, então dá para escutar e injetar GPS.
- O rastreio público entrega placa, coordenada exata e código, com token que nunca expira.

→ SRV-09/10/11/12/13/14/15/17/18, ACE-12/13/14.

**R8 · Operação e dados.**
- **Ledger sem lastro:** em 200 de 202 lojas o saldo não bate com o ledger, somando R$ 228.562,89 sem recarga (saldo semeado de teste).
- **Bug da 0057:** `por='sistema'` viola o CHECK; se o SLA for ligado, o cron de risco para.
- **Aceite sem regra:** entregador offline e sem GPS consegue aceitar, e a regra de 1 ativo por vez não é garantida.
- **`operador` vira `admin`.**
- **`definir_operador` está quebrada** (42804).
- **`estab_do_usuario` pega a loja errada** para quem é dono de uma e membro de outra.
- **`cron.job_run_details` está em 231 MB** (1,47 milhão de linhas).
- **Pendências menores:** `rastreios` nunca é escrita, o cron `processar-ofertas` não está versionado e o lint tem 57 problemas.

→ DIN-13/14, EST-08/09/12/13/15/17, ACE-04/10/19, SRV-25.

## Andamento
- **28/11 · Onda 0 APLICADA** (OK do Eduardo; o produto é do Tulio).
  - Migration `0071_onda0_contencao.sql`.
  - Regressão em `scripts/audit/ataques/onda0.mjs`: 25 de 25 no banco real. Prova também pela API pública com a anon key.
  - Os crons seguem `succeeded`.
  - O segredo de push foi rotacionado.
  - Segredos e PIN foram para `config_privada`.
  - `finalizar_saque`, `confirmar_recarga` e o registro de recarga agora são só do servidor (service_role).
- **Correção do EST-04:** `net.*` não é alcançável pela API, porque o PostgREST só expõe `public` e `graphql_public` (PGRST106). O SSRF real fica no `salvar_webhook` (Onda 1). Também não dá para revogar o PUBLIC de `net.*` como `postgres`, porque o grant é do `supabase_admin`.

- **28/11 · Onda 1 APLICADA** (migration `0072_onda1_blindagem.sql`, regressão `scripts/audit/ataques/onda1.mjs`).
  - Pré-voo 62/62 com a migration. Controle no banco sem ela: 32 ataques abertos. Depois de aplicar: 62/62 no banco real e Onda 0 segue 25/25. Crons `succeeded`.
  - "É sistema" agora = `current_user` (dono da função), não GUC: `app.via_registrar`, `sys_entregador` e `set_subconta` viraram inofensivas.
  - Pedido: client não faz mais UPDATE (só RPC/admin). INSERT tem status/entregador/código forçados, preço recalculado no banco (extras 0..5/0..60, distância nunca abaixo da linha reta). Matriz de status só de avanço; entregue e cancelado são terminais (fim do replay, do estorno de entregue e do rascunho sem cobrança). Crédito do entregador idempotente por pedido. `codigo_entrega` e `codigo_tentativas` fora do SELECT do client.
  - Entregador e loja: cadastro nasce zerado; UPDATE direto só deixa `cadastro → em_verificacao`; loja só o admin edita direto.
  - Disputa: só parte do pedido, nasce aberta sem reembolso, 1 aberta por pedido, texto até 2000; reembolso até o líquido pago. Avaliação por token só em entregue e uma vez. Webhook só `https://` com domínio público.
  - **Atenção para o futuro:** SELECT em `pedidos` é por coluna; coluna nova precisa de GRANT.
  - Ficaram para depois: foto do comprovante restrita ao storage próprio (Onda 2, junto do bucket privado). A resposta de `criar_pedido_via_api` devolve o preço calculado antes do trigger, que só diverge se a integração mandar dados inválidos. Itens 2 (ledger) e 9 (antifraude de saque) do estudo vão para a Onda 3; o 7 (MFA do admin), para a Onda 2.

- **28-29/11 · Onda 2 NO AR** (7 commits com push e deploy `success`, cada um provado no site publicado).
  - `efc965d` Next 16.4.6 (CVE de RCE) + E2E do fluxo real pela API pública (`scripts/audit/e2e-fluxo.mjs`).
  - `1ba351d` Headers (CSP frame-ancestors, HSTS, X-Frame), `proxy.ts` renova a sessão, erro 500 sem mensagem do Postgres.
  - `a42c458` **0073** bucket `comprovantes` privado, escrita só no caminho do próprio entregador, admin lê por URL assinada.
  - `fcf0ec1` **0074** rastreio público mínimo: placa, GPS e código só em andamento; foto e assinatura nunca; link expira 48 h após o fim (`onda2-rastreio.mjs` 6/6).
  - `0dc5f16` **0075** GPS ao vivo em canal privado com Realtime Authorization: só quem tem o link do pedido em andamento escuta, só o entregador do pedido emite.
  - `3918dba` **0076** verificação em 2 etapas (TOTP) do admin: quem ativou só vale como admin com sessão `aal2`, em toda policy/RPC. Telas `/admin/seguranca` e `/verificar` (`mfa-admin.mjs` 11/11). Hoje é opcional; obrigatória é decisão do Eduardo.
  - `6c8750f` **0077** limite de requisições no banco (`rl_consumir`, janela de 60 s): rastreio e leitura do chat 120/min por link, mensagem 10, avaliação e disputa 5; API por chave (cotação 60, pedido 30, status 120) e payload acima de 16 KB recusado. Rotas `/api/v1` checam a chave antes do Mapbox (`onda2-ratelimit.mjs` 10/10; controle sem a 0077: 5 abertos).
  - Ficaram para depois, dependem do Eduardo: captcha imposto no Supabase Auth (painel), convite de equipe por magic link (precisa da `SUPABASE_SERVICE_ROLE_KEY`). Limite de login é o nativo do Supabase Auth (não conferido no painel).

## Plano de correção

**Onda 0 · contenção, sem tocar em código de app.** São 3 migrations pequenas, todas reversíveis:
1. `revoke execute` de `net.*` para anon/authenticated, e revoke de PUBLIC nas SECURITY DEFINER de sistema: confirmar_recarga, reservar/finalizar_saque, ofertar_proximo, processar_ofertas, liberar_aceites_travados, detectar_pedidos_em_risco, recalcular_ratings, notificar_evento, find_entregadores_proximos.
2. Esconder `push_dispatch_secret`/`pin_supervisor` da `config` (view pública só com preços) e **rotacionar o segredo**.
3. Fechar a escrita em `recargas` pelo client.

Antes de aplicar, conferir quais dessas funções o front chama direto (`lib/*`), para não quebrar fluxo.

**Onda 1 · blindagem (R1, R2, R5) mais a suíte de ataque.**
- Trocar as policies `for all` por UPDATE de colunas permitidas, ou por RPC.
- Guard de INSERT em `entregadores`/`estabelecimentos`.
- Uma matriz de transição de status única no trigger.
- Cobrança e estorno na transição, não no INSERT.
- Flags de sistema baseadas em `current_user` (dono da função), não em GUC.
- Clamp e validação nas RPCs.
- Idempotência na disputa.
- `codigo_entrega` fora do alcance do entregador.

Cada prova desta auditoria vira um teste em `scripts/audit/ataques/`. Ele roda no sandbox e precisa FALHAR depois da correção. É a regressão permanente: a suíte é o critério de pronto.

**Onda 2 · server e infraestrutura (R7).**
- Atualizar o Next para 16.4.6.
- Convite por magic link.
- Captcha imposto no Supabase Auth.
- Headers de segurança e `proxy.ts`.
- Erros genéricos e rate limit.
- Bucket privado com URL assinada.
- Realtime com canal privado e autorização.
- Rastreio público com PII mínima e token com validade.

**Onda 3 · antes de ligar o Asaas (R6, R8).**
- Webhook fail-closed: token obrigatório, comparação timing-safe, validação do pagamento na API do Asaas, idempotência por `payment.id` e `FOR UPDATE`.
- Webhook de TRANSFER e conciliação de saque.
- Zerar ou lançar o saldo semeado.
- Corrigir a 0057, o aceite e o operador.
- Rotina de limpeza do `cron.job_run_details`.
- Versionar o cron de ofertas.

## O que está sólido (não mexer)
- O isolamento de leitura entre lojistas e entre entregadores.
- O anon não lê nenhuma tabela sensível.
- Chat anti-spoof.
- O guard de role para papéis comuns.
- As RPCs `admin_*` barram quem não é admin.
- A chave de API é guardada em hash e tem escopo por loja.
- Nenhum segredo em `NEXT_PUBLIC_*`.
- `tsc` limpo.
- 78 de 79 funções vivas batem com as migrations.
