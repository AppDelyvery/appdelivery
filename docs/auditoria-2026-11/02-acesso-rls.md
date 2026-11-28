# 02 - Auditoria de ACESSO (RLS, grants, SECURITY DEFINER, storage, realtime)

Data: 28/11/2026. Banco vivo (Supabase). Prova: `node scripts/audit/sandbox.mjs` (set local role + jwt claims, ROLLBACK sempre). Nenhuma escrita persistiu. Nenhum segredo/PII real neste documento (ids de teste truncados; códigos e tokens mascarados).
Fora de escopo (outro agente): saldos, saques, recarga como DINHEIRO. Onde um achado de acesso vira dinheiro, está marcado.

Base: 26 relações em `public`; 24 com RLS ligado; sem RLS: `spatial_ref_sys` e as views PostGIS `geography_columns`/`geometry_columns`. `anon` e `authenticated` têm SIUD de tabela em TODAS (grant padrão Supabase; a defesa é só a policy, não há ACL por coluna). 70 funções próprias em `public`, 69 SECURITY DEFINER.
Dados no banco: 233 profiles (201 estabelecimento, 30 entregador, 2 admin), 0 linhas em `estabelecimento_membros`, 9 pedidos. Cenários que exigem papel/dado inexistente foram montados DENTRO da transação do sandbox (rolled back).

## Resumo dos achados

| ID | Sev | Em 1 linha |
|---|---|---|
| ACE-01 | CRÍTICO | Qualquer logado se auto-aprova entregador (INSERT em `entregadores` com status `aprovado`, rating 5, 999 entregas), pulando a verificação de antecedentes |
| ACE-02 | CRÍTICO | `confirmar_recarga` sem checagem + lojista INSERE a própria recarga: crédito falso de R$ 100.000 |
| ACE-03 | CRÍTICO | Entregador LÊ `codigo_entrega`, zera código/tentativas e edita preço do pedido atribuído: prova de entrega e pagamento burlados |
| ACE-04 | ALTO | `operador` vira `admin` sozinho (guard libera quem `is_admin()`, e `is_admin` inclui operador) |
| ACE-05 | ALTO | `push_dispatch_secret` legível por anon abre `subs_do_evento` (endpoints+chaves de push de qualquer usuário) e `limpar_push_mortas` (apaga subscriptions) |
| ACE-06 | ALTO | Lojista edita livre a própria linha de `estabelecimentos`: reativa-se após suspensão, forja rating, aponta `webhook_url` para IP interno (SSRF via pg_net) |
| ACE-07 | MÉDIO | Entregador edita `abandonos`/`cancel_pos_aceite` (zera penalidade do ranking) e troca veículo/placa/CNH sem reverificar |
| ACE-08 | MÉDIO | Disputa aberta em pedido de OUTRO lojista, já com `status='resolvida'` e `valor_reembolso` |
| ACE-09 | MÉDIO | Membro comum (papel `operador` da loja) lê `webhook_secret` (policy devolve todas as colunas) |
| ACE-10 | MÉDIO | `estab_do_usuario()` = `union all ... limit 1` sem ordem: dono de uma loja E membro de outra opera na loja errada |
| ACE-11 | MÉDIO | RPCs por token (avaliar/disputa/chat): sem limite, sem checar estado do pedido, disputa aceita 50 000 caracteres |
| ACE-12 | MÉDIO | `get_rastreio_publico` entrega nome+placa do entregador, coordenadas EXATAS de entrega e `codigo_entrega` para sempre (token não expira) |
| ACE-13 | MÉDIO | Realtime: canal público `pedido:{token}` sem autorização; `realtime.messages` com RLS e ZERO policies; publicação `supabase_realtime` vazia |
| ACE-14 | MÉDIO | Storage: bucket `comprovantes` PÚBLICO; qualquer logado grava em qualquer caminho, sem limite de tamanho/MIME; CNH/selfie NÃO pode ir aí |
| ACE-15 | MÉDIO | `ofertar_proximo`, `processar_ofertas`, `liberar_aceites_travados` executáveis por QUALQUER logado; `detectar_pedidos_em_risco`, `recalcular_ratings`, `notificar_evento` por anon |
| ACE-16 | MÉDIO | `find_entregadores_proximos` executável por anon: nome + distância de entregador online (trilateração = localização de pessoa) |
| ACE-17 | BAIXO | Funções SECURITY DEFINER sem `search_path` fixo; EXECUTE padrão para PUBLIC |
| ACE-18 | BAIXO | `net.http_*` executáveis por anon/authenticated; `spatial_ref_sys` gravável (risco já aceito, 0070) |
| ACE-19 | BAIXO | `definir_operador` quebrada (erro de tipo enum): ninguém cria operador pela RPC |
| ACE-20 | BAIXO | `registrar_entrega/coleta` aceita qualquer URL de foto (inclusive externa), renderizada na página do cliente |
| ACE-21 | BAIXO | `chaves_api`: hash SHA-256 sem sal (ok pela entropia), sem rate limit; `cotar/status_via_api` ignoram `estabelecimentos.ativo` |

