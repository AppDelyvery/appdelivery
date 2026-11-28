# Auditoria 2026-11 · 01 · DINHEIRO (carteira, split, recarga, saque, estorno, disputa)

Data: 28/11/2026. Auditor: Crivo (às cegas). Escopo: migrations 0030, 0031, 0032/0051/0052, 0033/0049, 0039, 0053, 0056, 0058, 0050, 0023 + `actions/recarga.ts`, `actions/saque.ts`, `actions/criarSubcontaEntregador.ts`, `app/api/webhooks/asaas/route.ts`, `lib/asaas.ts`.

Método: definições vivas (`pg_get_functiondef`, `pg_policies`, `proacl`) comparadas com as migrations; cada exploit rodado em `scripts/audit/sandbox.mjs` (banco real, ROLLBACK garantido). Nenhuma escrita persistiu. Pré-provado pelo time e só citado: entregador e lojista dão UPDATE no próprio saldo via RLS (`entreg_owner_all`, `estab_owner_cud` são ALL sem trava de coluna; `trg_guard_entregador` não protege `saldo`; não existe guard em `estabelecimentos`).

Estado do banco no momento: `config.cobranca_ativa = true`, `take_rate 0.200`, `saque_minimo 35`, `saque_taxa_cpf 3.50`, `taxa_cancelamento 0`. 9 pedidos, 13 linhas de ledger, 0 recargas, 0 saques, 202 estabelecimentos, 30 entregadores.

Convenção de prova: "como X" = `set_config('request.jwt.claims', ...)` + `set local role authenticated|anon` dentro do mesmo SQL (o sandbox faz ROLLBACK no fim). Valores de saldo nas provas são os lidos no banco real naquele momento.

Resumo: 4 CRÍTICOS, 5 ALTOS, 5 MÉDIOS, 2 BAIXOS. Qualquer usuário logado (lojista OU entregador) consegue cunhar saldo por caminhos independentes. Como `cobranca_ativa=true` e o saque sai por Pix real, isso vira dinheiro real saindo da conta Asaas.

---

## DIN-01 · CRÍTICO · `confirmar_recarga` executável por qualquer logado: lojista cunha saldo ilimitado

**O que é.** A migration 0030:42 faz `revoke all on function confirmar_recarga(text) from anon, authenticated`, mas o EXECUTE padrão do Postgres está em `PUBLIC` e esse revoke não o remove. ACL viva: `{=X/postgres,postgres=X/postgres,service_role=X/postgres}` (o `=X` é o PUBLIC). Somado a `recargas_own_ins` (lojista insere recarga própria com `valor` e `asaas_payment_id` livres), o lojista cria a recarga falsa e ele mesmo a "confirma".

**Cenário.** Lojista logado: `insert into recargas (estabelecimento_id, valor, asaas_payment_id) values (<seu>, 100000, 'qualquer')` e `select confirmar_recarga('qualquer')`. Saldo +R$ 100.000 sem pagar. Depois cria pedidos, e um entregador cúmplice (ou ele mesmo, conta de entregador) saca por Pix.

**PROVA** (sandbox, como lojista, rollback):
```
saldo_antes 1970.73
insert recargas valor 100000 asaas_payment_id 'pay_fake_audit' -> status pendente
select confirmar_recarga('pay_fake_audit') -> "ok"
saldo_depois 101970.73
segunda chamada -> "ja-creditada"   (idempotência serial existe, mas não ajuda)
```
Como anon a função também é alcançável (`recarga-nao-encontrada`); só falta a recarga forjada.

**Onde.** `supabase/migrations/0030_recargas.sql:42-43` (revoke insuficiente), policy `recargas_own_ins` (0030:24-26).

**Correção sugerida.** `revoke execute on function confirmar_recarga(text) from public, anon, authenticated;` mantendo só `service_role`. Tirar `valor`/`asaas_payment_id`/`status` do alcance do lojista: remover `recargas_own_ins` e inserir pela action com service role, ou trigger BEFORE INSERT que força `status='pendente'`. Auditar as demais SECURITY DEFINER com o mesmo padrão (DIN-16).

---

## DIN-02 · CRÍTICO · Preços do pedido decididos pelo cliente (insert e update livres)

**O que é.** `actions/criarPedido.ts:71-92` calcula `preco_total/preco_entregador/preco_plataforma` no server action, mas grava com o JWT do usuário. A RLS (`pedidos_estab_ins`, `pedidos_party_upd`) não limita colunas e não existe trigger BEFORE de preço. Quem chama a REST direto escolhe qualquer preço, e o entregador da corrida pode alterar `preco_entregador` do próprio pedido antes de entregar.

