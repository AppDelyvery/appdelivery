# Auditoria 03: máquina de estados, despacho e jobs

Data: 28/11/2026. Banco real, sempre via `node scripts/audit/sandbox.mjs` (ROLLBACK garantido; nada persistiu). Dentro do sandbox usei os pedidos/entregadores reais só para simular, e zerei `config.push_dispatch_url` na transação para nenhum push/webhook sair (pg_net enfileira em tabela, então o rollback também descarta a fila). Nenhum segredo ou dado pessoal está neste arquivo.

Resumo: 17 achados. 6 CRÍTICO, 5 ALTO, 4 MÉDIO, 2 BAIXO (mais 1 BAIXO agrupado no EST-16).

| ID | Sev. | Resumo |
|---|---|---|
| EST-01 | CRÍTICO | Qualquer usuário liga `app.via_registrar` com `set_config` e marca `entregue` sem comprovante (e é pago) |
| EST-02 | CRÍTICO | Lojista define preço/status/entregador do próprio pedido; INSERT com `preco_total=0` e `preco_entregador=999` pagou R$ 999 ao entregador |
| EST-03 | CRÍTICO | Entregador faz UPDATE no próprio `saldo`, `abandonos`, `vehicle_type` e (com `app.sys_entregador`) em `status` |
| EST-04 | CRÍTICO | `net.http_get/post` executáveis por anon e `net._http_response` legível por anon: SSRF com leitura da resposta |
| EST-05 | ALTO | `push_dispatch_secret` legível por anon: roubo de assinaturas push, apagar assinaturas, disparar push |
| EST-06 | ALTO | Fluxos de cobrança furados: rascunho→buscando sem débito, reabrir cancelado, cancelar entregue com estorno |
| EST-07 | ALTO | Sem máquina de estados real: pula coleta, comprovante vazio, entregador lê o código de entrega, geofence só no app |
| EST-08 | ALTO | CHECK de `cancelamentos.por` rejeita `'sistema'` (0057): com SLA ligado o cron de risco quebra todo minuto |
| EST-09 | ALTO | `aceitar_corrida` aceita offline/sem oferta/sem raio e fura "1 ativo por vez" (2 ativos provados) |
| EST-10 | MÉDIO | `ofertar_proximo`/`processar_ofertas`/`liberar_aceites_travados` chamáveis por qualquer logado, sem lock |
| EST-11 | MÉDIO | Entregador que cancela depois de coletar gera estorno 100% ao lojista e não leva penalidade; `registrar_*` não exigem entregador aprovado |
| EST-12 | MÉDIO | `liberar_aceites_travados` só cobre `aceito` e é contornável; pedido pode ficar preso |
| EST-13 | MÉDIO | `cron.job_run_details` com 1,47 mi linhas / 231 MB, sem limpeza |
| EST-14 | MÉDIO | Webhook: sem validação de URL, HMAC fraco (não cobre o body, chave vazia se `secret` nulo) |
| EST-15 | BAIXO | Job `processar-ofertas` vivo mas não versionado; overload velho de `preco_por_config` |
| EST-16 | BAIXO | SECURITY DEFINER sem `search_path` em ~20 funções; `admin_forcar_conclusao` sem trilha; fallback sem raio |
| EST-17 | BAIXO | Tabela `rastreios` sem nenhum escritor (vazia); rota `/api/notify/dispatch` sem rate limit |

---

## EST-01 · CRÍTICO · `app.via_registrar` é um interruptor que o próprio usuário liga

**O que é.** `guard_pedido_status` (0008) só barra `coletado`/`entregue` quando o flag `app.via_registrar` não está `on`. O flag é um GUC de sessão: qualquer usuário autenticado consegue chamar `set_config('app.via_registrar','on',true)` pela API e, na mesma transação, fazer UPDATE.

**Cenário.** Entregador aceita a corrida, nunca vai ao local, liga o flag e marca `entregue`. O trigger `creditar_entregador` roda e paga `preco_entregador`. Zero comprovante.