Já provado antes (só citado): `config_read using true` expõe a config inteira, incluindo `push_dispatch_secret`, ao anon (0010); entregador e lojista dão UPDATE no próprio saldo.

## Matriz tabela x acesso

Legenda: r = leitura, w = escrita (I/U/D). "outro" = outro lojista / outro entregador. r0 = 0 linhas (provado no sandbox).

| Tabela | RLS | anon | dono | outro | Observação |
|---|---|---|---|---|---|
| profiles | on | r0 / w0 | r/U próprio, I próprio (guard barra admin/operador) | r0 | `role` revertido em UPDATE comum; operador sobe a admin (ACE-04) |
| estabelecimentos | on | r0 | r/ALL próprio (colunas livres, ACE-06); membro: r de todas as colunas (ACE-09) | r0 | admin/operador leem todos |
| estabelecimento_membros | on | r0 | só admin (ALL) | r0 | `definir_membro` exige `estab_pleno` |
| entregadores | on | r0 | ALL próprio (INSERT livre, ACE-01; UPDATE parcial, ACE-07) | r0 | guard só em UPDATE |
| entregador_documentos | on | r0 | ALL próprio (url livre) | r0 | tabela vazia; upload na UI é simulado |
| verificacoes | on | r0 | só admin | r0 (lojista e entregador veem 0) | ok |
| pedidos | on | r0 | estab/membro: r/I/U; entregador atribuído: r/U de QUALQUER coluna (ACE-03) | r0 | sem WITH CHECK por coluna |
| ofertas | on | r0 | só admin | r0 | acesso por RPC |
| mensagens | on | r0 (escreve via RPC token) | partes: r/I; autor_papel travado | spoof barrado | ok |
| disputas | on | r0 (escreve via RPC token) | partes r; I com `aberta_por=uid` sem checar o pedido (ACE-08) | I em pedido alheio | |
| comprovantes | on | r0 | só admin | r0 | anon vê só pela RPC de rastreio |
| rastreios | on | r0 | só admin | r0 | |
| avaliacoes | on | r0 (escreve via RPC) | só admin | r0 | |
| cancelamentos | on | r0 | só admin | r0 | |
| pagamentos | on | r0 | só admin | r0 | |
| carteira_transacoes | on | r0 | só admin (lojista lê por RPC) | r0 | |
| recargas | on | r0 | pleno: r/I (I livre, ACE-02) | r0 | |
| saques | on | r0 | entregador: r | r0 | dinheiro: outro agente |
| chaves_api | on | r0 | pleno ALL (membro comum r0) | r0 | hash SHA-256 |
| push_subscriptions | on | r0 (mas ACE-05 via RPC) | ALL próprio | r0 | |
| consentimentos | on | r0 | r próprio; I só por RPC | r0 | |
| comunicados | on | r por alvo=todos | admin ALL; leitura por papel | n/a | |
| config | on | r TOTAL (true) | admin U | r TOTAL | já provado |
| spatial_ref_sys | off | SIUD | n/a | n/a | risco aceito (0070) |
| geography/geometry_columns | off (views PostGIS) | r | n/a | n/a | sem dado de negócio |

---

## ACE-01 - CRÍTICO - Auto-aprovação de entregador

