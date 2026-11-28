# 04 · Camada server do Next (AppDelyvery) — auditoria 28/11/2026

Escopo: `actions/*.ts`, `app/api/**`, `lib/supabase/*`, `lib/asaas.ts`, `lib/notify.ts`, `lib/verificacao/*`, layouts com gate de papel, `next.config.ts`, dependências. Next 16.2.7.
Método: leitura de código + GET/POST inofensivos na produção (`https://appdelivery-psi.vercel.app`) + `scripts/audit/sandbox.mjs` (sempre ROLLBACK). Nada foi criado, nenhum código foi alterado, nenhum segredo foi impresso.

Veredito curto: a camada server parece defensiva (recalcula distância, read-after-write, gate no layout), mas **quase toda defesa financeira é contornável porque o cliente fala direto com o PostgREST/RPC com a anon key pública**. As server actions são só um caminho cortês; o preço, o saldo e a recarga são decididos por quem tem o JWT. Os achados 01 a 06 permitem tirar dinheiro real da plataforma (saque via Pix/Asaas) com uma conta de cadastro aberto.

Resultados das verificações automáticas:
- `npx tsc --noEmit`: exit 0, sem erros.
- `npm run lint`: exit 1, **57 problemas (36 erros, 21 avisos)** em 73 arquivos listados. Erros dominados por `react-hooks/purity` e `react-hooks/set-state-in-effect` (`Date.now()` em render, setState em effect, ex.: `lib/statusSistema.ts:32,52`). Nenhum erro de segurança, mas o lint não passa limpo.
- `npm audit --omit=dev`: **6 vulnerabilidades (1 crítica, 4 altas, 1 moderada)**. Detalhe em SRV-09.

---

## SRV-01 · CRÍTICO · Qualquer lojista se credita saldo ilimitado (recarga forjada + `confirmar_recarga` público)

**O que é.** `recargas_own_ins` deixa o lojista inserir uma recarga com `valor` e `asaas_payment_id` à vontade. `confirmar_recarga(p_asaas_id)` é SECURITY DEFINER, executável por `anon` e `authenticated`, não confere dono, não confere com o Asaas e credita `v_rec.valor`. O fluxo "só credita quando o Asaas confirmar" (comentário de `actions/recarga.ts:11`) não existe de fato.

**Cenário.** Lojista (cadastro aberto, SRV-11) faz `insert into recargas(estabelecimento_id,valor,asaas_payment_id) values (<seu>,99999,'pay_x')` e `rpc('confirmar_recarga',{p_asaas_id:'pay_x'})`. Saldo vira 100 mil. Depois usa a carteira para pedidos ou, via SRV-03, ... o saldo já é dele de qualquer jeito.

**Prova** (sandbox, usuário lojista `ba33d97d…`, ROLLBACK):
```
saldo antes            : 1062.93
insert recargas 99999  : OK  status=pendente
confirmar_recarga(...) : "ok"
saldo depois           : 101061.93
```
Função: `select pg_get_functiondef('confirmar_recarga')` não tem checagem de `auth.uid()`, nem `search_path`. `has_function_privilege('anon', …,'execute')` = true.

**Correção sugerida.** `REVOKE EXECUTE ... FROM anon, authenticated` em `confirmar_recarga` e chamar só pelo webhook com service role; remover `recargas_own_ins` (a action insere com admin client ou RPC própria que fixa `valor`/`status`); no webhook, buscar o pagamento na API do Asaas (`GET /payments/{id}`) e comparar `value` e `status` antes de creditar; amarrar por `externalReference`.

---

## SRV-02 · ALTO · Webhook Asaas "fail-open" e hoje SEM token em produção

**O que é.** `app/api/webhooks/asaas/route.ts:6-10`: `if (expected) { ... }` — sem `ASAAS_WEBHOOK_TOKEN` aceita qualquer chamada. A comparação é `token !== expected` (não timing-safe). O payload não é verificado contra o Asaas, o valor pago não é conferido, e erro do `rpc` é engolido (sempre 200, linha 22), então falha de crédito nunca é re-tentada.