**Cenários e provas (banco real, rollback).**

1. Entregador eleva o próprio repasse:
```
como entregador: saldo_ent_antes 50.39
update pedidos set preco_entregador=9999, preco_plataforma=0 where entregador_id=<eu> -> ok
select registrar_entrega(id,'x','x',codigo_entrega) -> "ok"
saldo_ent_depois 10049.39
```
2. Lojista insere pedido `status='buscando'` com `preco_total=-500`:
```
saldo 101970.73 -> 102470.73 (cobrar_pedido faz saldo - (-500)); carteira_transacoes aceita (sem check valor > 0)
```
3. Lojista insere `preco_total` baixo e `preco_entregador` alto: o débito é do total, o entregador recebe o que `preco_entregador` mandar.

**Onde.** Policies `pedidos_estab_ins` (INSERT) e `pedidos_party_upd` (UPDATE, sem `with_check` por coluna). Triggers vivos em `public.pedidos`: `trg_cobrar_pedido`, `trg_creditar_entregador`, `trg_estornar_pedido`, `trg_guard_pedido_status`, dispatch/push/webhook; nenhum de preço. `creditar_entregador` (0052:33-41) paga `new.preco_entregador` sem comparar com `preco_total * (1 - take_rate)`.

**Correção sugerida.** Trigger BEFORE INSERT que recalcula preço por `preco_por_config(...)` ignorando o que veio do cliente; BEFORE UPDATE que bloqueia mudança de `preco_*`, `estabelecimento_id`, `entregador_id`, `distancia_km` fora de contexto de sistema/admin; CHECK `preco_total > 0 and preco_entregador >= 0 and preco_plataforma >= 0 and abs(total-ent-plat) < 0.02`; em `creditar_entregador` recalcular o repasse a partir de `preco_total`. `distancia_km` também vem do cliente e comanda o preço: revisar.

---

## DIN-03 · CRÍTICO · Entrega repetível (replay): entregador se paga N vezes e lê o código de entrega

**O que é.** `guard_pedido_status` só barra mudar PARA `coletado`/`entregue` fora de `registrar_*`. Voltar um pedido `entregue` para `a_caminho_entrega` é livre (policy de UPDATE da parte). `registrar_entrega` aceita `coletado`/`a_caminho_entrega` e dispara de novo `creditar_entregador` (transição `old<>entregue`). Além disso `codigo_entrega` aparece no SELECT do próprio entregador, então o "código que o cliente final informa" não prova nada.

**Cenário.** Entregador sozinho: leva o pedido, volta o status, chama `registrar_entrega` com o código que ele mesmo leu, repete. Cada ciclo = +`preco_entregador` e +1 em `total_entregas`.

**PROVA** (pedido real já `entregue`, como o entregador dele, rollback):
```
select codigo_entrega -> "4154"            (entregador enxerga o código)
update pedidos set status='a_caminho_entrega' ... -> ok
registrar_entrega(...) -> "ok"
update ... 'a_caminho_entrega' -> ok ; registrar_entrega(...) -> "ok"
saldo 50.39 -> 76.79 (2 x 13.20), total_entregas 12 -> 14
```

**Onde.** `guard_pedido_status` (definição viva), `registrar_entrega`, `creditar_entregador` (0052:33-41).

**Correção sugerida.** Matriz de transições no guard (somente avanço; `entregue`/`cancelado` terminais para não-admin). `creditar_entregador` idempotente por pedido (`pagamentos` com unique `(pedido_id, metodo)` e só credita se o insert entrou). Esconder `codigo_entrega` do entregador (view/colunas via RPC) e comparar no servidor.

---

## DIN-04 · CRÍTICO · `criar_pedido_via_api` aceita `paradas_extras`/`minutos_espera` negativos: preço negativo vira crédito

**O que é.** `preco_por_config` aplica o piso `min_*` ANTES de somar os extras e não limita `p_paradas`/`p_espera_min` a >= 0. A função é SECURITY DEFINER e executável por `anon` (basta uma chave de API; o lojista cria a própria em `chaves_api_owner`).

**PROVA.**
```
select preco_por_config('moto', 5, -1000, 0) -> total -2984.5, entregador -2387.6, plataforma -596.9
(lojista cria chave de teste em chaves_api; como anon:)
select criar_pedido_via_api('<chave>', '{...,"distancia_km":5,"paradas_extras":-1000}') -> preco_total -2984.5
saldo_carteira 1970.73 -> 4955.23
```
Idem `minutos_espera` negativo. `distancia_km` negativo/nulo cai no piso, ok.