**O que é:** `entreg_owner_all` é `FOR ALL` com `WITH CHECK (profile_id = auth.uid() OR is_admin())`. O trigger `trg_guard_entregador` existe só para `UPDATE`. Não há guard de `INSERT`: o cliente escolhe `status`, `rating` e `total_entregas`.
**Cenário:** alguém cria conta e faz `insert into entregadores (..., status='aprovado', rating=5, total_entregas=999)` pelo PostgREST. Passa direto por `aceitar_corrida` e `listar_corridas_disponiveis`, recebe oferta e coleta carga e dados de clientes (endereço, telefone) sem antecedente checado. Quebra o diferencial de venda ("todo entregador é verificado").
**PROVA:** `--as <uuid lojista 16c0...>`
```
insert into entregadores (profile_id,nome,cpf,vehicle_type,status,rating,total_entregas)
 values (<self>,'Teste Audit','000...','moto','aprovado',5,999) returning status,rating,total_entregas;
-> OK INSERT rows=1 {"status":"aprovado","rating":"5.0","total_entregas":999}
```
**Onde:** `0002_rls.sql` (`entreg_owner_all`); trigger só `BEFORE UPDATE` (`guard_entregador_update`).
**Correção sugerida:** separar policies: INSERT com `WITH CHECK (profile_id=auth.uid() AND status='cadastro' AND rating=5 AND total_entregas=0 ...)`, ou trigger `BEFORE INSERT` que força `status`, `rating`, `total_entregas`, `saldo`, `abandonos`; DELETE só admin.

## ACE-02 - CRÍTICO - Recarga forjada vira saldo (`confirmar_recarga`)

**O que é:** `confirmar_recarga(p_asaas_id)` é SECURITY DEFINER, sem `auth.uid()`/papel/segredo, com EXECUTE para `anon` e `authenticated` (default PUBLIC). Credita `saldo_carteira` e grava `carteira_transacoes`. Como `recargas_own_ins` deixa o lojista pleno inserir a linha da própria recarga (valor e `asaas_payment_id` livres), basta inserir e "confirmar".
**Cenário:** lojista insere recarga de R$ 100.000 com id inventado, chama a RPC e ganha saldo para gerar entregas (que viram pagamento real a entregadores). Também serve com recarga REAL pendente: quem souber o `asaas_payment_id` (até anon) credita sem o Asaas ter confirmado.
**PROVA:** `--as <uuid lojista 219b...>` (saldo antes 1 093,23)
```
insert into recargas (estabelecimento_id,valor,asaas_payment_id) values (<propria>,100000,'pay_forjado_audit');
select confirmar_recarga('pay_forjado_audit');      -> "ok"
select saldo_carteira ...;                          -> 101093.23
select confirmar_recarga('pay_forjado_audit');      -> "ja-creditada"
```
**Onde:** função `confirmar_recarga` (SECURITY DEFINER, sem config, anon com EXECUTE); policy `recargas_own_ins`.
**Correção sugerida:** revogar EXECUTE de `anon, authenticated` (chamar só com service_role no webhook do Asaas); remover `recargas_own_ins` (criar recarga só por RPC/servidor, `status='pendente'` forçado); `set search_path=public`.
(O dinheiro em si é do agente de saldos; o furo de ACESSO é este.)

## ACE-03 - CRÍTICO - Entregador lê o código de entrega e edita o pedido atribuído