**Prova (produção).**
```
POST /api/webhooks/asaas  header asaas-access-token: x   body {"event":"PING"}  -> 200 {"ok":true}
```
Se o token estivesse configurado, o token errado devolveria 401. Logo `ASAAS_WEBHOOK_TOKEN` NÃO está setado na Vercel. Qualquer um que conheça um `asaas_payment_id` pendente (o lojista lê os próprios em `recargas`, `recargas_own_sel`) credita sem pagar, mesmo se SRV-01 for corrigido só no banco.

**Correção.** Falhar fechado (`if (!expected) return 503`), `crypto.timingSafeEqual`, confirmar o pagamento consultando a API do Asaas, devolver 5xx quando `confirmar_recarga` falhar para o Asaas reenviar, tratar também eventos de `TRANSFER_*` (SRV-21).

---

## SRV-03 · CRÍTICO · Dono edita o próprio saldo e `ativo` direto na tabela

**O que é.** `entreg_owner_all` e `estab_owner_cud` são `ALL` com `profile_id = auth.uid()`. `trg_guard_entregador` só protege `status`. Em `estabelecimentos` não há trigger algum. Resultado: o entregador escreve `entregadores.saldo` e o lojista escreve `estabelecimentos.saldo_carteira` e `ativo` (reativa a si mesmo depois de suspenso por `definirAtivoNegocio`). O saque (`actions/saque.ts`) então paga dinheiro real via Pix/Asaas sobre um saldo forjado.

**Prova (sandbox, ROLLBACK).**
```
as entregador 2ac3f8db: update entregadores set saldo=9999 ... -> saldo 9999.00 ; reservar_saque(5000,'chave') -> id do saque (aceito)
as lojista ba33d97d:  update estabelecimentos set saldo_carteira=500000 -> 500000.00 ; set ativo=false -> aceito
as entregador:  update ... set status='em_verificacao' -> segue 'aprovado' (guard funciona só nisso)
```

**Correção.** Revogar UPDATE de colunas financeiras/de estado (column privileges ou trigger `BEFORE UPDATE` que reverte `saldo`, `saldo_carteira`, `ativo`, `rating`, `asaas_subconta_id` para não-service-role) e mover escrita para RPCs.

---

## SRV-04 · CRÍTICO · O preço "autoritativo no servidor" de `criarPedido` é contornável: INSERT direto em `pedidos`

**O que é.** `actions/criarPedido.ts:53-93` recalcula distância e preço, mas a política `pedidos_estab_ins` só exige ser membro do estabelecimento. Não há trigger que recalcule `preco_total/preco_entregador/preco_plataforma` (triggers de `pedidos`: `trg_cobrar_pedido` AFTER INSERT, guard de status, etc.). O cliente chama `POST /rest/v1/pedidos` com a sessão dele e define o preço.

**Prova (sandbox, lojista `ba33d97d`).**
```
insert into pedidos (... vehicle_type 'van', distancia_km 20, preco_total 0.01, preco_entregador 500, preco_plataforma 0 ...) -> OK
saldo_carteira 101061.93 -> 101061.92 (cobrou 0,01)
```
Lojista paga 1 centavo e o entregador (cúmplice) recebe R$ 500 de repasse (plataforma paga a diferença). Também define `distancia_km` livre.

**Correção.** Trigger `BEFORE INSERT` em `pedidos` que recalcula preço/distância (ou revogar INSERT do role authenticated e criar só via RPC `criar_pedido` que calcula tudo no banco com `preco_por_config`), validando `vehicle_type`, área, `paradas_extras >= 0` e teto.

---

## SRV-05 · CRÍTICO · API v1: `criar_pedido_via_api` aceita `paradas_extras` negativo → preço negativo CREDITA a carteira

**O que é.** A rota `app/api/v1/pedidos/route.ts` calcula distância no servidor, mas o RPC (`criar_pedido_via_api`, executável por `anon`) lê `distancia_km`, `paradas_extras`, `minutos_espera` direto do JSON e `preco_por_config` não limita negativos. Quem tem uma chave de API (qualquer lojista gera a sua, `chaves_api_owner`) chama o RPC pela anon key pública, pulando a rota Next. `trg_cobrar_pedido` cobra `preco_total` negativo, ou seja, credita.