**PROVA** (entregador real, pedido aceito):
```
update pedidos set status='entregue' ...            -> ERRO P0001: status entregue exige evidencia
select set_config('app.via_registrar','on',true)    -> on
update pedidos set status='entregue' ... returning  -> OK, status=entregue
select count(*) from comprovantes where pedido_id=.. -> 0
```
(arquivo de teste: a1.sql; saída: "[15] OK UPDATE rows=1 status=entregue" e "comprov=0, flag_vivo=on".)

**Onde.** `supabase/migrations/0008_maquina_estados.sql:9` (e linhas 27/45); `creditar_entregador` (0053) paga no `AFTER UPDATE`.

**Correção sugerida.** Não confiar em GUC que o cliente pode escrever. Opções: (a) as funções `registrar_*` passam a ser o único caminho e o UPDATE direto de `status` é revogado do `authenticated` (revoke update + grant por coluna sem `status`); (b) o trigger confere `session_user`/`current_user` ou um token que só a função conhece (ex.: `pg_backend_pid()` guardado em tabela temporária interna, ou `set_config` com nome aleatório gerado dentro da função). A opção (a) resolve EST-01, 02, 03 e 06 juntas.

---

## EST-02 · CRÍTICO · Lojista controla preço, status e entregador do próprio pedido

**O que é.** `pedidos_party_upd` não tem `WITH CHECK` e as colunas `preco_total`, `preco_entregador`, `preco_plataforma`, `entregador_id`, `status` (exceto coletado/entregue) são graváveis por lojista e entregador. `pedidos_estab_ins` permite INSERT com qualquer valor. O preço nunca é recalculado no servidor.

**PROVA 1** (lojista real, UPDATE direto): pedido de `preco_entregador=13.25`; o lojista seta `preco_entregador=500` e `status='a_caminho_entrega'`; entregador chama `registrar_entrega`:
```
ent_saldo_antes 50.39  ->  ent_saldo_depois 550.39 ; pagamentos_do_pedido = 2
```
O mesmo pedido já tinha sido entregue; voltando o status pelo UPDATE e entregando de novo, o crédito é pago de novo (loop de dinheiro).

**PROVA 2** (INSERT direto, `preco_total=0`, `preco_entregador=999`, `status='a_caminho_entrega'`, `entregador_id` de um comparsa; o comparsa chama `registrar_entrega`):
```
ent_saldo 50.39 -> 1049.39 ; estab_saldo 827.66 -> 827.66 (lojista pagou 0)
```
Por INSERT não há `creditar_entregador`, mas o `registrar_entrega` seguinte dispara o `AFTER UPDATE`.

**PROVA 3**: lojista fez `update pedidos set preco_total=0.01, preco_entregador=0 ...` em pedido `buscando`: OK.

**Onde.** Policies `pedidos_estab_ins`, `pedidos_party_upd` (0001/0004); `cobrar_pedido` usa `new.preco_total` do cliente; `creditar_entregador` (0053) usa `new.preco_entregador`.

**Correção sugerida.** Preço calculado por trigger BEFORE INSERT a partir de `preco_por_config` e travado em UPDATE (guard que restaura `preco_*`, `entregador_id`, `estabelecimento_id`, `tracking_token`, `codigo_*` para o valor antigo quando não for admin/função de sistema). Preferível: trocar UPDATE direto por RPCs e revogar UPDATE da tabela.

---

## EST-03 · CRÍTICO · Entregador edita o próprio saldo e penalidades

**O que é.** `entreg_owner_all` deixa o dono fazer UPDATE em qualquer coluna da própria linha. `guard_entregador_update` restaura só `status`, `rating`, `total_entregas`, `asaas_subconta_id`; não toca em `saldo`, `abandonos`, `cancel_pos_aceite`, `vehicle_type`, `placa`. Além disso o guard libera tudo se `app.sys_entregador='on'`, outro flag que o usuário liga sozinho.

**PROVA** (entregador real, sem flag):
```
update entregadores set saldo=99999 where profile_id=auth.uid()        -> saldo 99999.00
update entregadores set abandonos=0, cancel_pos_aceite=0, vehicle_type='carro' ... -> OK
select set_config('app.sys_entregador','on',true);
update ... set status='suspenso' -> OK ; set rating=5,total_entregas=999 -> OK
update ... set status='aprovado', saldo=88888 -> OK   (reaprova a si mesmo)
```
**Efeito.** Saldo inventado alimenta `reservar_saque` (frente financeira). Suspenso se reaprova. Penalidade de abandono se zera. Troca de veículo permite pegar oferta de outro tipo (moto vira carro). Isso derruba o ranking de `ofertar_proximo`, que usa `abandonos` e `cancel_pos_aceite`.