**O que é:** `pedidos_party_upd` deixa o entregador atribuído (e o lojista) dar UPDATE em QUALQUER coluna do pedido; o SELECT também devolve `codigo_entrega`. O guard só proíbe mudar `status` para coletado/entregue direto. `registrar_entrega` só valida o código `if v_cod is not null`.
**Cenário:** o código de 4 dígitos prova que o destinatário recebeu. O entregador lê `codigo_entrega` na própria linha (ou o zera), conclui a entrega sem estar no destino e ainda sobe `preco_entregador` antes de `creditar_entregador` pagar.
**PROVA:** `--as <uuid entregador 2ac3...>`, pedido atribuído em `a_caminho_entrega` (montado em transação rolled back)
```
select codigo_entrega,codigo_tentativas from pedidos where id=<seu>;      -> "80**", 0   (lido direto)
update pedidos set codigo_entrega=null, codigo_tentativas=0, preco_entregador=999, preco_total=1
 where id=<seu> returning ...;                                            -> OK rows=1 {null, 999.00, 1.00}
select registrar_entrega(<seu>,'http://evil.example/x.jpg',null,null);    -> "ok"
```
Reatribuir o pedido a outro entregador falhou (RLS): é o único freio.
**Onde:** `pedidos_party_upd` (0002_rls.sql), `registrar_entrega`.
**Correção sugerida:** UPDATE direto de `pedidos` só para admin; mudança de parte passa por RPC (aceitar/cancelar/registrar_*). Ou `BEFORE UPDATE` que reverte `codigo_entrega, codigo_tentativas, preco_*, tracking_token, entregador_id, estabelecimento_id` para não-admin. Tirar `codigo_entrega` do SELECT do entregador. `registrar_entrega`: exigir código sempre (`v_cod is null` = erro).

## ACE-04 - ALTO - `operador` se promove a `admin`

**O que é:** `guard_profile_role` retorna cedo para `is_admin()`, e `is_admin()` = `role in ('admin','operador')`. `profiles_self_upd` permite o UPDATE da própria linha.
**Cenário:** conta de operador (suporte, com poderes já amplos) sobe para `admin` quando quiser, sem trilha nem aprovação.
**PROVA:** (profile de teste promovido a operador dentro da transação) `--as <esse uuid>`
```
update profiles set role='admin' where id=<self> returning role;   -> {"role":"admin"}
select is_admin();                                                  -> true
```
Para papéis comuns o guard funciona: `--as <lojista>` `update profiles set role='admin' ...` -> role continua `estabelecimento` (revertido em silêncio); INSERT com role privilegiado -> exceção (trigger anexado em INSERT e UPDATE).
**Onde:** `guard_profile_role` (trigger `trg_guard_profile_role`).
**Correção sugerida:** o guard libera só `role='admin'` (não `is_admin()`) e só `auth.uid() is null` (service) cria admin; operador nunca altera `role`. Separar `is_admin()` de `is_operador()` onde o poder deve diferir.

## ACE-05 - ALTO - Segredo de push legível por anon, RPCs de push abertas

**O que é:** o segredo vem de `config` (legível por anon, já provado). Com ele `subs_do_evento` (SECURITY DEFINER, EXECUTE anon) devolve `endpoint, p256dh, auth` de qualquer usuário e `limpar_push_mortas` apaga subscriptions por endpoint. `notificar_evento` (anon, sem checagem) faz `net.http_post` ao `push_dispatch_url` com o segredo no header, para `tipo/id` escolhidos pelo chamador.
**Cenário:** anon obtém o mapeamento pedido -> inscrição de push de lojista/membros; derruba notificações de todos (delete); dispara notificações falsas pela URL de despacho.
**PROVA:** `--as anon`
```
select count(*),bool_and(p256dh is not null and auth is not null)
  from subs_do_evento((select push_dispatch_secret from config where id=1),'status',<pedido>);
-> linhas=4, tem_chaves=true
select limpar_push_mortas(secret, array(<esses endpoints>));  -> ok
(como postgres) count(push_subscriptions): 7 -> 3
```
**Onde:** `subs_do_evento`, `limpar_push_mortas`, `notificar_evento`, `config_read` (0010).
**Correção sugerida:** tirar o segredo de `config` (Vault/env do servidor) e restringir `config_read` às colunas públicas (preços); revogar EXECUTE das 3 RPCs de `anon/authenticated`, deixando só `service_role`.

## ACE-06 - ALTO - Lojista edita colunas administrativas da própria loja