**Prova (sandbox as postgres, chave temporária criada e revertida).**
```
select preco_por_config('moto', 0, -100, 0)  -> {"total":-290,"entregador":-232,"plataforma":-58}
criar_pedido_via_api('chave', {... "distancia_km":0,"paradas_extras":-100}) -> preco_total -290
saldo_carteira 1062.93 -> 1352.93  (+290)
```
`distancia_km` nulo ou negativo cai no mínimo (R$ 10) mesmo para rota de 40 km.

**Correção.** Clamp no banco (`greatest(0, ...)`, tetos 5 paradas/60 min/distância máx), validar `vehicle_type` e coordenadas na área, e o RPC deve ignorar `distancia_km`/`duracao_min` do client (calcular a partir de coordenadas via haversine como piso). Revogar execução de `anon` e passar a chave por header para uma função chamada só pelo servidor (service role).

---

## SRV-06 · CRÍTICO · `reservar_saque`/`finalizar_saque` chamáveis pelo cliente: pagamento em dobro e "pago" sem transferir

**O que é.** `actions/saque.ts` usa o JWT do usuário para `reservar_saque` e `finalizar_saque`. Ambos são executáveis direto pelo entregador. `finalizar_saque` só confere que o saque é dele e está `processando`.

**Cenário A (duplo pagamento).** Entregador dispara `solicitarSaque`. Durante o POST `/transfers` do Asaas (janela de ~1 s, `saques_own` SELECT deixa ele ver o id), ele chama `rpc('finalizar_saque',{p_saque_id,p_status:'falhou'})`: o saldo é estornado e o saque vira `falhou`. O servidor então recebe `tr.id` do Asaas, chama `finalizar_saque('pago')` e leva `ja-finalizado`. Resultado: Pix saiu E saldo voltou.
**Cenário B.** `reservar_saque` + `finalizar_saque('pago', 'qualquer')` marca saque pago sem transferência (corrompe a contabilidade/relatórios).

**Prova (sandbox, entregador `2ac3f8db`).**
```
reservar_saque(40,'chave-x')            -> id, status 'processando'
finalizar_saque(id,'falhou',null)       -> "ok"   (saldo voltou a 50.39)
```
Cenário A é inferido deste comportamento (não executado para não mover dinheiro).

**Correção.** `finalizar_saque` só para service role (o servidor usa `getAdminSupabase()` e passa o `entregador_id`), status final decidido por webhook do Asaas (SRV-21), `UNIQUE`/idempotency key por saque, revogar de `authenticated`.

---

## SRV-07 · ALTO · `config` legível por anon expõe `push_dispatch_secret` (e `pin_supervisor`); `getConfig` faz `select("*")`

**O que é.** `config_read` tem `qual = true` e `anon` tem SELECT na coluna `push_dispatch_secret` e `pin_supervisor`. O segredo do dispatch é, na prática, público.

**Prova (sandbox as anon).**
```
select column_name ... grantee anon, privilege SELECT, in (push_dispatch_secret, pin_supervisor) -> 2 linhas
select length(push_dispatch_secret) from config                        -> 48
subs_do_evento((select push_dispatch_secret from config where id=1),'status',<pedido>) -> 4 endpoints push (com p256dh/auth) devolvidos a anon
```
Além disso `limpar_push_mortas(secret, endpoints)` com o mesmo segredo apaga assinaturas de push de qualquer usuário (DoS de notificação), e `POST /api/notify/dispatch` aceita o segredo no header e dispara pushes.
`lib/config.ts:52` faz `select("*")` com o JWT do navegador, então o PIN trafega para qualquer cliente logado.

**Correção.** Selecionar colunas explicitamente em `getConfig`, mover `pin_supervisor` e `push_dispatch_secret` para tabela sem policy de leitura (ou `REVOKE SELECT (col)` de anon/authenticated), rotacionar o segredo (já vazado), e preferir HMAC do body no dispatch.

---

## SRV-08 · MÉDIO · PIN do supervisor: não configurado em produção, texto puro, sem limite de tentativas; ações "admin" dependem só de RLS/guard

**O que é.** `aprovarEntregador`, `definirStatusEntregador`, `definirAtivoNegocio`, `promoverOperador` fazem `if (cfg.pin && pin !== cfg.pin)`. Em produção `pin_supervisor` é NULL (`has_pin:false`), então o PIN não existe. Nenhuma action checa o papel no servidor; dependem de RLS/guard (`definir_operador` devolve `so-admin`, funciona; `trg_guard_entregador` reverte `status`). `definirAtivoNegocio` não tem read-after-write (`actions/moderarNegocio.ts:18-20`) e a RLS `estab_owner_cud` deixa o dono se reativar (SRV-03). Sem rate limit para adivinhar PIN.

