-- Onda 2 · bucket `comprovantes` privado (auditoria R7/R5: público, escrita em qualquer caminho, URL de foto arbitrária).
-- Upload: só o entregador da corrida, na pasta <pedido_id>/, enquanto a corrida está em andamento, até 5 MB, imagem.
-- Leitura: admin, entregador da corrida ou membro da loja do pedido, sempre por URL assinada.
-- Foto/assinatura gravada em `comprovantes` precisa ser do próprio storage e da pasta do pedido; senão vira null
-- (não trava a entrega: comprovante é prova, não condição).

update storage.buckets
   set public = false,
       file_size_limit = 5242880,
       allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
 where id = 'comprovantes';

create or replace function public.pode_subir_comprovante(p_pasta text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from pedidos p join entregadores e on e.id = p.entregador_id
     where p.id::text = p_pasta and e.profile_id = auth.uid()
       and p.status in ('aceito', 'a_caminho_coleta', 'coletado', 'a_caminho_entrega')
  );
$$;

create or replace function public.pode_ver_comprovante(p_pasta text)
returns boolean language sql stable security definer set search_path = public as $$
  select is_admin() or exists (
    select 1 from pedidos p
      left join entregadores e on e.id = p.entregador_id
     where p.id::text = p_pasta
       and (e.profile_id = auth.uid() or estab_membro_de(p.estabelecimento_id))
  );
$$;
revoke all on function public.pode_subir_comprovante(text), public.pode_ver_comprovante(text) from public, anon;
grant execute on function public.pode_subir_comprovante(text), public.pode_ver_comprovante(text) to authenticated;

drop policy if exists comprovante_insert_auth on storage.objects;
drop policy if exists comprovante_ins_entregador on storage.objects;
drop policy if exists comprovante_sel_partes on storage.objects;

create policy comprovante_ins_entregador on storage.objects for insert to authenticated
  with check (bucket_id = 'comprovantes' and public.pode_subir_comprovante((storage.foldername(name))[1]));

create policy comprovante_sel_partes on storage.objects for select to authenticated
  using (bucket_id = 'comprovantes' and public.pode_ver_comprovante((storage.foldername(name))[1]));

-- URL gravada no comprovante: só do nosso storage e da pasta do próprio pedido
create or replace function public.guard_comprovante_url()
returns trigger language plpgsql security invoker set search_path = public as $$
declare
  v_pref text := 'https://cqmxjzrukbagvkznrunt.supabase.co/storage/v1/object/public/comprovantes/' || new.pedido_id::text || '/';
begin
  if coalesce(new.foto_url, '') <> '' and (left(new.foto_url, length(v_pref)) <> v_pref or new.foto_url ~ '(\.\.|[?#\s])') then
    new.foto_url := null;
  end if;
  if coalesce(new.assinatura_url, '') <> '' and (left(new.assinatura_url, length(v_pref)) <> v_pref or new.assinatura_url ~ '(\.\.|[?#\s])') then
    new.assinatura_url := null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_comprovante_url on public.comprovantes;
create trigger trg_guard_comprovante_url before insert or update on public.comprovantes
  for each row execute function public.guard_comprovante_url();