**O que é:** `estab_owner_cud` é `ALL` sem guard de coluna (o saldo já foi provado por outro lado).
**Cenário:** (a) admin suspende (`ativo=false`) e o lojista dá `update ... set ativo=true`; (b) `rating=5`; (c) `webhook_url='http://169.254.169.254/...'`: o trigger `disparar_webhook` faz `net.http_post` da infra do banco para qualquer URL, sem passar pela `salvar_webhook`.
**PROVA:** `--as <lojista 219b...>`
```
update estabelecimentos set ativo=true, rating=5, webhook_url='http://169.254.169.254/latest/meta-data/'
 where profile_id=<self> returning ativo,rating,webhook_url;  -> OK rows=1
```
**Onde:** `estab_owner_cud`; `disparar_webhook` (SECURITY DEFINER, search_path public, extensions).
**Correção sugerida:** guard `BEFORE UPDATE` (como o de entregador) revertendo `ativo, rating, plano, saldo_carteira, cnpj` para não-admin; `webhook_url` só pela RPC com validação (https, bloquear IP privado/link-local/localhost) e `revoke update(webhook_url, webhook_secret)` de `authenticated`.

## ACE-07 - MÉDIO - Entregador edita ranking e cadastro sem reverificar
`guard_entregador_update` reverte só `status`, `rating`, `total_entregas`, `asaas_subconta_id`. Ficam livres: `abandonos`, `cancel_pos_aceite` (o despacho multiplica a distância por `1 + 0.12*(abandonos+cancel_pos_aceite)`; zerar melhora a fila), `vehicle_type`, `placa`, `cnh_categoria`, `cpf`, `nome`.
**PROVA:** `--as <entregador 2ac3...>` (abandonos 3 e cancel 2 montados antes): `update entregadores set abandonos=0, cancel_pos_aceite=0, vehicle_type='van', placa='ZZZ0Z00', cnh_categoria='E' ... returning` -> `{0,0,"van","ZZZ0Z00"}`.
**Correção:** reverter também `abandonos, cancel_pos_aceite, cpf, nome`; mudança de `vehicle_type/placa/cnh` volta o status para `em_verificacao`.

## ACE-08 - MÉDIO - Disputa em pedido de terceiros, já "resolvida"
`disputa_party_ins` só confere `aberta_por = auth.uid()`; não confere que o autor é parte do `pedido_id`, nem restringe `status/resolucao/valor_reembolso`.
**PROVA:** `--as <lojista 219b...>` insert em `disputas` no pedido de OUTRO lojista com `status='resolvida', valor_reembolso=500, resolucao='ok'` -> OK; lido depois como postgres: 1 linha, `valor_reembolso=500`. O dono do pedido passa a ver a disputa (`disputa_party_sel`).
**Correção:** `WITH CHECK` com EXISTS de parte do pedido + `status='aberta' and resolucao is null and valor_reembolso is null`; ideal: abrir só por RPC.

## ACE-09 - MÉDIO - `webhook_secret` visível a membro comum
`estab_member_sel` devolve a linha inteira de `estabelecimentos` a qualquer membro ativo.
**PROVA:** (membro papel `operador` simulado, sem loja própria) `--as <uuid>`: `estab_pleno()=false`, `select webhook_secret ...` devolve o segredo (valor de teste). `chaves_api` e `recargas` corretamente 0 linhas; UPDATE em `estabelecimentos` por membro -> 0 linhas. Membro comum lê os 9 pedidos da loja e consegue `update pedidos set descricao=...` (ok pelo desenho, mas ver ACE-03: o mesmo UPDATE vale para preço/código).
**Correção:** view `estabelecimentos_publico` para membros (sem `webhook_secret`, e sem `saldo_carteira` se não for gerente), ou `revoke select(webhook_secret)` + RPC para o pleno.

## ACE-10 - MÉDIO - `estab_do_usuario()` ambígua
`select id from estabelecimentos where profile_id=auth.uid() union all select estabelecimento_id from estabelecimento_membros ... limit 1`, sem `order by`. `estab_pleno()` é "dono de ALGUMA loja OU gerente de alguma".
**PROVA:** usuário dono da própria loja e membro `operador` de outra: `estab_do_usuario()` = loja onde é membro? `false`; `estab_pleno()` -> `true` (por ser dono); `criar_chave_api('x')` retornou `appdly_live_...` (criada na loja PRÓPRIA, não na do contexto). No caso inverso (gerente de A, dono de B) a ordem do Postgres decide a loja.
**Correção:** o app envia a loja ativa (`p_estab`) e as funções validam `estab_membro_de(p_estab)` + papel NAQUELA loja; `estab_pleno(p_estab)`.