**Onde.** `preco_por_config` (0020/0044), `criar_pedido_via_api` (0023).

**Correção sugerida.** `greatest(p_paradas,0)`, `greatest(p_espera,0)`, tetos razoáveis, e `greatest(v_total, v_min)` no final. Junto com o CHECK do DIN-02 fecha as duas portas.

---

## DIN-05 · ALTO · Cobrança só existe no INSERT com status `buscando`: dá para despachar sem pagar

**O que é.** `cobrar_pedido` (0031:12-22) é `AFTER INSERT` e sai se `new.status <> 'buscando'`. Não há cobrança em UPDATE. O lojista insere `rascunho` e atualiza para `buscando`; ou reabre um pedido `cancelado` (já estornado) para `buscando`. O despacho oferece a corrida e `creditar_entregador` paga o entregador.

**PROVA** (como lojista, rollback):
```
insert pedido preco_total 23.75 status 'rascunho' -> ok
update pedidos set status='buscando' -> ok
saldo_carteira antes/depois da transição: 102470.73 -> 102470.73 (nenhum débito)
```
Em pedido real `cancelado` já estornado: `update status='buscando'` -> ok; ledger fica `debito 16.50 / credito 16.50`, sem novo débito.

**Onde.** `cobrar_pedido` (0031); `trg_cobrar_pedido` é só AFTER INSERT.

**Correção sugerida.** Cobrar na transição (`after insert or update of status`, quando `new.status='buscando'` e não há débito líquido aberto), tornar `cancelado` terminal, ou centralizar numa RPC `criar_pedido()` e revogar INSERT/UPDATE direto em `pedidos`.

---

## DIN-06 · ALTO · Lojista cancela pedido JÁ ENTREGUE por UPDATE direto: estorno total e entregador mantém o repasse

**O que é.** `cancelar_pedido_estabelecimento` bloqueia `entregue` ("nao da pra cancelar nesta etapa"), mas `pedidos_party_upd` permite `update pedidos set status='cancelado'` direto (o guard só barra `coletado`/`entregue`). `estornar_pedido` (trigger) devolve o líquido do ledger ao lojista e não toca no saldo do entregador.

**PROVA** (pedido real `entregue`, como o lojista dele, rollback):
```
cancelar_pedido_estabelecimento(...) -> ERRO "nao da pra cancelar nesta etapa"
update pedidos set status='cancelado' -> ok
saldo_carteira 827.66 -> 844.16 (+16.50)
saldo do entregador continua 50.39 (repasse mantido)
```
A plataforma paga o frete duas vezes.

**Onde.** `pedidos_party_upd`; `estornar_pedido` (viva, 0058) sem checar `old.status = 'entregue'`.

**Correção sugerida.** Em `estornar_pedido`, não estornar se `old.status = 'entregue'`; guard recusa `entregue -> cancelado` para não-admin. Mesma raiz do DIN-02/03: matriz de transições.

---

## DIN-07 · ALTO · `finalizar_saque` executável pelo próprio entregador: pode marcar `falhou` com o Pix saindo (saque duplo)

**O que é.** O fluxo `solicitarSaque` é reservar (debita) -> transferir no Asaas -> finalizar (`pago` ou `falhou`, que devolve o saldo). `finalizar_saque` é SECURITY DEFINER, EXECUTE para PUBLIC/authenticated (0033:52) e só confere se o saque é do usuário. Qualquer `p_status` diferente de `pago` vira estorno.

**Cenário (race).** O entregador dispara o saque pela UI e, na janela da chamada ao Asaas, chama pela REST `finalizar_saque(<id do saque processando>, 'falhou', null)`. O saldo volta, o Asaas conclui a transferência, a action depois recebe `ja-finalizado`. Resultado: recebeu o Pix e ficou com o saldo.
Variante sem race: `lib/asaas.ts` devolve `erro` em qualquer exceção/timeout/JSON inválido (catch de `transferirPix`, linhas 48-50); `saque.ts:62-63` trata erro como falha e devolve o saldo. Se o Asaas executou mesmo assim (timeout após aceitar), há pagamento sem débito. Sem idempotency key.

