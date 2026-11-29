-- Leva 2 · limite de tentativas no PIN de supervisor.
-- A pin_confere (0084) não tinha limite: qualquer operador logado testava as 10.000 combinações de
-- um PIN de 4 dígitos num laço. Agora: 5 erros por auth.uid() dentro de 15 min bloqueiam aquele
-- usuário por 15 min, e no bloqueio a resposta é "bloqueado" até com o PIN certo.
--
-- Por que não o rl_consumir (0077): ele é janela fixa de N s e LEVANTA exceção, o que desfaz o
-- próprio contador junto com a transação do chamador, conta acerto e erro igual e não tem "bloqueio
-- por 15 min a partir do 5º erro". Aqui só o erro conta e o retorno é um texto que a UI distingue.

create table if not exists public.pin_tentativas (
  uid uuid primary key,
  falhas int not null default 0,
  desde timestamptz not null default now(),   -- início da janela de 15 min dos erros
  bloqueado_ate timestamptz
);
alter table public.pin_tentativas enable row level security;
revoke all on public.pin_tentativas from public, anon, authenticated;
-- sem policy: ninguém lê nem escreve direto; só as funções abaixo (SECURITY DEFINER)

-- 'ok' | 'errado' | 'bloqueado'. Nunca devolve o PIN nem diz quantas tentativas faltam.
create or replace function public.pin_conferir(p_pin text)
 returns text language plpgsql volatile security definer set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_pin text;
  v_t pin_tentativas;
  v_falhas int;
begin
  if v_uid is null or not is_admin() then return 'errado'; end if;

  -- trava a linha do usuário: tentativas em paralelo não furam a contagem
  insert into pin_tentativas (uid) values (v_uid) on conflict (uid) do nothing;
  select * into v_t from pin_tentativas where uid = v_uid for update;

  if v_t.bloqueado_ate is not null and v_t.bloqueado_ate > now() then
    return 'bloqueado';
  end if;

  select pin_supervisor into v_pin from config_privada where id = 1;
  if v_pin is null or v_pin = '' or v_pin = coalesce(p_pin, '') then
    update pin_tentativas set falhas = 0, desde = now(), bloqueado_ate = null where uid = v_uid;
    return 'ok';
  end if;

  -- erro: janela de 15 min vencida (ou bloqueio anterior já cumprido) recomeça a contagem
  if v_t.bloqueado_ate is not null or v_t.desde < now() - interval '15 minutes' or v_t.falhas = 0 then
    v_falhas := 1;
    update pin_tentativas set falhas = 1, desde = now(), bloqueado_ate = null where uid = v_uid;
  else
    v_falhas := v_t.falhas + 1;
    update pin_tentativas set falhas = v_falhas where uid = v_uid;
  end if;

  if v_falhas >= 5 then
    update pin_tentativas set bloqueado_ate = now() + interval '15 minutes' where uid = v_uid;
    insert into audit_log (acao, alvo, dados)
      values ('pin_bloqueado', v_uid::text,
              jsonb_build_object('falhas', v_falhas, 'ate', now() + interval '15 minutes'));
    return 'bloqueado';
  end if;
  return 'errado';
end; $function$;
revoke all on function public.pin_conferir(text) from public, anon;
grant execute on function public.pin_conferir(text) to authenticated;

-- a RPC antiga passa pelo MESMO contador (senão o laço só trocaria de função). Vira volatile porque escreve.
create or replace function public.pin_confere(p_pin text)
 returns boolean language plpgsql volatile security definer set search_path to 'public'
as $function$
begin
  return pin_conferir(p_pin) = 'ok';
end; $function$;
revoke all on function public.pin_confere(text) from public, anon;
grant execute on function public.pin_confere(text) to authenticated;

notify pgrst, 'reload schema';