## ACE-11 - MÉDIO - RPCs por token sem limite nem validação de estado
- `avaliar_por_token`: aceita qualquer pedido em qualquer status (testado em `buscando`, sem entregador); sobrescreve (`on conflict ... do update`), então quem tem o link reescreve a nota quantas vezes quiser; recalcula `entregadores.rating` na hora.
- `abrir_disputa_rastreio`: `p_tipo` livre; `p_descricao` sem teto (50 000 caracteres aceitos); 2 disputas seguidas no mesmo pedido, inclusive pedido nunca entregue.
- `enviar_mensagem_rastreio`: teto de 1 000 ok, mas sem rate limit e em qualquer status. O anti-spoof vale: o papel `cliente_final` é fixo na função, não dá para escolher.
**PROVA:** `--as anon` (token de pedido `buscando`): `avaliar_por_token -> ok` x2; `abrir_disputa_rastreio(..., repeat('x',50000)) -> ok` x2; depois como postgres: avaliacoes=1 (sobrescrita), disputas=2, `max(length(descricao))=50000`, mensagens anon=1.
Token: `tracking_token uuid default gen_random_uuid()` (122 bits, não adivinhável por força bruta); anon não lê `pedidos` direto (0 linhas).
**Correção:** só aceitar nota/disputa com `status='entregue'` (disputa também em `cancelado`), limite de tamanho (até 2 000), `tipo` em lista, 1 disputa aberta por pedido, rate limit (Edge/Upstash) por IP+token, e expirar o token (ACE-12).

## ACE-12 - MÉDIO (LGPD) - Página pública vaza identidade e endereço sem prazo
`get_rastreio_publico` devolve: nome do entregador, placa, veículo, rating, coordenadas exatas de coleta e de entrega, posição ao vivo, `codigo_entrega`, URL de foto e assinatura. Não vaza telefone nem nome/endereço textual do cliente, mas lat/lng de entrega equivale à casa do cliente.
**PROVA:** `--as anon` com token de pedido já `entregue` em jul/2026: retorna tudo isso, `codigo_entrega` incluso, 5 meses depois.
**Correção:** expirar o token (ex.: entregue_at + 24 h, depois a RPC devolve nada), devolver só primeiro nome + 3 últimos dígitos da placa, arredondar lat/lng de entrega após concluir, não devolver `codigo_entrega` depois de `entregue`.

## ACE-13 - MÉDIO - Realtime sem autorização
O canal é `pedido:{tracking_token}` (`lib/realtime.ts`; entregador, lojista e cliente usam o token) e o código usa canais PÚBLICOS (`private:true` não setado). `realtime.messages` tem RLS ligado e 0 policies; isso só barraria canais privados. Como os canais são públicos, quem tem a anon key (pública) e o token escuta e INJETA `pos` (qualquer lat/lng) no mapa do lojista e do cliente. O token circula em link de WhatsApp, no payload de webhook e na resposta da API.
Além disso `supabase_realtime` não publica nenhuma tabela (`pg_publication_tables` vazia); `useStatusPedido` (postgres_changes em `pedidos`) fica sem evento. Não é furo, é bug que pode levar alguém a "consertar" publicando `pedidos` inteiro; aí o RLS de `pedidos` vira a defesa e deve ser retestada.
**PROVA:** só código + catálogo (`realtime.messages` relrowsecurity=true; `pg_policies` do schema realtime = 0).
**Correção:** canais `private: true` + policy em `realtime.messages` (topic = `pedido:` || token, com vínculo via `pedidos`), ou broadcast server-side assinado. Token com expiração (ACE-12).