**Onde.** `0052_guard_libera_sistema.sql` (guard); policy `entreg_owner_all` (0001).

**Correção sugerida.** UPDATE por coluna (grant só de `telefone`, `chave_pix`, `placa` se for o caso) e o resto por RPC; remover o bypass por GUC (mesma ideia do EST-01).

---

## EST-04 · CRÍTICO · SSRF com leitura de resposta aberto a anônimo (`pg_net`)

**O que é.** As funções `net.http_get/http_post` estão sem ACL (`proacl` nulo = PUBLIC) e `net._http_response` está legível por `anon` e `authenticated`. Qualquer visitante sem login manda requisição a partir da rede do banco (alvos internos, metadados, serviços não públicos) e depois lê status e corpo da resposta na tabela.

**PROVA** (como `anon`):
```
select net.http_get('http://localhost.invalid/x')                     -> 253 (id da requisição)
select id,status_code,left(content,30) from net._http_response ...    -> 239 | 200 | {"ok":true,"db":true,"status":
select has_table_privilege('anon','net._http_response','select')       -> true
select proacl from pg_proc where proname='http_get' and pronamespace='net'::regnamespace -> null
```
(a requisição foi enfileirada dentro da transação e descartada no rollback; não enviei nada para alvo real.)

Pergunta do briefing "URL de webhook = SSRF?": também sim, e com o pior desfecho. `salvar_webhook('http://169.254.169.254/latest/meta-data/')` foi aceito sem validação e `update estabelecimentos set webhook_url='http://localhost:5432/', webhook_secret=null` também. Mas o webhook nem é o caminho mais curto: o `net.*` direto já basta.

**Onde.** Config do Supabase/extensão `pg_net 0.20.3` (grant padrão); `0024_webhook_status.sql`, `0042_equipe_multiusuario.sql` (`salvar_webhook`) sem validação.

**Correção sugerida.** `revoke all on schema net from anon, authenticated; revoke execute on all functions in schema net from public, anon, authenticated;` e `revoke select on net._http_response, net.http_request_queue from anon, authenticated` (as funções internas que usam `net.*` são SECURITY DEFINER e continuam funcionando). Validar `webhook_url` (https obrigatório, host público, sem IP privado/loopback/link-local, porta 443) tanto em `salvar_webhook` quanto num CHECK da coluna; revogar UPDATE direto de `webhook_url/webhook_secret`.

---

## EST-05 · ALTO · `push_dispatch_secret` e `push_dispatch_url` legíveis por anon

**O que é.** `config` tem policy `config_read` com `using (true)` e grant de SELECT nas colunas de push para `anon`/`authenticated`. O segredo (48 caracteres) é o que `subs_do_evento` e `limpar_push_mortas` usam como única autenticação.

**PROVA** (como `anon`):
```
select length(push_dispatch_secret) from config where id=1             -> 48
select count(*) from pedidos p cross join lateral subs_do_evento(<segredo lido acima>,'status',p.id) -> 36 linhas
select count(*) from ofertas o cross join lateral subs_do_evento(<segredo>,'oferta',o.id)            -> 30 linhas
```
(rodado como postgres para contar; como anon a leitura do segredo e a chamada à RPC foram provadas separadas, e a RPC devolveu linhas com o segredo lido.)

**Efeito.** Qualquer pessoa obtém `endpoint`, `p256dh`, `auth` de assinaturas de push de lojistas e entregadores, apaga as assinaturas (`limpar_push_mortas` aceita qualquer lista de endpoints) e chama `POST /api/notify/dispatch` com o segredo para disparar push com a chave VAPID do servidor para os assinantes de qualquer pedido/oferta.

**Rota** `app/api/notify/dispatch/route.ts`: não compara o segredo no Node; repassa para a RPC (`p_secret <> v_secret`, comparação comum, não constante). Perde sentido corrigir a comparação enquanto o segredo estiver público. Sem rate limit.