**PROVA** (como entregador, rollback):
```
reservar_saque(40,'chave-x') -> id; saldo 50.39 -> 10.39; saque 'processando'
finalizar_saque(id,'falhou',null) -> "ok"; saldo 10.39 -> 50.39; saque 'falhou'   (feito direto pelo dono)
reservar_saque(40.004,'x') aceita (arredonda); reservar_saque(-100) -> 'minimo'; reservar_saque(1e300) -> 'saldo-insuficiente'
```
A janela de race não é provável no sandbox (exige duas transações paralelas); provado que o dono tem a permissão e o estado transiciona.

**Onde.** `0033_saque_entregador.sql:36-52`, `actions/saque.ts:56-63`, `lib/asaas.ts:48-50`.

**Correção sugerida.** `revoke execute on finalizar_saque from public, anon, authenticated; grant to service_role` e chamar com client admin dentro da action; `externalReference = saque.id` no Asaas como idempotência; consultar o status da transferência antes de estornar (estado `desconhecido` em vez de `falhou` em erro de rede); reconciliação de `processando` antigos.

---

## DIN-08 · ALTO · Saldos graváveis pelo dono (PRÉ-PROVADO) e INSERT de cadastro novo já com saldo

**O que é.** `entreg_owner_all` e `estab_owner_cud` são `ALL` com `with_check` = dono; nada barra `saldo` / `saldo_carteira`. Já provado pelo time; registrado aqui como raiz de DIN-01/02: corrigir só ele não fecha as outras. Como a RLS de `carteira_transacoes` é só admin e o saldo é editável, o ledger nunca prova o saldo.

**Correção sugerida.** `revoke update (saldo, saldo_carteira, asaas_subconta_id, ...) on ... from authenticated` ou trigger BEFORE INSERT/UPDATE que só aceita mudança em contexto de sistema; mover edição de perfil para RPCs `atualizar_meu_*` (já existem para negócio/entregador).

---

## DIN-09 · ALTO · `confirmar_recarga` sem lock: dois eventos simultâneos creditam em dobro

**O que é.** `select * from recargas where asaas_payment_id = ...` (sem `for update`), testa `status`, depois `update recargas set status='pago' where id = ...` (sem `and status='pendente'`). O Asaas costuma enviar `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` em sequência e reentrega em timeout. Em READ COMMITTED as duas transações leem `pendente`; a segunda espera a primeira e prossegue sem recondicionar: crédito em dobro.

**Prova.** Só leitura de código (exige 2 conexões simultâneas). A definição viva é equivalente à migration 0030:28-38.

**Correção sugerida.** `update recargas set status='pago', pago_at=now() where id=... and status='pendente' returning ...` e só creditar se `found`; ou `select ... for update`.

---

## DIN-10 · MÉDIO · Webhook Asaas: token opcional, valor ignorado, erro engolido, sem estorno

**O que é** (`app/api/webhooks/asaas/route.ts`):
- Se `ASAAS_WEBHOOK_TOKEN` não estiver definido, o endpoint fica aberto. O `.env.local` local não tem a variável; o valor em produção NÃO foi verificado. A comparação `token !== expected` não é em tempo constante.
- Credita `recargas.valor` (que o lojista controla, DIN-01) e nunca compara com `body.payment.value` nem com `externalReference`.
- O resultado de `sb.rpc` é descartado; cliente admin nulo (service key ausente) passa em silêncio; a resposta é sempre 200, então o Asaas não reenvia: pagamento recebido e carteira não creditada, sem alarme.
- `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_*`, `PAYMENT_DELETED` não são tratados: recarga estornada no Asaas continua creditada.

**Prova.** Só leitura de código.

**Correção sugerida.** Falhar fechado se o token não existir; `timingSafeEqual`; conferir `payment.value`/`externalReference` (ou `GET /payments/{id}`); devolver 500 quando o RPC falhar; tabela de eventos com `event_id` único; tratar estorno/chargeback.

---

## DIN-11 · MÉDIO · `resolver_disputa` paga reembolso repetido no mesmo pedido, sem debitar ninguém

**O que é.** O reembolso é limitado a `preco_total` por disputa, mas um pedido pode ter N disputas (`disputa_party_ins` só exige `aberta_por = auth.uid()`). Reembolso de pedido já `cancelado` (já estornado) ou `entregue` também passa. O valor sai do nada: não debita o entregador nem registra custo da plataforma. `is_admin()` inclui `operador`.

**PROVA** (como admin; duas disputas no mesmo pedido de frete R$ 16.50, rollback):
```
resolver_disputa(d1, 'ok', 16.50) -> ok ; resolver_disputa(d2, 'ok', 16.50) -> ok
saldo_carteira 827.66 -> 860.66 (+33.00 por um frete de 16.50)
```