## ACE-14 - MÉDIO - Storage `comprovantes`
`storage.buckets`: `comprovantes` public=true, sem `file_size_limit`, sem `allowed_mime_types`. `storage.objects`: única policy `comprovante_insert_auth` (INSERT, `authenticated`, `bucket_id='comprovantes'`), sem exigir que a pasta seja um pedido do usuário.
- Qualquer conta logada (basta cadastrar) grava QUALQUER arquivo/tamanho em QUALQUER caminho, inclusive `<pedido-de-outro>/entrega-....jpg` (provado).
- Sem policy de SELECT/UPDATE/DELETE: listar não dá; leitura é pública por URL. O nome tem `Date.now()`, então o `upsert:true` do app funciona.
- Fotos de entrega/assinatura (dado pessoal: porta, rosto, assinatura) ficam em URL pública; só o UUID do pedido + ms do upload protegem.
- Documentos do entregador (CNH, CRLV, selfie): hoje o upload na UI é simulado (`setCnhUp(true)` no clique) e `entregador_documentos` está vazia, então nada vazou. Quando virar real, NÃO pode usar este bucket.
**PROVA:** catálogo + `--as <lojista> insert into storage.objects(bucket_id,name,owner)` -> OK rows=1 (rollback); `storage.objects` como anon -> 0 linhas.
**Correção:** bucket privado + `createSignedUrl` curto para comprovantes; policy INSERT com `(storage.foldername(name))[1]` restrito aos pedidos do entregador atribuído; limite 5 MB e `image/jpeg,image/png`; bucket separado `documentos-entregador`, privado, leitura só admin e dono, com retenção definida (LGPD).

## ACE-15 - MÉDIO - RPCs operacionais sem checagem de papel
| Função | anon | authenticated | checa papel |
|---|---|---|---|
| `ofertar_proximo(pedido)` | negado | sim | não |
| `processar_ofertas()` | negado | sim | não |
| `liberar_aceites_travados()` | negado | sim | não |
| `detectar_pedidos_em_risco()` | SIM | sim | não |
| `recalcular_ratings()` | SIM | sim | não |
| `notificar_evento(tipo,id)` | SIM | sim | não |

Cenário: qualquer lojista chama `ofertar_proximo` em loop no pedido de OUTRO lojista (não há trava de "já existe oferta ativa para este pedido", só a de entregador ocupado), gerando ofertas/push em massa; `liberar_aceites_travados` adiantado do cron derruba aceites com GPS 120 s parado e soma `abandonos` ao entregador (penaliza ranking); `detectar_pedidos_em_risco` com `sla_buscando_cancel_min>0` auto-cancela e estorna.
**PROVA:** `--as anon detectar_pedidos_em_risco()` -> `0` (executou; hoje nada atingido). `--as <lojista> ofertar_proximo(<pedido de outro>)` -> `null` (sem entregador online, mas permitido); `processar_ofertas() -> 0`, `liberar_aceites_travados() -> 0`. `--as anon ofertar_proximo` -> `42501 permission denied` (correto).
**Correção:** `revoke execute ... from public, anon, authenticated` e deixar só `service_role` (cron/edge); `ofertar_proximo` checa `auth.uid()` do estabelecimento dono ou admin.

## ACE-16 - MÉDIO - Localização de entregadores para anon
`find_entregadores_proximos(lng, lat, raio_m)` (SECURITY DEFINER, sem search_path, EXECUTE anon): devolve `id, nome, metros` de todo entregador online e aprovado dentro do raio. Três chamadas com pontos diferentes dão a posição por trilateração.
**PROVA:** `--as anon select * from find_entregadores_proximos(-46.63,-23.55,5000000)` -> executa (0 linhas: nenhum entregador online no momento da auditoria, então sem dado para mostrar). Raio sem teto.
**Correção:** revogar de anon/authenticated (uso interno do despacho) ou exigir admin e limitar `p_raio_m`.

## ACE-17 - BAIXO - `search_path` e EXECUTE padrão
Sem `search_path` fixo (SECURITY DEFINER): `abrir_disputa_rastreio, aceitar_corrida, auth_role, avaliar_por_token, cobrar_pedido, confirmar_recarga, creditar_entregador, definir_operador, enviar_mensagem_rastreio, estornar_pedido, finalizar_saque, find_entregadores_proximos, get_rastreio_publico, guard_pedido_status, guard_profile_role, is_admin, ler_mensagens_rastreio, recalcular_ratings, registrar_coleta, registrar_entrega` e triggers `trg_*`. `anon/authenticated` não criam objetos em `public` (`has_schema_privilege create = false`) e o PostgREST fixa o path, então hoje não explora; mas `is_admin()`/`auth_role()` são a base de todas as policies. Nenhum SECURITY DEFINER auditado confia em parâmetro para identidade (usam `auth.uid()` ou token/segredo), exceto ACE-02/05/15/16. As funções de admin (`admin_*`, `resolver_disputa`, `definir_subconta_entregador`, `enviar_comunicado`, `listar_operadores`) devolvem "nao-autorizado"/exceção para lojista (provado).
**Correção:** `alter function ... set search_path = public, pg_temp` em todas; `alter default privileges ... revoke execute on functions from public` e `grant` explícito por função.