**Correção.** Checar `profiles.role in ('admin','operador')` na própria action, gravar PIN com hash e comparar timing-safe, limitar tentativas, e fazer read-after-write em todas.

---

## SRV-09 · ALTO · Next 16.2.7 com advisories críticos/altos (`npm audit --omit=dev`)

```
6 vulnerabilities (1 moderate, 4 high, 1 critical)
next 9.3.4-canary.0 - 16.4.4  CRITICAL  (fix: next@16.4.6)
  Server Actions DoS (GHSA-m99w-x7hq-7vfj, GHSA-p3m5-59mp-jv5r), payload ilimitado em Edge,
  RCE não autenticado na Image Optimization (AVIF/SVG), RCE em next/og ImageResponse (GHSA-vcvr-r3jv-pc5j),
  cache poisoning SSG/ISR, SSRF em rewrites/Image Optimization, "exposição de endpoints internos de Server Function" (GHSA-955p-x3mx-jcvp)
postcss <=8.5.22 HIGH (XSS no stringify, leitura de .map)   — next/node_modules/postcss
sharp <=0.35.5-rc.1 HIGH (libvips/libheif/librsvg CVEs)
nanoid <=3.3.17 HIGH (loop infinito) · source-map-js 1.0.0-1.2.1 HIGH (DoS) · baseline-browser-mapping MODERATE (DoS)
```
O app usa `app/icon.tsx` e `app/apple-icon.tsx` (ImageResponse) e `public/` via rewrites, então os avisos de `next/og`/Image/Server Actions são aplicáveis. `npm audit fix --force` sugere `next@16.4.6` (fora do range `16.2.7` pinado em `package.json`).

**Correção.** Subir para `next@16.4.6` (ou superior), testar build, rodar `npm audit fix` para os transitivos.

---

## SRV-10 · ALTO · `convidarMembro`: senha temporária previsível (`<primeironome>2026`) sem troca obrigatória

**O que é.** `actions/equipe.ts:13-16` gera `${primeiro}2026` e cria a conta com `email_confirm: true`. O comentário diz "segurança vem da troca no 1º acesso", mas nada no código força troca (`grep updateUser/must_change` não acha nada). A senha ainda volta ao navegador e é copiada para o WhatsApp (`EquipeNegocio.tsx:189-194`).

**Cenário.** Quem sabe o nome e o e-mail do funcionário (ex.: ex-colega, concorrente) entra como `operador`/`gerente` do negócio (vê carteira, pedidos, cria pedidos, convida mais gente). Gerente pode convidar outro gerente.

**Correção.** Senha aleatória forte ou `inviteUserByEmail`/link de recuperação, marcar `must_change_password` no metadata e bloquear o gate do layout até trocar.

---

## SRV-11 · MÉDIO · Cadastro aberto com autoconfirm e Turnstile não é imposto pelo Supabase Auth

**O que é.** `disable_signup:false`, `mailer_autoconfirm:true` (settings públicos). O widget Turnstile está no bundle de produção (site key `0x4AAAA…` embutida), mas o Supabase Auth não valida o token: login sem captcha responde `invalid_credentials`, não erro de captcha.

**Prova.**
```
POST {SUPABASE_URL}/auth/v1/token?grant_type=password (sem captchaToken, credenciais inexistentes)
-> {"code":400,"error_code":"invalid_credentials","msg":"Invalid login credentials"}
```
Se captcha estivesse ativo o erro seria `captcha_failed`. Portanto brute-force de senha e criação de contas em massa passam sem desafio. Cada conta criada é uma "autenticada" com acesso a SRV-01/03/04/05 e ao upload de SRV-17.

**Correção.** Ligar Captcha (Turnstile secret) no painel Auth e reduzir limites de rate; confirmar e-mail.

---

## SRV-12 · MÉDIO · Sem rate limit e Mapbox consumido antes de validar a chave de API