**Correção.** Tirar `push_dispatch_secret/url` de `config` (tabela `config_privada` sem grant, ou `revoke select (push_dispatch_secret,...)` de anon e authenticated), rotacionar o segredo (vazou), e na rota usar `crypto.timingSafeEqual` com segredo de env, deixando a RPC ser chamada só com a service key.

---

## EST-06 · ALTO · Cobrança e estorno contornáveis pelo próprio lojista

**PROVA** (lojista real, com `cobranca_ativa=true`):
- Rascunho grátis: INSERT com `status='rascunho'`, depois `UPDATE ... status='buscando'`: `saldo_carteira 827.66 -> 827.66`, 0 débitos em `carteira_transacoes`. O `cobrar_pedido` só roda em `AFTER INSERT` com `status='buscando'`, mas o `trg_dispatch_pedido` oferta no UPDATE. Entrega de graça.
- Reabrir: `update pedidos set status='buscando' where status='cancelado'` funciona (estorno já foi feito, não cobra de novo).
- Cancelar depois de entregue: pedido `entregue` virou `cancelado` por UPDATE; `saldo_carteira 827.66 -> 844.22` (estorno de 16.56), `carteira_transacoes` do pedido 1 -> 2 linhas, e o entregador manteve o crédito (`ent_saldo 50.39` inalterado).
- Taxa de cancelamento (0058): cancelar por UPDATE direto não grava em `cancelamentos`, então `estornar_pedido` não acha `por='estabelecimento'` e a taxa não é cobrada (`linhas_cancelamento=0`, `compensacao=0`). Hoje `taxa_cancelamento=0`, então está latente.

**Onde.** `cobrar_pedido` (0053), `estornar_pedido` (0058), `trg_dispatch_pedido`.

**Correção.** Cobrar na transição para `buscando` (INSERT ou UPDATE), não só no INSERT; trigger de transição proibindo saída de `entregue`/`cancelado` para qualquer não-admin; estorno pós-entrega só por admin.

---

## EST-07 · ALTO · A "máquina de estados" não é uma máquina de estados

**O que é.** O guard só olha `coletado` e `entregue`. Fora isso qualquer salto é permitido a lojista e entregador: `aceito -> a_caminho_entrega`, `entregue -> aceito`, `cancelado -> buscando`, `buscando -> cancelado`.

**PROVA** (entregador real, pedido `aceito`):
```
update pedidos set status='a_caminho_entrega' ... -> OK
registrar_entrega(id, null, null, <codigo>)       -> 'ok'
comprovantes: total 1, tipo coleta 0, entrega sem foto e sem assinatura 1
```
- Coleta pulada: `registrar_entrega` aceita `a_caminho_entrega` sem nunca ter havido `registrar_coleta` (0 comprovante de coleta).
- Comprovante vazio: `foto_url` e `assinatura_url` são NULL na tabela e a função não valida; `registrar_coleta`/`registrar_entrega` gravam comprovante nulo.
- Código de 4 dígitos: o entregador lê `codigo_entrega` do próprio pedido pelo SELECT (`pode_ler_codigo=true, len=4`) e usa o valor. O limite de 5 tentativas (0029) também some, porque `codigo_tentativas` é coluna gravável (`update ... set codigo_tentativas=0` OK, executado pelo lojista; o entregador tem a mesma permissão). O token de rastreio público devolve o código por `get_rastreio_publico`, o que é por desenho, mas o entregador não deveria ler.
- Geofence: não existe no banco. `registrar_coleta/registrar_entrega` não conferem posição; `comprovantes.lat/lng` nunca são preenchidos. A conferência está só em `components/entregador/EntregadorFlow.tsx`. Pedido de API pode ser entregue de qualquer lugar.
- Código só exigido se `codigo_entrega is not null` (hoje todos têm default; ok).

**Onde.** `0008_maquina_estados.sql`, `0029_codigo_throttle.sql`.

**Correção.** Tabela de transições permitidas (função `transicao_valida(old,new,papel)`) no guard; revogar SELECT da coluna `codigo_entrega` do entregador (view sem a coluna); exigir `p_foto_url` não vazio e coleta antes da entrega; checar distância (ST_DWithin) à coordenada de coleta/entrega com margem e posição fresca; `codigo_tentativas` fora do alcance do cliente.