## ACE-18 - BAIXO - Superfície herdada
`net.http_get/post/delete/collect_response` com EXECUTE para anon e authenticated (o schema `net` normalmente não é exposto pelo PostgREST; confirmar em Settings > API > Exposed schemas). `spatial_ref_sys` SIUD para anon (0070, risco aceito pelo dono).

## ACE-19 - BAIXO - `definir_operador` não funciona
`update profiles set role = case when p_ativar then 'operador' else 'estabelecimento' end` -> `42804: column "role" is of type user_role but expression is of type text` (provado com admin). A RPC checa `is_admin()` corretamente, mas sempre falha; operador só nasce por SQL hoje. Corrigir com cast `::user_role` (e, ao corrigir, aplicar ACE-04: operador não pode rebaixar admin).

## ACE-20 - BAIXO - URL de foto arbitrária
`registrar_entrega(p_foto_url, p_assinatura_url)` / `registrar_coleta` gravam qualquer texto em `comprovantes`. Provado: `http://evil.example/x.jpg` -> `ok`. A URL volta ao cliente em `get_rastreio_publico` e é renderizada como imagem (rastreio de IP do cliente, conteúdo ofensivo). **Correção:** exigir o prefixo `.../storage/v1/object/public/comprovantes/<pedido>/`.

## ACE-21 - BAIXO - `chaves_api`
Hash `sha256(key)` sem sal; chave `appdly_live_` + 24 bytes aleatórios (192 bits), então força bruta é inviável; a chave só é retornada na criação; tabela legível só por pleno (membro comum: 0 linhas). Faltam: rate limit nas RPCs por chave (anon) e `cotar_via_api/status_via_api` não checam `estabelecimentos.ativo` (só `criar_pedido_via_api` checa). `criar_pedido_via_api` passa `paradas_extras`/`minutos_espera` do JSON sem piso (valor negativo abre risco de preço; ver agente de dinheiro).

---

## O que foi testado e NÃO achou problema
- anon: `pedidos, entregadores, estabelecimentos, profiles, verificacoes, entregador_documentos, mensagens, comprovantes, chaves_api, rastreios, push_subscriptions` -> 0 linhas; INSERT direto em `pedidos` -> RLS violation; `storage.objects` -> 0.
- Lojista A vs lojista B: `pedidos, entregadores, mensagens, disputas (leitura), comprovantes, chaves_api, recargas, verificacoes, entregador_documentos` -> 0 linhas de terceiros; `estabelecimentos` só a própria; `profiles` só o próprio.
- Entregador: vê só o próprio `entregadores` (1), os próprios pedidos (6), nenhum `estabelecimentos/verificacoes/chaves_api/avaliacoes`; não reatribui pedido nem insere mensagem de papel alheio; DELETE da própria linha barrado só pela FK.
- Chat anti-spoof: lojista inserindo `autor_papel='cliente_final'` ou 'estabelecimento' em pedido alheio -> RLS violation; `pin_autor_mensagem` fixa `autor_id=auth.uid()`.
- `guard_profile_role` para papéis comuns: promoção a admin revertida em UPDATE; INSERT com admin/operador barrado.
- `admin_cancelar_pedido`, `resolver_disputa`, `definir_subconta_entregador`, `definir_operador`, `enviar_comunicado`, `listar_operadores` chamados por lojista -> "nao-autorizado"/"so-admin"/exceção.
- `chaves_api`: hash armazenado, não texto puro.
- Não testado (limitação): Realtime e Storage via API HTTP real (proibido escrever em produção); só catálogo + SQL equivalente no sandbox.