`grep ratelimit/upstash` não acha nada. Em `app/api/v1/cotacao/route.ts:34` e `v1/pedidos/route.ts:47`, `fetchDirections` (Mapbox pago, token do app) roda antes de `cotar_via_api`/`criar_pedido_via_api` validarem a chave. Qualquer um (chave inválida) esgota a cota Mapbox. Prova: `POST /api/v1/cotacao` com `x-api-key: invalida` e coordenadas válidas -> 401 só depois da chamada. Também não há limite em `/api/notify/dispatch` (chama RPC e `web-push`), `/api/webhooks/asaas`, `iniciarVerificacao`, `criarSubconta`.
**Correção.** Validar a chave antes (RPC barata), rate limit por IP/chave (Vercel WAF/Upstash), cache de rota.

---

## SRV-13 · MÉDIO · Vazamento de mensagens internas de erro

- `v1/pedidos/[id]/route.ts:29` e `v1/pedidos/route.ts:75` devolvem `error.message` cru do Postgres no 500.
 Prova (produção): `GET /api/v1/pedidos/xyz` com chave inválida -> `500 {"erro":"invalid input syntax for type uuid: \"xyz\""}` (e a validação de UUID acontece antes da validação da chave).
- `actions/criarPedido.ts:98`, `aprovarEntregador.ts:23`, `moderar*.ts`, `disputas.ts`, `comunicados.ts` retornam `error.message` ao navegador (nomes de coluna/constraint/RLS).
Stack de código não vaza, segredos não aparecem. **Correção.** Mapear erros conhecidos e responder mensagem genérica + log server-side.

---

## SRV-14 · MÉDIO · Sem headers de segurança (CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy)

`next.config.ts` só tem `rewrites`. Resposta real de `/login` e `/api/health`: apenas HSTS (da Vercel); nenhum `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`. Páginas estáticas ainda trazem `Access-Control-Allow-Origin: *`. Clickjacking sobre telas de saque/aprovação é possível. **Correção.** `headers()` no `next.config.ts` com CSP (script-src 'self' challenges.cloudflare.com googletagmanager; connect-src Supabase/Mapbox), `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` (geolocation=self, camera=self).

---

## SRV-15 · MÉDIO · Não existe `proxy.ts`/`middleware.ts`: sem refresh de sessão e gate só em layout

`ls proxy.ts middleware.ts` -> inexistentes, mas `lib/supabase/server.ts:17` comenta "o proxy renova depois". Em Server Components os cookies não podem ser gravados (`setAll` engole o erro), então o refresh de token feito no servidor se perde; com rotação de refresh token pode haver deslogue/`getUser()` nulo intermitente. Além disso o gate de papel vive só em `layout.tsx`; layouts não re-renderizam em navegação client-side dentro do segmento, e as `page.tsx` não repetem a checagem. A proteção real de dados é RLS (ok), o gate é UX. **Correção.** `proxy.ts` (Next 16) com `createServerClient` + `getUser()` e redirect por papel, mantendo a checagem também nas actions.

---

## SRV-16 · BAIXO · Gates dos layouts "fail-open" quando `getServerSupabase()` é null

`app/negocio|entregador|admin/layout.tsx`: `if (sb) { ... }` — se `NEXT_PUBLIC_SUPABASE_*` faltar em um deploy/preview, renderiza o shell do admin sem checar ninguém. Dados continuam protegidos por RLS (sem backend, nada carrega), então é só vazamento de UI/estrutura. **Correção.** Em ausência de backend, `redirect('/login')` ou 503.

---

## SRV-17 · MÉDIO · Storage `comprovantes`: bucket público, sem limite de tamanho/MIME, qualquer autenticado sobe em qualquer caminho

**Prova.** `storage.buckets`: `public:true, file_size_limit:null, allowed_mime_types:null`. Policy única `comprovante_insert_auth`: `to authenticated with check (bucket_id='comprovantes')`, sem checar dono/pedido. `lib/entrega.ts:17-22`: o `contentType` vem do cliente, `ext` decidido por `file.type.includes("png")`, compressão só no navegador. Fotos de coleta/entrega e assinatura de terceiros (endereços, casas) ficam em URL pública permanente (LGPD).
**Cenário.** Conta criada em massa (SRV-11) hospeda arquivos arbitrários/pesados no domínio do projeto e consome o storage; um autenticado pode pré-criar `…/{pedidoId}/coleta-*.jpg` em pedido alheio.
**Correção.** Bucket privado + URL assinada, `file_size_limit` (ex.: 2 MB), `allowed_mime_types` (jpeg/png/webp), policy que valide `(storage.foldername(name))[1]` contra pedido do usuário.