---

## EST-08 · ALTO · `por='sistema'` viola o CHECK e derruba o watchdog (bug suspeito CONFIRMADO)

**PROVA** (banco vivo):
```
select pg_get_constraintdef(oid) ... cancelamentos_por_check
 -> CHECK (por = ANY (ARRAY['entregador','estabelecimento','cliente','admin']))
update config set sla_buscando_cancel_min=5 ;  (pedido buscando com 30 min)
select detectar_pedidos_em_risco();
 -> ERRO 23514: new row for relation "cancelamentos" violates check constraint "cancelamentos_por_check"
```
**Efeito no cron.** Hoje `sla_buscando_cancel_min=0` (desligado), então o job 4 roda sem erro (1440 execuções/24 h, todas `succeeded`). O campo está exposto em `components/admin/ConfigAdmin.tsx:151`. No dia em que o admin ligar, o `INSERT` falha, a função inteira dá rollback e o job `detectar-pedidos-em-risco` passa a falhar todo minuto: nenhum cancelamento, nenhum estorno e **toda a detecção de pedidos em risco** (itens 1 a 4 da função) para de funcionar junto. O pedido fica `buscando` para sempre.

**Onde.** `0017_cancelamentos.sql:10` (CHECK) x `0057_sla_buscando.sql:18` (insert `'sistema'`).

**Correção.** Migration que troque o CHECK para incluir `'sistema'` (e `'cliente'` se continuar) e teste do caminho na 0057. Idem `liberar_aceites_travados`, que contorna com `por='admin'` (EST-12).

---

## EST-09 · ALTO · Despacho: aceitar sem oferta, offline e fora do raio; "1 ativo por vez" furado

**O que é.** `aceitar_corrida` (0051) existe para o modo "lista de corridas" e não exige oferta, `is_online`, GPS fresco nem raio. Só checa `status='aprovado'`, veículo igual e "sem pedido ativo". `aceitar_oferta` (0021) não repete a checagem de "ocupado" nem de veículo. Não há índice único parcial para "1 ativo por entregador".

**PROVA 1** (entregador `is_online=false`, sem posição; a oferta do pedido era de outro entregador):
```
aceitar_corrida(<pedido com oferta ativa para outro entregador>) -> 'ok'
oferta do outro entregador -> status 'expirada'
```
**PROVA 2** (mesmo entregador): `aceitar_corrida(pedido B)` -> `ok`, depois `aceitar_oferta(oferta do pedido A)` -> `ok`:
```
select count(*) ... entregador_id=X and status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega') -> 2
```
**Corrida de dois aceites no mesmo pedido** (análise lógica): o `UPDATE ... where status='buscando' and entregador_id is null` reavalia a linha depois do lock em READ COMMITTED, então o segundo recebe `not found` e 'indisponivel'. Sem furo. A corrida que existe é entre dois pedidos diferentes do mesmo entregador (acima): o `exists` + `update` não são atômicos, e sem índice único dois aceites simultâneos passam.

Entregador não aprovado: `aceitar_oferta`, `aceitar_corrida`, `recusar_oferta` conferem `status='aprovado'` (ok). `definir_disponibilidade(true)` exige aprovado (ok), mas EST-03 permite reaprovar a si mesmo.

**Onde.** `0051_fixes_auditoria.sql` (aceitar_corrida), `0021_oferta_dirigida.sql` (aceitar_oferta).

**Correção.** `create unique index ... on pedidos(entregador_id) where status in ('aceito','a_caminho_coleta','coletado','a_caminho_entrega')`; `aceitar_corrida` exigir `is_online` e GPS fresco; `aceitar_oferta` repetir checagem de ativo e veículo.

---

## EST-10 · MÉDIO · Funções de despacho chamáveis por qualquer usuário logado, sem lock

**PROVA.** Lojista (não é entregador nem admin) chamou `ofertar_proximo('<pedido buscando>')` e recebeu um uuid de oferta nova: `o1 = 8fc698c9-...` (inserida em `ofertas`, que gerou também o trigger `trg_oferta_push`). Os grants: `ofertar_proximo`, `processar_ofertas`, `liberar_aceites_travados` têm EXECUTE para `authenticated` (anon não).