**Onde.** `resolver_disputa` (0056:6-30).

**Correção sugerida.** Limite = frete menos estornos/reembolsos já feitos naquele pedido (soma em `carteira_transacoes`), unique parcial de disputa aberta por pedido, decidir contra quem sai o custo (debitar `entregadores.saldo` se culpa dele, senão lançamento de custo da plataforma).

---

## DIN-12 · MÉDIO · Saque: chave Pix livre, subconta "MEI" sem validação, taxa sem lançamento

- `solicitarSaque` transfere para qualquer chave Pix digitada; nada amarra a chave ao CPF/CNPJ do entregador (conta clonada esvazia o saldo para terceiro).
- `definir_subconta_entregador` (0050) grava qualquer texto como `asaas_subconta_id`; a action só confere 14 dígitos de CNPJ sem dígitos verificadores. Com `saque_mei_gratis=true`, fixar um walletId qualquer zera a taxa de R$ 3,50.
- A taxa retida não vira lançamento em lugar nenhum.
- `saque.ts:35-37`: `maybeSingle()` com erro devolve `null` e o entregador cai como CPF sem aviso (menor).
- Saque `processando` fica para sempre se a action morrer entre a transferência e o `finalizar`; não há reconciliação.

**PROVA** (como entregador): `definir_subconta_entregador(<meu id>, 'wallet-inventada-123')` -> `ok`; `asaas_subconta_id = 'wallet-inventada-123'`.

**Correção sugerida.** Validar o walletId na API Asaas e só aceitar se for o CNPJ do cadastro; exigir chave Pix do próprio CPF/CNPJ (cadastrada uma vez e travada); lançar a taxa no ledger.

---

## DIN-13 · MÉDIO · Ledger não bate com o saldo; `composicao_financeira` não é confiável

**Invariantes checados (só SELECT, banco real).**
1. Lojista: `saldo_carteira` x (créditos+reembolsos − débitos de `carteira_transacoes`). **QUEBRA em 200 de 202 estabelecimentos.** `sum(saldo_carteira) = R$ 228.562,89`; `recargas` = 0 linhas; `carteira_transacoes` = 13 linhas (9 débitos R$ 141,68, 4 estornos R$ 54,94, de um único lojista de teste). 100% do passivo com lojistas não tem lastro em recarga (parece saldo semeado de teste, ~R$ 1,9 mil por conta), num banco com `cobranca_ativa=true`. No lojista de teste, saldo 827,66 com ledger líquido −86,74: o saldo inicial também nunca foi lançado.
2. Entregador: `saldo` = Σ `preco_entregador` dos pedidos `entregue` − Σ saques não falhos. **Bate** (único com movimento: 50.39 = 50.39; os outros 29 estão em 0.00).
3. `pagamentos` (4 linhas, R$ 50.39) = Σ repasses dos entregues: **bate**.
4. Pedidos: `preco_total = preco_entregador + preco_plataforma` (tolerância 0,011): **0 violações** em 9 pedidos. Todo pedido não-rascunho tem débito no ledger: **0 faltando** hoje (o furo é o DIN-05, ainda não ocorrido em produção).
5. Cancelados: 4 estornos = Σ `preco_total` dos 4 cancelados (R$ 54,94): **bate**.
6. Nenhum CHECK/trigger impede `saldo_carteira < 0` / `saldo < 0`, nem `carteira_transacoes.valor > 0`.

**`composicao_financeira` (0053).** `caixa_liquido = take dos 'entregue' − taxa_recarga*N`. Ignora reembolsos de disputa, taxa de saque e estornos; `total_em_conta` soma passivos que podem ser inventados (DIN-01/02/08). Sem conciliação com o saldo real do Asaas. Hoje mostraria passivo de lojistas R$ 228.562,89 sem ter recebido um centavo.

**Correção sugerida.** Todo movimento de saldo só por funções que escrevem o ledger na mesma transação (trigger que recusa mudança de saldo sem linha de ledger); ledger também para entregador; job diário de conciliação (Σ ledger = saldo; Σ saldos + caixa = saldo Asaas); zerar ou lançar o saldo semeado antes de cliente real.

---

## DIN-14 · MÉDIO · `operador` tem poder total de dinheiro (`is_admin()` = admin OU operador)