---

## SRV-18 · MÉDIO · `iniciarVerificacao`: custo por chamada, URLs do cliente repassadas, sem rate limit; hoje é código morto

- Nenhum componente chama `iniciarVerificacao` (grep em `app/` e `components/`), mas por ser `"use server"` é um endpoint de Server Action acessível. Qualquer entregador logado pode invocar N vezes: cada chamada paga FlagCheck (~R$ 3,33), Infosimples e idwall.
- `selfieUrl` e `docUrl` são strings do cliente enviadas ao idwall (`lib/verificacao/idwall.ts:19`) sem validar que são do bucket/projeto.
- Marca `em_verificacao` incondicional (`actions/iniciarVerificacao.ts:37`); o guard 0003 impede regressão de `aprovado`, ok. O erro do insert em `verificacoes` é tratado só como `gravou=false`.
- Mapeamento de resposta dos provedores ainda "a confirmar" no código; `aprovado: res.ok && (status==='limpo' || restricoes===0)` pode aprovar por campo ausente se o provedor mudar o formato.
**Correção.** Limitar a 1 verificação ativa por entregador, validar URLs contra o storage do projeto, exigir estado `cadastro`.

---

## SRV-19 · ALTO · `confirmar_recarga` sem `FOR UPDATE`: corrida entre `PAYMENT_RECEIVED` e `PAYMENT_CONFIRMED` pode creditar em dobro

A função lê `recargas`, checa `status='pago'` e só depois atualiza, sem `FOR UPDATE` nem `UPDATE ... WHERE status<>'pago' RETURNING`. O Asaas costuma enviar `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` quase juntos para Pix e o handler trata os dois (`route.ts:16`). Duas transações concorrentes veem `pendente` e ambas somam `valor` ao saldo e gravam duas `carteira_transacoes`. Inferido da leitura da função (não reproduzido para não gerar concorrência no banco real).
**Correção.** `UPDATE recargas SET status='pago' WHERE id=… AND status<>'pago' RETURNING` e só então creditar (atômico), ou `select … for update`; índice único em `carteira_transacoes(recarga_id)`.

---

## SRV-20 · MÉDIO · `criarRecarga`: cobrança criada no Asaas antes de gravar a recarga; webhook ignora `externalReference`

`actions/recarga.ts:26-30`: se o `insert` em `recargas` falhar depois de a cobrança existir, o cliente paga um Pix que cai em `recarga-nao-encontrada` (e o webhook responde 200, nunca reprocessa). Sem teto de valor (só mínimo R$ 50), `hoje()` usa UTC (`lib/asaas.ts:8`, após 21h de Palmas vence "amanhã"). O `externalRef: estId` poderia reconciliar, mas o webhook não usa.
**Correção.** Inserir a recarga `pendente` primeiro (com id interno como `externalReference`), conciliar por `externalReference`, teto de valor.

---

## SRV-21 · MÉDIO · Saque: "pago" no momento em que o Asaas devolve um `id`; sem webhook de transferência nem reconciliação

`actions/saque.ts:58-60`: Pix externo é assíncrono; `id` retornado não significa transferido. Falha posterior não gera estorno (`TRANSFER_FAILED` não é tratado; webhook só olha PAYMENT_*). Se a rede cair entre a transferência e `finalizar_saque`, o saque fica `processando` com saldo debitado e dinheiro enviado (ou não), sem job de reconciliação. `chavePix` não é validada (tamanho/formato) e vai direto para o Asaas e para a tabela.
**Correção.** Tratar `TRANSFER_DONE/FAILED`, job de reconciliação de `processando` > N min, idempotency key (`saque.id`) no POST `/transfers`, validar chave.

---

## SRV-22 · BAIXO · `criarSubcontaEntregador`: CNPJ só validado por tamanho; vínculo de wallet via RPC executável por anon

