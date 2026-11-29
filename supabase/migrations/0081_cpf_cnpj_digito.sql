-- 0081 · CPF e CNPJ com dígito verificador conferido NO BANCO.
-- O cadastro grava direto do navegador (insert em entregadores / estabelecimentos sob RLS), então a
-- checagem do form (lib/validacao.ts) não é proteção: quem chama a API do Supabase pula o form.
-- Mesmo algoritmo do lib/validacao.ts. Aceita com ou sem máscara (o app grava com máscara).
--   entregadores.cpf      → CPF válido (obrigatório)
--   estabelecimentos.cnpj → opcional; se vier, CNPJ (14) ou CPF de MEI (11) válido
-- Só confere quando o documento ENTRA ou MUDA: linha antiga com doc ruim não trava outros updates
-- (ex.: aprovação, saldo). Admin/sistema também passam pela regra: doc inválido é inválido pra todos.

create or replace function cpf_valido(p text) returns boolean
language plpgsql immutable as $$
declare
  c text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
  s int; r int; i int;
begin
  if length(c) <> 11 or c ~ '^(\d)\1{10}$' then return false; end if;
  s := 0;
  for i in 1..9 loop s := s + substr(c, i, 1)::int * (11 - i); end loop;
  r := (s * 10) % 11; if r = 10 then r := 0; end if;
  if r <> substr(c, 10, 1)::int then return false; end if;
  s := 0;
  for i in 1..10 loop s := s + substr(c, i, 1)::int * (12 - i); end loop;
  r := (s * 10) % 11; if r = 10 then r := 0; end if;
  return r = substr(c, 11, 1)::int;
end $$;

create or replace function cnpj_valido(p text) returns boolean
language plpgsql immutable as $$
declare
  c text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
  pesos1 int[] := array[5,4,3,2,9,8,7,6,5,4,3,2];
  pesos2 int[] := array[6,5,4,3,2,9,8,7,6,5,4,3,2];
  s int; r int; i int;
begin
  if length(c) <> 14 or c ~ '^(\d)\1{13}$' then return false; end if;
  s := 0;
  for i in 1..12 loop s := s + substr(c, i, 1)::int * pesos1[i]; end loop;
  r := s % 11; r := case when r < 2 then 0 else 11 - r end;
  if r <> substr(c, 13, 1)::int then return false; end if;
  s := 0;
  for i in 1..13 loop s := s + substr(c, i, 1)::int * pesos2[i]; end loop;
  r := s % 11; r := case when r < 2 then 0 else 11 - r end;
  return r = substr(c, 14, 1)::int;
end $$;

-- CNPJ (14 dígitos) ou CPF de MEI (11): igual ao validarCnpjOuCpf do app
create or replace function cnpj_ou_cpf_valido(p text) returns boolean
language sql immutable as $$
  select case when length(regexp_replace(coalesce(p, ''), '\D', '', 'g')) = 14 then cnpj_valido(p) else cpf_valido(p) end
$$;

create or replace function guard_doc_entregador() returns trigger
language plpgsql as $$
begin
  if (tg_op = 'INSERT' or new.cpf is distinct from old.cpf) and not cpf_valido(new.cpf) then
    raise exception 'CPF inválido' using errcode = '22023';
  end if;
  return new;
end $$;

drop trigger if exists trg_doc_entregador on entregadores;
create trigger trg_doc_entregador before insert or update of cpf on entregadores
  for each row execute function guard_doc_entregador();

create or replace function guard_doc_estabelecimento() returns trigger
language plpgsql as $$
begin
  if nullif(btrim(coalesce(new.cnpj, '')), '') is null then
    new.cnpj := null; -- campo opcional: vazio vira null (não "CNPJ inválido")
    return new;
  end if;
  if (tg_op = 'INSERT' or new.cnpj is distinct from old.cnpj) and not cnpj_ou_cpf_valido(new.cnpj) then
    raise exception 'CNPJ/CPF inválido' using errcode = '22023';
  end if;
  return new;
end $$;

drop trigger if exists trg_doc_estabelecimento on estabelecimentos;
create trigger trg_doc_estabelecimento before insert or update of cnpj on estabelecimentos
  for each row execute function guard_doc_estabelecimento();