`is_admin()` é true para `operador`. Operador executa `resolver_disputa` (DIN-11), lê/escreve `carteira_transacoes`, `pagamentos`, `recargas`, e a policy `config_write` deixa mudar `cobranca_ativa`, `take_rate`, `saque_taxa_cpf`, `taxa_cancelamento`, `saque_minimo`. Também executa `admin_forcar_conclusao` (paga o entregador). Sem trilha de auditoria de quem mexeu. **Prova**: só leitura de definição (`is_admin` e `config_write` vivos).
**Correção.** Separar `is_admin()` de `is_operador()`; `config` só admin; `audit_log` append-only em reembolso, config e forçar conclusão.

---

## DIN-15 · BAIXO · `taxa_cancelamento` (0058) contornável e desligada

`taxa_cancelamento = 0` em produção; a retenção não ocorre hoje. Quando ligada, `estornar_pedido` só retém se existir linha em `cancelamentos` com `por='estabelecimento'` para o pedido (inserida por `cancelar_pedido_estabelecimento`). Lojista que cancela por UPDATE direto (DIN-06) não cria a linha e escapa da taxa. **Prova**: leitura de código (função viva idêntica à migration; efeito não testável com taxa 0).
**Correção.** A do DIN-06: travar UPDATE direto de status por não-admin e centralizar cancelamento em RPC.

---

## DIN-16 · BAIXO · Higiene: PUBLIC execute em SECURITY DEFINER, Asaas sem timeout/idempotência, sem constraints

- Padrão do DIN-01: a ACL mostra `=X` (PUBLIC) em funções de dinheiro/estado (`finalizar_saque`, `reservar_saque`, `resolver_disputa`, `composicao_financeira`, `admin_*`, `definir_subconta_entregador`, `criar_pedido_via_api`). As de admin se defendem por dentro (`is_admin()`); hoje só `confirmar_recarga` é explorável por isso, mas função nova SECURITY DEFINER já nasce acessível a anon. Revogar de `public` por padrão (`alter default privileges ... revoke execute on functions from public`).
- `lib/asaas.ts`: `fetch` sem `AbortSignal.timeout`, sem `externalReference` na transferência, `res.json()` sem checar `ok`; ambiente cai para sandbox quando `ASAAS_ENV != 'prod'` (silencioso: logar).
- Sem constraints: `carteira_transacoes.valor > 0`, `saldo_carteira >= 0`, `entregadores.saldo >= 0`, `pedidos.preco_* >= 0`, `pagamentos(pedido_id, metodo)` único. `criarSubcontaEntregador` pode criar duas subcontas em requisições concorrentes (check-then-act) e valida CNPJ só por tamanho.

---

## Sem achado (testado)
- `reservar_saque`: valor negativo (`minimo`), `1e300` (`saldo-insuficiente`), saldo 0 (`saldo-insuficiente`), `for update` na linha do entregador (sem double-spend entre dois reservar).
- `finalizar_saque` como anon / saque inexistente: `saque-nao-encontrado` (não finaliza saque alheio).
- `confirmar_recarga` repetida em série: `ja-creditada` (o furo é concorrência, DIN-09).
- `cobrar_pedido`: `for update` na linha do lojista e `saldo-insuficiente` aborta o insert (dois pedidos simultâneos não estouram o saldo). `preco_total` NULL aborta por acidente (NOT NULL no ledger), não por desenho.
- `estornar_pedido`: transição repetida não estorna duas vezes (líquido do ledger = 0 na 2ª); mas ver DIN-05/06.
- `recargas`, `saques`, `carteira_transacoes`, `pagamentos`: sem policy de UPDATE/DELETE para usuário comum; INSERT só em `recargas_own_ins` (DIN-01).
- Pendente de verificação: valor de `ASAAS_WEBHOOK_TOKEN` em produção (não verificável sem acesso ao painel da Vercel; não impresso).

## Ordem de correção sugerida
1. DIN-01 (revoke PUBLIC em `confirmar_recarga` + travar `recargas_own_ins`) e DIN-07 (revoke `finalizar_saque`): migration curta, fecha dois vetores.
2. DIN-02/03/04/05/06 juntos: trigger de preço + matriz de transição de status + cobrança na transição + clamp em `preco_por_config`.
3. DIN-08: travar colunas de saldo.
4. DIN-09/10: webhook fail-closed, lock e valor conferido.
5. DIN-13: conciliação e lançar/zerar o saldo semeado antes de qualquer cliente real. Avaliar se `cobranca_ativa=true` precisa estar ligado agora.