**Efeito.** Um usuário logado pode: acelerar o ciclo de ofertas (cada chamada vira uma oferta ativa de 30 s para outro entregador, sem esperar a anterior expirar), queimar as "3 tentativas" de cada entregador e gerar spam de push; chamar `liberar_aceites_travados()` na hora que quiser.
Sem lock: `ofertar_proximo` escolhe o candidato com `not exists` e insere sem `FOR UPDATE`/advisory lock; cron (15 s) e `recusar_oferta` podem criar duas ofertas ativas ao mesmo entregador. Não há índice único em `ofertas`. Nota: `ofertar_proximo` não verifica se o próprio pedido já tem oferta ativa (só `processar_ofertas` verifica).

**Estado do código.** `ofertar_proximo` vivo = `0068_reoferta_3tentativas_cooldown.sql` (idêntico, ver seção de drift). Cooldown de 3 tentativas + 2 min e timer de 30 s conferidos. O timer efetivo é 30 s a 45 s (cron de 15 s), mas `aceitar_oferta` valida `expira_at`, então não passa de 30 s.

**Correção.** `revoke execute ... from authenticated` nas três funções (cron roda como postgres); `pg_advisory_xact_lock(hashtext(pedido_id))` dentro de `ofertar_proximo`; índice único parcial `ofertas(pedido_id) where status='ofertada'` e `ofertas(entregador_id) where status='ofertada'`.

---

## EST-11 · MÉDIO · Cancelamentos: entregador após a coleta e checagens de aprovado

**Só código** (o teste não pôde montar o estado `coletado` porque o próprio guard barra; a lógica é direta):
- `cancelar_corrida_entregador` (0043), se o status é `coletado` ou `a_caminho_entrega`, marca o pedido `cancelado` sem penalidade (não incrementa `abandonos` nem `cancel_pos_aceite`) e não volta ao pool, embora a encomenda esteja com ele. `estornar_pedido` devolve 100% ao lojista (a taxa só vale para `por='estabelecimento'`). O lojista perde a mercadoria e recebe o dinheiro de volta, e o entregador não tem custo.
- `registrar_coleta/entrega` e `cancelar_corrida_entregador`: o primeiro não confere `status='aprovado'`. **PROVA**: entregador com `status='suspenso'` rodou `registrar_coleta(...) -> ok` e `cancelar_corrida_entregador -> cancelado` (`registrar_entrega` devolveu `codigo-invalido` por causa do código, não por ser suspenso).
- Quem pode chamar (conferido como lojista): `admin_cancelar_pedido`, `admin_reatribuir_pedido`, `admin_forcar_conclusao` retornam `nao-autorizado` (ok); `cancelar_corrida_entregador` exige entregador aprovado (lojista recebeu "nao aprovado", ok); `cancelar_pedido_estabelecimento` exige `estab_membro_de` (cobre qualquer membro da equipe, não só `estab_pleno`; revisar se é intencional).
- `cancelar_pedido_estabelecimento` zera `entregador_id` no UPDATE; `estornar_pedido` usa `old.entregador_id`, que está certo.

**Correção.** Após coleta, cancelamento do entregador vira disputa/`em_risco` (não cancelado automático) e conta como abandono; `registrar_*` exigir `e.status='aprovado'`.

---

## EST-12 · MÉDIO · `liberar_aceites_travados` limitado e contornável

`0043`: só olha `status='aceito'` com `aceito_at` > 120 s e GPS parado > 120 s. O entregador (EST-07) muda sozinho para `a_caminho_coleta` por UPDATE direto e escapa do job; o pedido fica parado até o watchdog só marcar `em_risco` aos 15 min. O pedido aceito via `aceitar_corrida` offline (EST-09) é liberado em 2 min, o que é coerente, mas cria loop: entregador reaceita pelo mesmo `aceitar_corrida`.
O insert em `cancelamentos` usa `por='admin'` como gambiarra (a mesma limitação do EST-08), então o relatório de cancelamentos mistura abandono automático com ação de admin.

