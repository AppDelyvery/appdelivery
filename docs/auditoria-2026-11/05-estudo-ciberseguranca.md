# Estudo de ciberseguranca aplicado ao AppDelyvery · 28/11/2026

Pesquisa feita em 28/11/2026, so leitura e escrita: nao toquei em banco, codigo nem `.env.local`. Base: `00-CONSOLIDADO.md` (8 raizes R1 a R8) e `AGENTS.md`.

Legenda de confianca em cada item:
- **[fonte]**: li a pagina oficial citada nesta pesquisa.
- **[geral]**: pratica conhecida do mercado, que NAO reconfirmei em fonte agora. Tratar como hipotese a validar.
- **[nao confirmei]**: busquei e nao achei, ou as fontes divergem.

Precos em dolar vem das paginas oficiais e mudam. Nao converti para reais. Confirmar na pagina antes de contratar.

---

## Resumo: as 10 recomendacoes de maior impacto

| # | Recomendacao | Fecha qual furo | Custo | Esforco |
|---|---|---|---|---|
| 1 | Dinheiro e estado so por RPC. Tirar as policies `for all`, usar policy por operacao com `with check`, travar colunas imutaveis (saldo, preco, status, entregador_id, aprovado) por trigger e por grant de coluna | R1, R2 | Gratis | G |
| 2 | Ledger de dupla entrada, so de insercao, com saldo derivado, e conciliacao diaria contra o Asaas | R6, R8 (ledger sem lastro) | Gratis | G |
| 3 | Asaas fail-closed: token do webhook obrigatorio e comparado em tempo constante, validar o pagamento na API, idempotencia por `payment.id`, mais o "mecanismo de validacao de saque via webhook" e a whitelist de IP da chave | R6 | Gratis do nosso lado; custo do recurso no Asaas [nao confirmei] | M |
| 4 | Suite de ataque em pgTAP no CI (`supabase test db`) mais Security Advisor (`supabase db advisors`) a cada migration | R1, R3 (regressao) | Gratis | M |
| 5 | Subir o Next para a versao corrigida, ligar Dependabot, `npm audit` e gitleaks no CI | R7 (CVE) | Gratis [geral] | P |
| 6 | Borda: Vercel WAF com rate limit, BotID Basic, Turnstile no Supabase Auth, CSP e headers em `proxy.ts` | R7 | Gratis a baixo; ver secao 2 | M |
| 7 | MFA TOTP obrigatorio para admin, com policy restritiva `aal2` nas tabelas e RPCs `admin_*` | Admin | Gratis (MFA basico incluso em todos os planos) | P |
| 8 | Privacidade do rastreio: token com validade, PII minima, bucket privado com URL assinada, Realtime privado | R7 | Gratis | M |
| 9 | Antifraude de saque: titularidade da chave Pix, saque com atraso para conta nova, limite diario e por velocidade, deteccao de conluio e de GPS falso | Fraude | Gratis (regra propria); Play Integrity gratis ate 10.000 chamadas/dia | M |
| 10 | Operacao: plano Pro do Supabase com backup (PITR opcional), trilha de auditoria, plano de incidente com prazo ANPD de 3 dias uteis, pentest antes do dinheiro real | Operacao | Pro a partir de US$ 25/mes; PITR de 7 dias cerca de US$ 100/mes | M |

Ordem sugerida: 1, 3 e 5 antes de qualquer outra coisa (e o que impede perda de dinheiro e RCE). Depois 4 para travar o que foi corrigido. 2, 9 e 10 antes de ligar o Asaas. 6, 7 e 8 em paralelo.

---

## 1. Arquitetura e banco