Só confere 14 dígitos (sem dígito verificador) e e-mail sem validação; cada chamada cria conta real no Asaas (sem rate limit). `definir_subconta_entregador` é executável por `anon`/`authenticated`; a checagem de dono é interna (não verificada aqui). Entregador com `asaas_subconta_id` paga taxa zero de saque (`actions/saque.ts:39-40`), então vale conferir se ele consegue gravar um `walletId` qualquer.
**Correção.** Validar dígitos do CNPJ, rate limit, e travar a coluna (SRV-03).

---

## SRV-23 · BAIXO · Validação de entrada fraca em `criarPedido` e API v1

- `criarPedido`: `veiculo` sem validação em runtime (valor desconhecido cai no preço da van em `precos.ts:48`); `valorDeclarado`, strings, telefone sem teto/sanitização; `duracaoMin` do cliente é usado quando o Mapbox falha (`criarPedido.ts:57`); se Mapbox cair a distância é `max(cliente, piso)`: só pode subir, ok.
- API v1: não aplica `dentroDaArea`; `vehicle_type` inválido gera erro de cast 500; fallback `geoDist` em linha reta subestima preço quando o Mapbox falha; sem teto de tamanho do body/strings.
**Correção.** Validar com schema (zod) e área na rota e no banco.

---

## SRV-24 · BAIXO · SECURITY DEFINER sem `search_path` fixo

`confirmar_recarga`, `finalizar_saque`, `definir_operador` (e todas executáveis por `anon`) não têm `proconfig` com `search_path`. Risco de hijack de objeto se algum schema gravável entrar no path. **Correção.** `SET search_path = public, pg_temp` e `REVOKE EXECUTE FROM anon` onde não for necessário.

---

## SRV-25 · BAIXO · Lint com 36 erros e 21 avisos

`npm run lint` falha (exit 1): `react-hooks/purity` (`Date.now()` em render) e `react-hooks/set-state-in-effect`, principalmente em `lib/statusSistema.ts` e componentes. `tsc` passa. Sem impacto de segurança, mas impede lint como gate de CI.

---

## O que foi verificado e está OK (para não repetir)

- Chave de API v1: validada no banco por `key_hash = sha256(chave)` (`hash_chave`), só `ativa`, comparando por lookup indexado; não é guardada em claro. `status_via_api` filtra `p.estabelecimento_id = v_est` (não lê pedido de outra loja) e `criar_pedido_via_api` grava no `v_est` da chave (não aceita `estabelecimento_id` do body). Chave vai por header, não na URL.
- Server actions autenticadas usam `sb.auth.getUser()` (valida o JWT no Auth), não `getSession()`. `criarPedido` resolve o estabelecimento no banco (`estab_do_usuario`), não aceita id do cliente, trava suspenso e área, recalcula distância com Mapbox e limita paradas/espera.
- `reservar_saque` usa `FOR UPDATE` e saldo/mínimo no banco; estorno em falha da transferência (exceto SRV-06/21).
- Sem segredo em `NEXT_PUBLIC_*` (só Supabase URL/anon, Mapbox público, VAPID pública, Turnstile site key, GA). `SUPABASE_SERVICE_ROLE_KEY`, `ASAAS_API_KEY`, `FLAGCHECK`, `INFOSIMPLES`, `IDWALL` só em server; `lib/verificacao/*` usa `import "server-only"`; `admin.ts` só é importado em actions/route.
- `dangerouslySetInnerHTML` só no script de GA (conteúdo de env); `innerHTML` nos mapas usa SVG fixo.
- `/api/health` expõe só `ok/status`; `/api/rota` é stub 501; `/.env` 404. HSTS ativo (Vercel).
- `notify/dispatch`: segredo checado dentro das RPCs (`subs_do_evento`, `limpar_push_mortas`); o problema é onde o segredo mora (SRV-07).

## Prioridade de correção sugerida

1. Fechar o banco: SRV-03, 04, 05, 06, 01 (mesma raiz: RPC/tabelas editáveis pelo JWT do usuário). Enquanto não corrigir, não há como confiar em nenhum saldo.
2. SRV-02/19 (webhook fail-closed + atomicidade) e SRV-07 (rotacionar o segredo de push).
3. SRV-09 (upgrade Next), SRV-10, SRV-11.
4. Resto (headers, proxy, uploads, validações).