**Correção.** Cobrir `a_caminho_coleta` no job, usar um `por` próprio depois de corrigir o CHECK, e bloquear o salto manual (EST-07).

---

## EST-13 · MÉDIO · `cron.job_run_details` crescendo sem limpeza

```
select pg_size_pretty(pg_total_relation_size('cron.job_run_details')) -> 231 MB ; 1.469.608 linhas (desde 05/06/2026)
```
Ritmo: ~7,5 mil linhas/dia (job 15 s + 2 jobs por minuto), ~1,3 MB/dia. Sem job de limpeza. Num plano com limite de disco (500 MB no free), é o maior objeto não-dado do banco.
**Falhas ao vivo.** Total `failed`: 15 (todas de jun a ago/2026): 14x `function processar_ofertas() does not exist` (job criado antes da função) e 1x `job startup timeout`. **Nas últimas 24 h: 0 falhas** (processar-ofertas 5.737 execuções, liberar-aceites 1.440, detectar-risco 1.440, ratings 1, keep-alive 1, todas `succeeded`). `processar_ofertas` existe, roda a cada 15 s e é a versão da 0021.
**Correção.** `cron.schedule('limpar-cron-log','0 3 * * *', $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$)` e um `vacuum` pontual.

---

## EST-14 · MÉDIO · Webhook de status: fraco na assinatura

- **HMAC.** `disparar_webhook` (0024) assina `id:status:occurred_at` com HMAC-SHA256 e `webhook_secret`. O corpo (`tracking_token`, `aceito_at`, `coletado_at`, `entregue_at`) não entra na assinatura, então um intermediário pode alterar os campos do corpo sem invalidar a assinatura. Há timestamp (`occurred_at`) mas o receptor precisa saber que deve rejeitar antigos (não documentado no código).
- **Chave vazia.** `coalesce(v_secret,'')`: com `webhook_secret` nulo a assinatura usa chave vazia, forjável por qualquer um. **PROVA**: lojista fez `update estabelecimentos set webhook_url=..., webhook_secret=null` -> OK (`estab_owner_cud` permite escrever as duas colunas direto).
- **URL arbitrária**: ver EST-04 (sem validação; aceitou `http://169.254.169.254/...` e `http://localhost:5432/`).
- `net.http_post` é transacional (fila por INSERT em `net.http_request_queue`); em rollback a requisição some. Isso significa também que, em falha do trigger posterior, o webhook não sai. Em compensação o webhook dispara dentro da transação do UPDATE: com 4000 ms de timeout é assíncrono (não bloqueia).

**Correção.** Assinar o corpo canônico inteiro; recusar `webhook_secret` nulo; validar URL (EST-04); revogar UPDATE direto das colunas de webhook.

---

## EST-15 · BAIXO · Objetos vivos sem migration (resumo; detalhe na seção de drift)

Job `processar-ofertas` vive no banco (job 1, `15 seconds`) mas a 0021 só traz `-- select cron.schedule(...)` comentado (linha 186). Overload antigo `preco_por_config(vehicle_type, numeric)` (0023) segue vivo ao lado do novo de 4 args (0044).

## EST-16 · BAIXO · Endurecimento

- SECURITY DEFINER sem `SET search_path` (a lista do banco vivo): `aceitar_corrida`, `guard_pedido_status`, `registrar_coleta`, `registrar_entrega`, `creditar_entregador`, `estornar_pedido`, `cobrar_pedido`, `trg_dispatch_pedido`, `trg_notificar_status`, `trg_notificar_oferta`, `get_rastreio_publico`, `listar_corridas_disponiveis`, `is_admin`, `recalcular_ratings` e outras (campo `proconfig` nulo). Risco real baixo no Supabase (anon/authenticated não criam objetos em `public`), mas é padrão a corrigir.
- `admin_forcar_conclusao` marca `entregue` (e paga o entregador via `creditar_entregador`) sem comprovante e sem linha de auditoria (só `cancelar`/`reatribuir` registram em `cancelamentos`).
- Fallback sem raio (0061): se ninguém está no raio, oferece a qualquer entregador online com GPS fresco, sem teto de distância. Intencional, mas sem limite superior pode ofertar corrida a dezenas de km.
- `recalcular_ratings` e `detectar_pedidos_em_risco` têm EXECUTE para `anon` (herança PUBLIC). São idempotentes, mas anônimo consegue disparar.