### 1.1 O cliente fala com o banco: regras de ouro do RLS
**O que e.** Quando o app chama PostgREST com a anon key, o RLS e a unica barreira. A doc do Supabase manda: policy por operacao (nada de `for all`), `with check` em insert e update, `to authenticated` explicito, nunca `or auth.uid() is null`, e revogar grants padrao de `anon`/`authenticated` que nao forem necessarios. Adicionar policy nao remove grant. [fonte: https://supabase.com/docs/guides/database/postgres/row-level-security]

**Por que importa aqui.** E a raiz R1: as policies `for all` do dono e `pedidos_party_upd` sem `with check` deixam o usuario editar saldo, preco, status e se cadastrar como entregador `aprovado`.

**Como aplicar.**
- Trocar cada `for all` por `select`, `insert`, `update`, `delete` separados.
- `update` com `using` (qual linha) e `with check` (como fica a linha).
- Nao usar `raw_user_meta_data` para autorizar: o usuario edita. Usar `raw_app_meta_data` ou tabela propria. [fonte, mesma pagina]
- O Security Advisor ja acusa `using (true)`, funcao SECURITY DEFINER executavel por anon/authenticated e policy com `user_metadata`. [fonte: https://supabase.com/docs/guides/database/database-advisors]

**Custo:** gratis. **Esforco:** G (ha muitas tabelas).

### 1.2 Colunas imutaveis
**O que e.** Colunas que o cliente nunca pode mudar (saldo, preco_*, status, entregador_id, aprovado, rating, codigo_entrega, webhook_url, asaas_subconta_id). Duas camadas:
1. `revoke update (...)` / grant por coluna so nas colunas permitidas. [geral]
2. Trigger `before update` que rejeita mudanca nessas colunas quando `current_user` nao e o dono da funcao de sistema. [geral]

**Cuidado real.** O proprio projeto ja tem um aprendizado sobre isso: grant por coluna pode quebrar policy alheia (memoria `feedback_grant_por_coluna_quebra_policy_alheia`). Testar com a suite do item 1.4 antes de aplicar.

**Flags de sistema (R2).** `set_config('app.via_registrar','on')` e setavel por qualquer logado, entao nao pode ser prova de que a chamada veio do sistema. Usar `current_user`/`session_user` (dono da funcao) ou uma tabela de contexto que so funcao SECURITY DEFINER escreve. [geral]

**Custo:** gratis. **Esforco:** M.

### 1.3 RPC-only para dinheiro e maquina de estados no banco
**O que e.** Todo movimento de dinheiro e toda transicao de status passam por funcao no banco. O cliente so chama a RPC, nunca da `update` na tabela. A matriz de transicao (quem pode ir de `aceito` para `coletado`, com que evidencia) vive num trigger unico. [geral; a propria Onda 1 do consolidado ja prega isso]

**SECURITY DEFINER seguro** [fonte, pagina de RLS]:
- `set search_path = ''` e nomes totalmente qualificados (`public.tabela`). Hoje cerca de 20 funcoes estao sem `search_path` (R3).
- Nao deixar a funcao em schema exposto sem necessidade.
- `revoke execute ... from public, anon, authenticated` e `grant` so a quem precisa. A Onda 0 ja fez isso para as funcoes de sistema.
- Views com `security_invoker = true` (Postgres 15 ou superior).
- Validar entrada (paradas e espera negativas geraram preco negativo, R5) e estado (disputa so em pedido proprio e ainda aberta).
- Idempotencia: chave unica por operacao para a mesma chamada nao pagar duas vezes.

**Custo:** gratis. **Esforco:** G.

### 1.4 Ledger de dupla entrada e conciliacao
**O que e.** Cada movimento gera duas linhas que somam zero (debito na carteira do lojista, credito na do entregador, na taxa da plataforma e em "a liquidar no Asaas"). Tabela so de insercao (sem update/delete, trigger que bloqueia). O saldo exibido e derivado do ledger (view ou coluna mantida por trigger), nunca editado. [geral; nao achei fonte oficial do Supabase sobre o padrao]

**Por que importa aqui.** R8: em 200 de 202 lojas o saldo nao bate com o ledger (R$ 228.562,89 sem recarga, saldo semeado de teste). Hoje nao ha como provar de onde veio o dinheiro.

**Conciliacao.** Job diario (pg_cron) que compara: soma de recargas confirmadas no ledger contra o extrato do Asaas; soma de saques `pago` contra transferencias `DONE` no Asaas; e a identidade "soma de todas as contas do ledger = 0". Diferenca vira alerta. [geral]

**Custo:** gratis. **Esforco:** G.

### 1.5 Testes de RLS automatizados (pgTAP) e Security Advisor
**O que e.** `supabase test db` roda arquivos SQL pgTAP em `supabase/tests/database/`; a doc recomenda um teste de permitir e negar por tabela, para `anon` e `authenticated`. [fonte: https://supabase.com/docs/guides/database/testing e pagina de RLS]
O Security Advisor roda no Studio (`/advisors/security`), pela CLI (`supabase db advisors`) ou pelo MCP (`get_advisors`). [fonte: https://supabase.com/docs/guides/database/database-advisors]

**Por que importa aqui.** O consolidado ja define "cada prova vira teste em `scripts/audit/ataques/`". Isso funciona hoje com sandbox proprio. Migrar parte para pgTAP deixa o teste rodar em CI sem depender de script ad hoc. As duas coisas podem coexistir.

**Como aplicar.** Um teste por ataque do consolidado (ex.: "authenticated nao consegue `update lojas set saldo`"). Rodar no GitHub Actions a cada PR. Rodar `supabase db advisors` no mesmo job e falhar se aparecer ERROR.

**Custo:** gratis. **Esforco:** M.

### 1.6 Segredos: Vault
**O que e.** Extensao que guarda segredos criptografados no banco; a leitura em texto puro e pela view `vault.decrypted_secrets`, entao quem consulta a view ve o segredo. A chave raiz fica fora do banco. `pg_dump`/`pg_restore` para outro projeto nao leva a chave: segredos copiados ficam ilegiveis. [fonte: https://supabase.com/docs/guides/database/vault]

**Por que importa aqui.** R4 (segredo de push legivel por anon). A Onda 0 moveu para `config_privada`. Vault e o proximo degrau: criptografia em repouso e fora de backup em texto puro.

**Cuidados.** Restringir quem le `vault.decrypted_secrets` (nenhum role de cliente). Documentar o plano de restauracao: sem a chave raiz, segredo some.

**Custo:** gratis. **Esforco:** P/M.

---

## 2. Borda e aplicativo

### 2.1 WAF e rate limit
- **Vercel WAF Rate Limiting:** disponivel em todos os planos; regras por IP ou JA4 (Hobby e Pro); Hobby tem 1 regra por projeto, Pro 40; janela minima de 10 s. Hobby inclui 1.000.000 de requisicoes permitidas; no Pro e por uso. Contadores sao por regiao, entao o limite real pode ser maior que o configurado. Acao `Log` primeiro para observar, depois `429`/`Deny`/`Challenge`. [fonte: https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting]
- **Limitacao importante:** a chave por usuario (user id) so entra via Rate Limiting SDK; por IP e fraco contra atacante com varios IPs e punitivo para entregadores em rede movel compartilhada (CGNAT). [geral]
- **Upstash Ratelimit** (`@upstash/ratelimit`) permite limite por user id, por token de rastreio e por chave de API. Custo vem do Redis: free tier de 256 MB e 500 mil comandos por mes e pay-as-you-go de US$ 0,20 por 100 mil comandos, segundo fontes secundarias que divergem entre si. [nao confirmei em pagina oficial: https://upstash.com/pricing/redis]
- **Atencao ao plano da Vercel:** o plano Hobby e para uso pessoal e nao comercial [geral, termos da Vercel nao relidos agora]. Um produto que cobra R$ 15.000 e vai operar dinheiro pertence ao plano Pro. Confirmar em qual plano esta hoje e o preco do Pro na pagina da Vercel [nao confirmei o valor].

**Por que importa aqui.** R7: nao ha rate limit; RPCs por token (rastreio) sem limite; Mapbox e chamado antes de validar a chave (custo aberto). Prioridade: login, cadastro, convite, `/rastreio/[token]`, criacao de pedido por API, geocodificacao.

**Custo:** gratis (Hobby, 1 regra) a uso no Pro. **Esforco:** M.

### 2.2 Bots: Turnstile, hCaptcha e BotID
- **Supabase Auth aceita hCaptcha e Cloudflare Turnstile.** Liga em Auth > Bot and Abuse Protection, cola a secret, e o front envia `captchaToken` em `signUp`/`signInWithPassword`/reset. Cobre so login, cadastro e redefinicao de senha. [fonte: https://supabase.com/docs/guides/auth/auth-captcha]
- **Turnstile:** plano gratis com desafios ilimitados e ate 20 widgets, segundo a pagina de planos da Cloudflare e o anuncio de GA. [fonte: https://developers.cloudflare.com/turnstile/plans, https://blog.cloudflare.com/turnstile-ga/]
- **Vercel BotID:** captcha invisivel. Nivel **Basic gratis em todos os planos**; **Deep Analysis** (Kasada) no Pro custa US$ 1 por 1.000 chamadas de `checkBotId()`. Serve para rotas de alto valor (cadastro, criar pedido, pedir saque). [fonte: https://vercel.com/docs/botid]

**Por que importa aqui.** O consolidado diz "captcha nao e imposto no Supabase Auth": o front pode ate ter o widget, mas se o servidor nao exige, bot chama a API direto. Ligar no painel do Supabase e o que impoe.

**Recomendacao.** Turnstile no Supabase Auth (gratis, impoe no servidor) mais BotID Basic nas rotas Next sensiveis. Deep Analysis so se aparecer abuso.

**Custo:** gratis. **Esforco:** P/M.

### 2.3 CSP, headers e `proxy.ts`
- Next 16 chama o antigo middleware de `proxy.ts` (funcao `proxy`). Ele serve para gerar nonce de CSP e fazer checagem otimista de sessao (so ler cookie, sem consultar banco). [fonte: https://nextjs.org/docs/app/guides/content-security-policy]
- **CSP com nonce exige renderizacao dinamica** (sem cache de CDN nem ISR; PPR e incompativel). Alternativa sem nonce: CSP em `next.config.js` com `'unsafe-inline'` (mais fraca), ou SRI experimental que preserva geracao estatica. [fonte, mesma pagina]
- **O proxy nao pode ser a unica defesa.** A doc do Next manda concentrar a checagem perto do dado (Data Access Layer, `verifySession()`), tratar Server Actions e Route Handlers como endpoints publicos e nao fazer a checagem so no layout. [fonte: https://nextjs.org/docs/app/guides/authentication]
- Headers minimos: `Content-Security-Policy` (com `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`), `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy` (geolocalizacao so no que precisa). [geral]
- Mapbox, Supabase (HTTP e WebSocket) e push entram no `connect-src`. Testar para nao quebrar mapa nem Realtime.

**Por que importa aqui.** R7: faltam CSP e X-Frame; sem `proxy.ts` a sessao do Supabase nao e renovada. O pacote `@supabase/ssr` renova token no proxy. [geral]

**Custo:** gratis. **Esforco:** M.

### 2.4 Dependencias e CVE do Next
- **Achado importante:** o consolidado diz "corrigir para 16.4.6". Nas buscas de hoje nao achei fonte para 16.4.6. O que achei: RCE critica `GHSA-673q-mjm6-r5xr` (use cache com typed arrays, Cache Components, 16.0.0 a 16.4.0) e RCE em Image Optimization `GHSA-2464-fhr4-w9xw` / CVE-2026-96889 (via sharp/librsvg), ambas corrigidas em **16.4.1** (patch fora de ciclo de 14/10/2026); antes, CVE-2026-94545 (ImageResponse) corrigida em 16.3.6. [fonte: https://thehackernews.com/2026/10/nextjs-ships-out-of-band-patch-for-two.html, https://www.csa.gov.sg/alerts-and-advisories/alerts/al-2026-148/, https://nextjs.org/blog/nextjs-security-update-october-14-2026]
- **Acao:** conferir em https://nextjs.org/blog qual e a versao 16.x mais nova e subir para ela, nao so ate 16.4.1. O numero 16.4.6 fica como [nao confirmei]. Se existirem versoes posteriores com mais avisos, a mais nova vale.
- **Ferramentas:**
  - Dependabot (alertas e PRs de seguranca): gratis [geral].
  - `npm audit` no CI: gratis [geral].
  - Socket.dev (analise de comportamento de pacote, malware em supply chain): preco [nao confirmei]; a pesquisa de hoje nao trouxe a pagina de planos.
  - Snyk: preco [nao confirmei].
- Fixar versoes com lockfile e usar `npm ci` no deploy. [geral]

**Custo:** gratis para o essencial. **Esforco:** P.

### 2.5 Segredos no repositorio, SAST e DAST
- **gitleaks** (open source, pre-commit e CI): gratis [geral, licenca nao reconfirmada].
- **GitHub secret scanning com push protection:** em repositorio privado e produto pago, GitHub Secret Protection a US$ 19 por mes por committer ativo (anuncio de marco/2025; confirmar o valor atual). [fonte: https://github.blog/changelog/2025-03-04-introducing-github-secret-protection-and-github-code-security/]
- **Semgrep Community Edition:** gratis, analise por arquivo (perde achados que cruzam arquivos), sem relatorios; as regras mantidas pela Semgrep tem licenca que restringe uso comercial/SaaS (dentro de casa, ok). [fonte: https://semgrep.dev/products/community-edition/] Fork aberto: Opengrep [fonte secundaria].
- **CodeQL:** gratis para repositorio publico; em privado depende do GitHub Code Security (US$ 30 por committer ativo por mes, mesma fonte acima) [geral].
- **OWASP ZAP** (DAST): gratis, roda contra preview deploy no CI [geral, nao reconfirmado].
- Rotacionar qualquer segredo que ja passou por commit, log ou chat. A Onda 0 ja rotacionou o de push; revisar VAPID e chaves de API de lojistas (guardadas em hash, bom).

**Custo:** gratis com gitleaks + Semgrep CE + ZAP. **Esforco:** P/M.

---

## 3. Fraude no dinheiro

> Esta secao e majoritariamente [geral]: padroes de fraude de marketplace e carteira conhecidos, sem uma fonte unica para citar. As regras de Pix e do Asaas abaixo tem fonte.

### 3.1 Reconciliacao e webhook do Asaas (R6)
- **Autenticacao do webhook:** o Asaas manda o token que voce definiu no header `asaas-access-token` (32 a 255 caracteres, sem espacos, nao pode ser uma API key). Nao assina o corpo; entao o token e o unico mecanismo. Validar antes de processar, comparar em tempo constante, **responder 2xx so depois de gravar** (respostas fora de 2xx geram nova tentativa) e deduplicar pelo `id` do evento. Ignorar campos desconhecidos no payload. [fonte: https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook, https://docs.asaas.com/docs/webhook-para-cobrancas, resumo via Hookdeck: https://hookdeck.com/webhooks/platforms/guide-to-asaas-webhooks-features-and-best-practices]
- **Nao confiar no corpo do webhook.** Ao receber `PAYMENT_RECEIVED`, buscar a cobranca na API do Asaas, conferir valor, `externalReference` e status, e so entao `confirmar_recarga` com `FOR UPDATE` e chave unica por `payment.id`. Fecha o credito em dobro e o ignorar valor pago. [geral, pratica; o consolidado ja pede isso]
- **Quantidade de tentativas, intervalo e quando a fila pausa:** [nao confirmei]. Existe o campo `interrupted` indicando fila interrompida. Monitorar e ter alerta. Ler a pagina oficial de webhooks antes de ligar.
- **Chargeback:** o Asaas tem eventos de chargeback (`PAYMENT_CHARGEBACK_REQUESTED`, `..._DISPUTE`). Pix em si nao tem chargeback de cartao, mas tem o MED (3.4). Tratar estorno e disputa como transicao de estado que reverte lancamentos no ledger. [fonte: pagina de cobrancas acima]

### 3.2 Validacao externa de saque (a melhor trava para o dinheiro do entregador)
**O que e.** O Asaas, ao receber um pedido de transferencia, chama seu endpoint cerca de 5 s depois. Seu sistema compara com a operacao registrada e responde `APPROVED` ou `REFUSED` com `refuseReason`. Tres falhas seguidas ou resposta invalida cancelam a operacao. Cobre `TRANSFER`, `BILL`, `PIX_QR_CODE`, `PIX_REFUND`, `PAYMENT_SPLIT` e outros. Ativa em Integracoes > Mecanismos de seguranca; token no `asaas-access-token` recomendado; subcontas herdam a configuracao. [fonte: https://docs.asaas.com/docs/mecanismo-para-validacao-de-saque-via-webhooks]

**Por que importa aqui.** Mesmo que alguem roube a chave de API ou explore um bug de RPC, a transferencia so sai se o nosso banco reconhecer o saque (existe, valor igual, favorecido igual, dentro do limite, nao duplicado). E a trava que sobrevive a erro nosso. Registrar a operacao antes e logar toda decisao.

**Riscos.** Se o endpoint cair, saque legitimo e cancelado: monitorar e ter alerta. Estorno de split recusado volta para a origem sem webhook de cancelamento. [fonte, mesma pagina]

### 3.3 Whitelist de IP da chave de API do Asaas
Chave so funciona dos IPs cadastrados; outro IP recebe `403`. Limite de 50 enderecos por faixa; exige IP de saida estatico. [fonte: https://docs.asaas.com/docs/whitelist-de-ips]
**Problema real aqui:** funcoes da Vercel normalmente saem por IPs dinamicos. Para usar whitelist e preciso IP de saida fixo (plano/recurso da Vercel ou um proxy proprio) [nao confirmei qual recurso e o custo]. Se nao der, a validacao externa de saque (3.2) e ainda mais importante. Ler tambem a lista de IPs de origem dos webhooks do Asaas na doc oficial para filtrar no WAF [nao confirmei a lista].

### 3.4 Pix, MED e contas laranja
- **MED 2.0** (Resolucao BCB 493 de 28/08/2025) passou a valer em 02/02/2026: permite rastrear o dinheiro por varias contas, nao so a primeira, e visa devolucao em ate 11 dias; ha prazo de adaptacao para instituicoes ate 10/05 segundo uma fonte. Reportagem de setembro/2026 fala de nova mudanca para proteger lojistas e pequenos prestadores; [nao confirmei os detalhes. Ler o texto oficial do BC antes de desenhar a politica de estorno]. [fonte: https://forbes.com.br/forbes-money/2026/02/med-2-0-do-bc-entra-em-vigor-e-permite-bloqueio-de-pix-fraudulento-entenda-regras/, https://www.bcb.gov.br/content/estabilidadefinanceira/pix/MED/MED_2-0_Circuito_Pix-Dia_1.pdf]
- **Efeito para o AppDelyvery:** recarga paga por Pix pode ser contestada depois como golpe. Se o lojista ja gastou o saldo e o entregador ja sacou, a plataforma fica com o prejuizo. Mitigar com: saldo recem-recarregado so liberado para saque do entregador depois de uma janela (retencao), limite de recarga para lojista novo, e saque do entregador com atraso para conta nova.
- **Conta laranja (saque):** exigir que a chave Pix do saque seja do mesmo CPF do entregador verificado (o Asaas devolve o titular na consulta/DICT [nao confirmei o campo]); bloquear chave de terceiro; bloquear mesma chave Pix em duas contas; alerta para troca de chave seguida de saque. [geral]

### 3.5 Padroes de fraude do marketplace
Todos [geral]:
- **Conluio lojista-entregador / entrega falsa:** pedido barato, entrega marcada sem sair do lugar, dividindo o ganho. Sinais: trajeto curto ou nulo, tempo impossivel, mesmo par repetindo muito, pedido criado e aceito no mesmo minuto, foto repetida, codigo de entrega sempre digitado rapido, distancia GPS menor que o minimo. Resposta: pontuacao de risco por par (lojista, entregador), segurar o repasse de pares suspeitos e revisao manual.
- **Codigo de entrega:** o entregador hoje le o `codigo_entrega` (R4). O codigo deve ficar so com o cliente final e a conferencia ocorrer no servidor, com limite de tentativas ja existente (`codigo_tentativas`, hoje editavel pelo cliente, R1).
- **Prova de entrega:** foto com URL arbitraria (R5) deve virar upload autenticado para bucket privado com caminho que contem o id do pedido e do entregador; guardar hash e data/hora do servidor. Foto repetida entre pedidos e sinal de fraude.
- **GPS falso:** no PWA nao ha como confiar no GPS do navegador (extensoes e devtools alteram a posicao). Deteccao no servidor: salto impossivel de velocidade, precisao suspeita sempre igual, posicao sem ruido, ausencia de sensor de movimento. No app nativo planejado: **Play Integrity API** detecta app adulterado, dispositivo nao certificado e emulador, com cota padrao de 10.000 chamadas por dia, alteravel por pedido; nao deve ser o unico controle e sugere-se tiers (permitir, permitir com limites, captcha, negar). No Android a localizacao simulada (`isMock`/`isFromMockProvider`) pode ser lida e enviada junto como sinal [geral]. [fonte: https://developer.android.com/google/play/integrity/overview]
- **Contas multiplas (bonus, taxa zero):** `asaas_subconta_id` editavel zera a taxa (R6). Travar a coluna e comparar CPF/CNPJ e dispositivo entre contas.
- **Limites e velocidade:** limite diario e mensal por entregador, limite de saque por janela, valor maximo de recarga por lojista novo, bloqueio apos N tentativas de saque recusado, saque maior que o saldo disponivel derivado do ledger impossivel por construcao.

### 3.6 Regras de limite sugeridas (a calibrar com dados reais) [geral]
| Controle | Sugestao inicial |
|---|---|
| Saque de entregador novo (primeiros 14 dias) | Atraso de 24 h e teto diario baixo |
| Saque de recarga recente | Segurar valor da recarga por prazo curto (decidir com o MED em maos) |
| Troca de chave Pix | Quarentena de 24 a 72 h antes de novo saque |
| Mesmo CPF/chave em duas contas | Bloqueio automatico e fila de revisao |
| Valor acima do limite | Aprovacao manual do admin com MFA |

---

## 4. Identidade

### 4.1 MFA para admin
- **Supabase Auth:** MFA por TOTP (app autenticador) e **MFA basico e incluso em todos os planos**; o MFA por telefone (SMS/WhatsApp) e add-on pago de US$ 75/mes no primeiro projeto, fora o custo do provedor de mensagens (nao entra no teto de gasto). [fonte: https://supabase.com/docs/guides/auth/auth-mfa; precos via https://supabase.com/pricing]
- **Imposicao no banco:** o JWT leva a claim `aal` (`aal1` ou `aal2`). A doc recomenda policy `as restrictive` exigindo `(select auth.jwt()->>'aal') = 'aal2'`. Aplicar nas tabelas e nas RPCs `admin_*` (hoje ja barram quem nao e admin, o que esta solido). [fonte, mesma pagina de MFA]
- **Passkeys/WebAuthn:** nao confirmei suporte nativo no Supabase Auth hoje [nao confirmei]. Se nao houver, TOTP com 2 fatores cadastrados (backup) resolve para admin.
- **Operador vira admin (R8):** corrigir. Papel nunca vem de `user_metadata`.
- **Aprovacao de entregador por PIN:** o PIN do supervisor foi para `config_privada`; manter, mas a aprovacao deve exigir `aal2` e gerar linha de auditoria.

**Custo:** gratis (TOTP). **Esforco:** P.

### 4.2 Sessao e revogacao
- Token de acesso curto (padrao de 1 h) e refresh token com rotacao [geral]. Em Realtime, permissoes valem ate o JWT expirar, entao JWT curto limita o estrago. [fonte: https://supabase.com/docs/guides/realtime/authorization]
- Acao "sair de todos os dispositivos" (`signOut({ scope: 'global' })`) no suporte, usada em suspeita de roubo de conta [geral].
- Troca de senha, e-mail ou chave Pix: exigir reautenticacao recente, avisar por push e e-mail.
- Convite de equipe com senha `<nome>2026` e devolvida ao client (R7) deve virar magic link/convite com token de uso unico.

### 4.3 Verificacao do entregador
Todos [geral] salvo indicacao. O diferencial do produto e o antecedente, entao o processo precisa ser robusto e demonstravel.
- **Camadas:** (1) CPF e CNH validos e vigentes (consulta em base oficial/birô), (2) prova de vida com biometria facial e comparacao com a foto da CNH, (3) certidao de antecedentes via FlagCheck, Infosimples ou idwall, (4) revalidacao periodica (a cada 6 ou 12 meses) e quando houver ocorrencia.
- **Fornecedores:** precos e SLA de FlagCheck, Infosimples, idwall e de prova de vida [nao confirmei; pedir cotacao]. Ainda ha zero chaves ligadas.
- **Anti-contas emprestadas:** o risco real nao e so cadastro falso, e o verificado emprestar o login para outra pessoa. Mitigar com selfie aleatoria durante o turno (nova prova de vida ao iniciar o expediente), vinculo do dispositivo e alerta para troca de aparelho.
- **Auto-aprovacao (R1):** o insert em `entregadores` ja entra `aprovado`. Status de aprovacao so muda por RPC de admin com `aal2` e auditoria.
- Resultado do antecedente: guardar so o resultado (apto/inapto), o fornecedor e a data, nao a certidao inteira, salvo necessidade; ver secao 5.2.

### 4.4 Protecao contra roubo de conta
- Rate limit e captcha em login (item 2.1 e 2.2); mensagem de erro igual para e-mail inexistente e senha errada.
- Senha: o minimo do Supabase e baixo; configurar tamanho minimo e a checagem de senha vazada, se disponivel no plano [nao confirmei o plano].
- Alerta ao usuario em novo login e em troca de dado critico.
- Phishing/WhatsApp: ver 5.3.

---

## 5. Pessoas que usam

### 5.1 Seguranca do entregador
[geral; nao pesquisei fonte especifica]
- **Botao de panico:** envia posicao e dados do pedido ao admin e a um contato de confianca, sem chamar atencao na tela. Nao substitui 190/192, deve dizer isso.
- **Compartilhar trajeto** com contato do entregador por link com validade.
- **Rotas e horarios:** alerta em coleta ou entrega em endereco sem historico, pedidos de lojista novo com valor alto (golpe de "entrega para quem mandou apagar o rastro"), recusa sem penalidade para corrida que o entregador considerar insegura.
- **Cliente final nao ve** o telefone real do entregador (numero mascarado ou chat 3 pontas, que ja existe e esta anti-spoof).
- **Entregador nao ve** dados alem do necessario (endereco do cliente so apos aceitar, telefone so por chat).
- Politica de ocorrencia: canal para reportar assedio, assalto ou acidente com protocolo e prazo de resposta do admin.

### 5.2 Privacidade do cliente final e LGPD
- **Link de rastreio (R7):** hoje entrega placa, coordenada exata, codigo e o token nunca expira. Recomendacoes [geral]:
  - Token aleatorio longo, com expiracao (ex.: ate a entrega mais algumas horas) e revogavel.
  - Mostrar so primeiro nome e inicial do entregador, foto, veiculo sem placa completa, e posicao aproximada ate o entregador estar perto.
  - Nunca devolver `codigo_entrega` no rastreio publico.
  - `Cache-Control: no-store`, `noindex`, `Referrer-Policy: no-referrer` na pagina.
  - Rate limit por token e por IP (item 2.1).
- **Canal Realtime `pedido:{token}` publico (R7):** a doc do Supabase tem Realtime Authorization: desligar "Allow public access", criar o canal com `private: true` e escrever policies em `realtime.messages` (`realtime.topic()` identifica o canal; `extension` separa broadcast de presence; escrita e leitura separadas). Permissao e checada na entrada do canal e fica em cache ate o JWT expirar. O cliente final sem login precisa de um caminho proprio (ex.: JWT curto emitido pelo servidor com o token de rastreio como claim), e o GPS do entregador so pode ser publicado por quem e o entregador do pedido. Cuidado ao migrar: nao rodar `ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY` (falha com 42501). [fonte: https://supabase.com/docs/guides/realtime/authorization]
- **Bucket `comprovantes` publico (R7):** tornar privado e servir por URL assinada com validade curta; policy de escrita presa ao caminho `{pedido_id}/...` e ao usuario. Bucket publico com listagem e um dos alertas do Security Advisor. [fonte: pagina de advisors]
- **LGPD, pontos de partida:**
  - **Antecedentes criminais:** o art. 5, II lista os dados sensiveis (origem racial, saude, biometria, entre outros) e antecedentes criminais nao aparecem nesse rol. Se contam como sensiveis e questao de interpretacao; o projeto ja trata como sensivel por prudencia (AGENTS.md), o que e a escolha segura. A base legal (art. 7 e 11) precisa de parecer juridico: depende de consentimento especifico ou de outra base aplicavel. [fonte parcial: https://planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709compilado.htm; busca de hoje nao trouxe posicao da ANPD sobre antecedentes, entao [nao confirmei] a posicao oficial]. Os termos e a privacidade hoje sao rascunho (AGENTS.md). Falta advogado.
  - **Biometria facial** (prova de vida) e dado sensivel pelo art. 5, II [fonte: lei, texto acima]: consentimento especifico e destacado, retencao curta e finalidade restrita.
  - **Papeis:** a Impulso/Tulio e controlador? O Asaas e a verificadora sao operadores ou controladores proprios? Definir e documentar (RIPD/DPIA) [geral].
  - **Retencao:** definir prazo para posicao de GPS (so amostra em `rastreios`, bom), fotos de comprovante, certidoes, logs; apagar ou anonimizar depois. Hoje `rastreios` nunca e escrita (R8).
  - **Direitos do titular:** canal e processo para acesso, correcao, eliminacao e portabilidade, com prazo. Um e-mail de encarregado (DPO) visivel nos termos.
  - **Minimizacao:** o cliente final so precisa de nome, endereco e telefone para a entrega; nao guardar mais.
  - **Logs sem PII:** erro 500 nao pode devolver mensagem do Postgres (R7) nem dado pessoal no log.

### 5.3 Anti-phishing e golpe por WhatsApp em nome do app
Todos [geral]:
- Golpe tipico: falso "suporte do AppDelyvery" pede codigo de entrega, senha, ou diz que o Pix da recarga "travou" e pede novo pagamento. Falso cliente pede pagamento fora do app.
- **Contramedidas:**
  - Dominio proprio (`appdelyvery.com.br` esta previsto) com SPF, DKIM e DMARC para o e-mail nao ser falsificado; e dominio parecido registrado para defesa.
  - Dizer no onboarding e no app: "nunca pedimos senha nem codigo; so o cliente final recebe o codigo de entrega".
  - Todo link enviado pelo app usa o mesmo dominio e a mesma marca. Mensagem de WhatsApp oficial vem de numero unico, divulgado dentro do app.
  - Pix de recarga sempre gerado dentro do app; nunca por chave digitada no chat.
  - Aviso na tela de recarga e saque sobre golpes de falsa central.
- Canal de denuncia de golpe dentro do app.

### 5.4 Comunicacao de incidente (LGPD, ANPD)
- **Prazo:** Resolucao CD/ANPD 15/2024: comunicar a ANPD em **3 dias uteis** contados do momento em que o controlador sabe que o incidente afetou dados pessoais e pode gerar risco ou dano relevante; complemento em ate 20 dias uteis; comunicar tambem os titulares em 3 dias uteis; registro do incidente guardado por no minimo 5 anos. Agentes de tratamento de pequeno porte tem os prazos em dobro. Fontes de hoje sao secundarias; ler a Resolucao no Diario Oficial antes de fixar o procedimento. [fonte: https://www.legisweb.com.br/legislacao/?id=458235, https://www.contabeis.com.br/artigos/72514/anpd-exige-notificacao-de-incidentes-de-seguranca-em-3-dias-uteis/]
- **Enquadramento como pequeno porte:** depende de definicao da propria ANPD; [nao confirmei] se o Tulio se enquadra. Nao contar com o prazo em dobro sem validar.
- **Pratica:** modelo de comunicado pronto, lista de contatos (DPO, Eduardo, Tulio, juridico, Asaas, fornecedor de antecedentes), quem decide o que e "risco relevante". Cada incidente vira registro, mesmo os que nao serao comunicados.

---

## 6. Operacao

### 6.1 Logs e trilha de auditoria
[geral]
- Tabela `audit_log` so de insercao (quem, quando, o que, antes/depois, IP, origem), alimentada por trigger em: carteira/ledger, saque, aprovacao de entregador, mudanca de papel, mudanca de preco, `config`, `config_privada`, chaves de API e webhook URL.
- Ninguem do app consegue ler ou editar (sem grant), so admin via RPC com `aal2`.
- Log de acesso a dado sensivel (quem abriu certidao de antecedentes).
- `cron.job_run_details` em 231 MB e 1,47 milhao de linhas (R8): rotina de limpeza antes de virar custo de armazenamento.
- Logs da Vercel e do Supabase retem por tempo limitado conforme o plano [nao confirmei os prazos]; exportar o que for prova.

### 6.2 Alertas
[geral]
- Alertas minimos: webhook do Asaas com falha ou fila `interrupted`; diferenca na conciliacao; saque recusado ou cancelado em serie; pico de login falho; salto no uso do Mapbox; cron parado (`failed`); erro 5xx acima do normal; aprovacao de entregador fora do horario; saldo negativo no ledger.
- Canal unico (e-mail e WhatsApp do Eduardo) com severidade.
- Ferramentas: painel e alertas do proprio Supabase e da Vercel; Sentry ou equivalente para erro de app [custo nao confirmado].

### 6.3 Backup e PITR
- **Backups diarios so no Pro, Team e Enterprise:** retencao de 7 dias no Pro, 14 no Team, 30 no Enterprise. No plano gratis a doc manda exportar com `supabase db dump` e guardar fora. Nao cobrem objetos do Storage (so metadados). [fonte: https://supabase.com/docs/guides/platform/backups]
- **PITR (add-on pago)**: restaura a qualquer segundo, pior caso de perda ~2 min; ao ligar, os backups diarios deixam de ser feitos. Preco da tabela da pagina: 7 dias cerca de US$ 100/mes (US$ 0,137/h), 14 dias cerca de US$ 200/mes, 28 dias cerca de US$ 400/mes. Restaurar substitui o estado atual; a doc recomenda restaurar primeiro em projeto novo. [fonte, mesma pagina]
- **Supabase Pro:** a partir de US$ 25/mes, inclui 100.000 MAU e US$ 10 de credito de computacao. [fonte: https://supabase.com/pricing]
- **Recomendacao:** Pro obrigatorio antes de dinheiro real (backup diario). PITR de 7 dias vale quando houver saldo de verdade; a conta e comparavel ao risco de perder horas de ledger. Backup logico semanal fora da plataforma (dump criptografado) como segunda copia. Testar a restauracao uma vez (backup que nunca foi restaurado nao conta).
- **Network Restrictions:** limita IPs que falam com Postgres e pooler, mas **nao** vale para PostgREST, Auth e Storage (as APIs HTTPS), entao nao protege o caminho que a auditoria atacou. Util para fechar acesso direto ao banco. [fonte: https://supabase.com/docs/guides/platform/network-restrictions; plano exigido [nao confirmei]]

### 6.4 Plano de resposta a incidente
[geral]
1. Conter: revogar chave/segredo, pausar `cobranca_ativa`, pausar saques (flag), desligar rota.
2. Preservar: snapshot do banco, logs, linha do tempo.
3. Avaliar: quais dados e quantas pessoas; cabe comunicar ANPD? (5.4).
4. Erradicar e recuperar: corrigir, rotacionar tudo que pode ter vazado, restaurar.
5. Comunicar: Tulio, usuarios afetados, ANPD, Asaas se envolver dinheiro.
6. Revisar: o que a suite de testes nao pegou; virar teste.
Ter um botao de "pausar dinheiro" (flag unica que bloqueia saque e recarga) pronto antes do dia 1.

### 6.5 Pentest e bug bounty para porte pequeno
[geral; nao pesquisei precos, ver nota]
- **Pentest:** um teste externo e manual do fluxo de dinheiro e acesso (as 8 raizes) apos as Ondas 1 a 3 e antes de ligar o Asaas. Preco de mercado no Brasil: [nao confirmei; pedir cotacao]. Usar o relatorio de auditoria como escopo.
- **Auditoria interna:** o Crivo ja provou os ataques no banco real (sandbox com ROLLBACK). Manter e rodar a cada release.
- **Programa de divulgacao responsavel:** `security.txt` em `/.well-known/security.txt` com e-mail de contato e prazo de resposta. Gratis. Bug bounty pago so depois de estabilizar, porque ate la voce so pagaria por achados que a auditoria ja conhece.
- **OWASP como checklist:** API Security Top 10 (2023) e ASVS para o roteiro do pentest; Mobile Top 10 quando o app nativo existir. [fonte: https://owasp.org/API-Security/ ; lista exata dos 10 itens nao reconferida nesta pesquisa, a pagina redirecionou]

---

## Checklist: antes de ligar o Asaas (dinheiro real)

Marcar so com prova na fonte (leitura da row apos escrever, regra do projeto).

**Banco e acesso**
- [ ] Onda 1 aplicada: sem `for all` em tabela de dinheiro/estado; colunas imutaveis travadas; INSERT em `entregadores` e `estabelecimentos` com guard (R1).
- [ ] Flags de sistema por `current_user`, nao por `set_config` (R2).
- [ ] `anon` e `authenticated` sem `execute` em funcoes de sistema; `search_path` fixo em todas as SECURITY DEFINER (R3).
- [ ] `webhook_url` validada contra rede interna (169.254.x, 10.x, localhost) (R5).
- [ ] Security Advisor sem ERROR; suite de ataque (`scripts/audit/ataques/` e/ou pgTAP) verde no CI.
- [ ] `codigo_entrega` fora do alcance do entregador; `codigo_tentativas` nao editavel.

**Dinheiro**
- [ ] Ledger de dupla entrada ativo; saldo derivado; saldo semeado de teste zerado ou lancado como ajuste de teste (R8).
- [ ] Conciliacao diaria rodando e alertando (recarga, saque, soma zero).
- [ ] `confirmar_recarga` com `FOR UPDATE` e chave unica por `payment.id`; teste de credito em dobro falha.
- [ ] Webhook de cobranca: token obrigatorio (32 a 255 caracteres), comparacao em tempo constante, consulta a API do Asaas, valor e `externalReference` conferidos, 2xx so apos gravar.
- [ ] Webhook de `TRANSFER` e conciliacao de saque (hoje fica `pago` sem webhook).
- [ ] Mecanismo de validacao de saque via webhook ligado e testado em sandbox, com endpoint monitorado.
- [ ] Whitelist de IP da API key, ou decisao documentada de por que nao (IP de saida da Vercel).
- [ ] `asaas_subconta_id` imutavel para o cliente.
- [ ] Limites: saque, recarga, velocidade, chave Pix = CPF do entregador, quarentena de troca de chave.
- [ ] Politica de MED/estorno escrita apos ler o texto oficial do BC.
- [ ] Teste de ponta a ponta no sandbox do Asaas: recarga, pedido, entrega, repasse 80/20, saque, falha, estorno.
- [ ] Chave de API de producao so em variavel de ambiente da Vercel, nunca em chat/commit; rotacao agendada.
- [ ] Botao "pausar dinheiro" (flag unica) testado.

**Aplicacao e borda**
- [ ] Next atualizado para a versao 16.x corrigida mais nova (conferir o blog do Next; 16.4.6 do consolidado nao foi confirmado).
- [ ] Turnstile ou hCaptcha imposto no Supabase Auth.
- [ ] Rate limit em login, cadastro, convite, rastreio, criar pedido por API e geocodificacao.
- [ ] CSP e headers em producao sem quebrar mapa e Realtime; `proxy.ts` renovando sessao; checagem perto do dado (DAL).
- [ ] Erros 500 genericos (sem mensagem do Postgres).
- [ ] Bucket `comprovantes` privado com URL assinada; Realtime privado; rastreio com token expiravel e PII minima.
- [ ] Convite de equipe por link de uso unico (sem senha `<nome>2026`).
- [ ] gitleaks e Dependabot ativos; nenhum segredo no historico.

**Identidade**
- [ ] MFA TOTP obrigatorio para admin com policy restritiva `aal2`.
- [ ] `operador` nao vira `admin` (R8); `definir_operador` corrigida.
- [ ] Verificacao de entregador real (CNH, prova de vida, antecedentes) ligada, nao simulada.

**Operacao e juridico**
- [ ] Supabase no plano Pro (backup diario) e restauracao testada; decisao sobre PITR.
- [ ] Trilha de auditoria gravando; alertas ativos; limpeza de `cron.job_run_details`.
- [ ] Bug da 0057 corrigido; regra de 1 corrida ativa por vez; aceite exige online e GPS (R8).
- [ ] Termos e politica de privacidade revisados por advogado; base legal do antecedente e da biometria definidas; DPO/encarregado e canal de titular.
- [ ] Plano de incidente com modelo de comunicado a ANPD (3 dias uteis) e contatos.
- [ ] Pentest externo feito nas areas de dinheiro e acesso, ou aceite formal do risco pelo Tulio.
- [ ] Dominio proprio com SPF, DKIM e DMARC; aviso anti-golpe no app.

---

## O que comunicar ao Tulio (linguagem de dono)

**Onde estamos.** A auditoria achou furos serios, mas o app ainda nao movimenta dinheiro de verdade, entao ninguem perdeu nada. Ja fechamos a parte mais urgente (as portas que davam para forjar uma recarga e roubar a chave de notificacao). O resto esta num plano em 3 etapas.

**O que significa.** Do jeito que o app estava, um lojista esperto poderia dar saldo para si mesmo, e um entregador poderia se aprovar sozinho ou marcar entrega sem entregar. Era como deixar o caixa aberto: no dia que o dinheiro entrar, vira prejuizo. Por isso nao ligamos o pagamento antes de fechar.

**O que vamos fazer, em ordem.**
1. Fechar a edicao direta de saldo, preco e status (o app so mexe em dinheiro por funcoes controladas).
2. Atualizar o sistema com a correcao de seguranca de um defeito grave que ja e publico.
3. Proteger o rastreio: o cliente ve so o necessario e o link vence depois da entrega.
4. Colocar travas no pagamento: o Asaas so libera um saque se o nosso sistema confirmar; conferencia diaria entre o que o app diz e o que o banco diz.
5. Exigir verificacao em duas etapas para quem administra.
6. Backup e plano para o dia em que algo der errado.

**O que isso custa.** A maior parte e trabalho, nao assinatura. Cobrar do cliente e decidir juntos: o plano pago do banco de dados (Supabase Pro, a partir de US$ 25 por mes) para ter backup; uma copia que permite voltar ao segundo exato (cerca de US$ 100 por mes, e so vale quando houver dinheiro de verdade); o plano pago da hospedagem (Vercel) se ainda estiver no gratuito, que nao e feito para uso comercial; consulta de antecedentes e prova de vida de entregador (cotacao com FlagCheck, Infosimples e idwall, valores ainda nao levantados); e um teste de invasao externo antes de abrir o dinheiro (cotacao pendente).

**O que o Tulio precisa decidir ou fazer.**
- Contratar a verificacao de antecedentes no CNPJ dele. Sem isso o diferencial do app ainda nao existe na pratica.
- Contratar um advogado para os termos e a privacidade. O dado de antecedente criminal e delicado e precisa de base legal escrita.
- Definir o limite de saque e a regra de atraso para entregador novo (e o que o negocio aguenta de risco).
- Escolher quem recebe o aviso quando algo estranho acontecer, e quem fala com os clientes.

**O que dizer ao cliente final e ao entregador (quando abrir).** O app nunca pede senha nem codigo por mensagem. Entregador e verificado e tem botao de ajuda. O cliente ve a entrega, mas nao os dados do entregador, e o link some depois.

**Se houver vazamento.** A lei da prazo curto: a Autoridade Nacional de Protecao de Dados (ANPD) precisa ser avisada em 3 dias uteis quando houver risco relevante a quem usa o app. Por isso o plano de resposta ja precisa existir antes de abrir.

**Data para ligar o Asaas.** So quando o checklist acima estiver marcado com prova. Pressa aqui custa dinheiro do proprio Tulio.

---

## Lacunas desta pesquisa (nao confirmadas em fonte)
- Versao 16.4.6 do Next: nao achei; achei 16.4.1 (RCEs de 14/10/2026) e 16.3.6. Conferir a mais nova.
- Preco do plano Pro da Vercel e se ha IP de saida fixo e seu custo.
- Limites do Auth do Supabase (rate limits por hora) e plano exigido para Network Restrictions.
- Suporte a passkeys/WebAuthn no Supabase Auth.
- Retentativas, intervalo e regra de pausa de fila do webhook do Asaas; lista de IPs de origem do webhook; custo do mecanismo de validacao de saque; campo de titular da chave Pix na API.
- Precos de FlagCheck, Infosimples, idwall, prova de vida, Socket, Snyk, Sentry, pentest e Upstash (so fonte secundaria).
- Detalhes das mudancas do Pix de setembro/2026 e do MED 2.0 (so noticias).
- Posicao da ANPD sobre antecedentes criminais e enquadramento de pequeno porte.
- Lista exata do OWASP API Security Top 10 2023 (pagina redirecionou).
- Fraude, seguranca do entregador, ledger, WAF por usuario, Play Integrity e todos os itens marcados [geral]: pratica conhecida, nao fonte lida agora.