## EST-17 · BAIXO · `rastreios` morta e rota de dispatch

- `rastreios`: 0 linhas; nenhum código grava (só `scripts/cleanup-*.sql` apagam). `get_rastreio_publico` ainda faz `left join` em `rastreios`, então devolve sempre `lat/lng` nulos; a posição ao vivo vem de Realtime (`usePosicaoAoVivo`) e de `entregadores.posicao`. Tabela, índice (0046) e subquery são peso morto.
- `app/api/notify/dispatch/route.ts`: sem rate limit e sem validar formato do `id` (uuid); segredo conferido só na RPC (ver EST-05).

---

# Seção de drift banco x repositório

Método: para cada função do schema `public` que não pertence a extensão (79 funções, PostGIS excluído), comparei `pg_get_functiondef` do banco vivo com o corpo da **última** migration que a define (corpo normalizado sem espaços/comentários/caixa). O script era temporário e foi apagado.

**Resultado.** 78 de 79 idênticas. Divergência: apenas `preco_por_config(vehicle_type, numeric)`, de duas assinaturas existentes. O corpo vivo é o da `0023_api_integracao.sql`; a última migration que redefine `preco_por_config` (0044) criou outra assinatura (4 argumentos) em vez de substituir. Resíduo, não edição manual: o overload antigo ficou vivo e segue sendo usado por quem chama com 2 argumentos (`cotar_via_api`, `criar_pedido_via_api`; conferir).

Funções do fluxo desta frente e a migration que as define (todas batem com o vivo):

| Função | Migration vigente |
|---|---|
| `guard_pedido_status` | 0008 (0004 substituída) |
| `registrar_coleta` | 0008 |
| `registrar_entrega` | 0029 (0009 substituída) |
| `ofertar_proximo` | 0068 (versões anteriores: 0001, 0021, 0043, 0061, 0063, 0067) |
| `aceitar_oferta` / `recusar_oferta` / `processar_ofertas` | 0021 |
| `aceitar_corrida` | 0051 |
| `cancelar_corrida_entregador` / `liberar_aceites_travados` | 0043 |
| `cancelar_pedido_estabelecimento` | 0042 |
| `admin_*` | 0055 |
| `detectar_pedidos_em_risco` | 0057 |
| `disparar_webhook` | 0024 |
| `notificar_evento`, `subs_do_evento`, `limpar_push_mortas` | 0045 |
| `guard_entregador_update` | 0052 |

**Objetos vivos sem migration.**
- Job pg_cron `processar-ofertas` (jobid 1, `15 seconds`, `select processar_ofertas()`): só aparece comentado em `0021_oferta_dirigida.sql:186`. Os demais jobs têm `cron.schedule` real: `recalcular-ratings-diario` (0038:88), `liberar-aceites-travados` (0043:38), `detectar-pedidos-em-risco` (0054:51), `keep-alive-api` (0069).
- Concessões padrão do schema `net` (PUBLIC com EXECUTE e SELECT em `_http_response`): não são de migration nenhuma; vêm da instalação do `pg_net` (EST-04).
- Tabelas, triggers (`pedidos`: 7), índices e policies do `public`: conferi nome a nome contra as migrations; nenhum sem migration (tabelas conferidas por amostra de 9: profiles, ofertas, cancelamentos, saques, chaves_api, disputas, consentimentos, push_subscriptions, config).

**O que a comparação não pega.** Só corpo de função. Atributos (SECURITY DEFINER, `search_path`, owner) e GRANTs não foram diffados contra os arquivos (levantei os grants vivos para esta auditoria; ver EST-04, 05, 10, 16).

**Limites desta auditoria.** Não testei: concorrência real de duas sessões simultâneas (só análise lógica do `UPDATE ... where status='buscando'`); disparo real de push/webhook (propositalmente evitado); `reservar_saque` (frente financeira; só indiquei que o saldo forjado alimenta o saque); estado `coletado` por entregador real (o guard o impede de montar o teste).
