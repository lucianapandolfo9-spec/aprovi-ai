-- Teste da migration 16 (equipe). Cole INTEIRO no SQL Editor do Supabase e rode.
-- Ele aplica a migration, testa 9 casos e DESFAZ TUDO no fim (termina com um "erro" proposital).
-- Leia a linha RESULTADO: tem que vir
--   luciana admin=true ; luciana dona=true ; teste admin=true ; teste dona=false ;
--   teste libera outro=barrado ; estranho admin=false ; estranho le tabela=barrado ;
--   anonimo admin=barrado ; dona tira a si=barrado ; teste depois de tirado=false
begin;
-- 16: equipe com acesso total ao painel (14/12/2026)
-- Antes: posta_ai_is_admin() e as 3 regras de upload do Storage comparavam com o e-mail da Luciana.
-- Agora: lista posta_ai.equipe. Quem está ativo nela tem o mesmo acesso dela ao painel.
-- Só quem tem papel 'dona' libera ou tira gente. Não toca no hub.is_admin() (Hub Luh Panda).

create table if not exists posta_ai.equipe (
  email        text primary key check (email = lower(btrim(email)) and email like '%@%'),
  nome         text not null,
  papel        text not null default 'admin' check (papel in ('dona', 'admin')),
  ativo        boolean not null default true,
  liberado_por text,
  criado_em    timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
alter table posta_ai.equipe enable row level security;  -- sem policy: a API não lê nem grava direto
revoke all on posta_ai.equipe from anon, authenticated;

insert into posta_ai.equipe (email, nome, papel, liberado_por)
values ('lucianapandolfo9@gmail.com', 'Luciana', 'dona', 'migration 16')
on conflict (email) do nothing;

-- SECURITY DEFINER: a tabela é fechada; a função lê por dentro. Sempre coalesce (bug real de 29/07).
create or replace function public.posta_ai_is_admin()
returns boolean language sql stable security definer set search_path to ''
as $$
  select exists (
    select 1 from posta_ai.equipe e
    where e.ativo and e.email = lower(coalesce(auth.email(), ''))
  );
$$;

create or replace function public.posta_ai_is_dona()
returns boolean language sql stable security definer set search_path to ''
as $$
  select exists (
    select 1 from posta_ai.equipe e
    where e.ativo and e.papel = 'dona' and e.email = lower(coalesce(auth.email(), ''))
  );
$$;

-- Liberar / tirar acesso (só a dona). Tirar = ativo false (fica o histórico).
create or replace function public.posta_ai_equipe_liberar(p_email text, p_nome text)
returns void language plpgsql security definer set search_path to ''
as $$
begin
  if not public.posta_ai_is_dona() then raise exception 'sem permissao'; end if;
  insert into posta_ai.equipe (email, nome, liberado_por)
  values (lower(btrim(p_email)), btrim(p_nome), auth.email())
  on conflict (email) do update
    set ativo = true, nome = excluded.nome, liberado_por = excluded.liberado_por, atualizado_em = now();
end $$;

create or replace function public.posta_ai_equipe_tirar(p_email text)
returns void language plpgsql security definer set search_path to ''
as $$
begin
  if not public.posta_ai_is_dona() then raise exception 'sem permissao'; end if;
  if lower(btrim(p_email)) = lower(coalesce(auth.email(), '')) then raise exception 'a dona nao tira o proprio acesso'; end if;
  update posta_ai.equipe set ativo = false, atualizado_em = now() where email = lower(btrim(p_email));
end $$;

create or replace function public.posta_ai_equipe_listar()
returns table (email text, nome text, papel text, ativo boolean, criado_em timestamptz)
language sql stable security definer set search_path to ''
as $$
  select e.email, e.nome, e.papel, e.ativo, e.criado_em from posta_ai.equipe e
  where public.posta_ai_is_admin() order by e.papel, e.nome;
$$;

revoke all on function public.posta_ai_is_dona(), public.posta_ai_equipe_liberar(text, text),
  public.posta_ai_equipe_tirar(text), public.posta_ai_equipe_listar() from public, anon;
grant execute on function public.posta_ai_is_dona(), public.posta_ai_equipe_liberar(text, text), public.posta_ai_equipe_tirar(text),
  public.posta_ai_equipe_listar() to authenticated;

-- Storage: upload/troca/remoção de mídia passa a valer para a equipe
drop policy if exists "posta_ai admin upload" on storage.objects;
drop policy if exists "posta_ai admin update" on storage.objects;
drop policy if exists "posta_ai admin delete" on storage.objects;
create policy "posta_ai admin upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'posta-ai-media' and public.posta_ai_is_admin());
create policy "posta_ai admin update" on storage.objects for update to authenticated
  using (bucket_id = 'posta-ai-media' and public.posta_ai_is_admin());
create policy "posta_ai admin delete" on storage.objects for delete to authenticated
  using (bucket_id = 'posta-ai-media' and public.posta_ai_is_admin());

create temp table r(caso text, ok text) on commit drop; grant all on r to authenticated, anon;
set local role authenticated; select set_config('request.jwt.claims','{"email":"lucianapandolfo9@gmail.com","role":"authenticated"}',true);
insert into r select 'luciana admin', public.posta_ai_is_admin()::text;
insert into r select 'luciana dona', public.posta_ai_is_dona()::text;
select public.posta_ai_equipe_liberar('Teste.Equipe@Exemplo.com','Teste');
set local role authenticated; select set_config('request.jwt.claims','{"email":"teste.equipe@exemplo.com","role":"authenticated"}',true);
insert into r select 'teste admin', public.posta_ai_is_admin()::text;
insert into r select 'teste dona', public.posta_ai_is_dona()::text;
do $$ begin perform public.posta_ai_equipe_liberar('x@y.com','X'); insert into r values ('teste libera outro','PASSOU (ruim)'); exception when others then insert into r values ('teste libera outro','barrado'); end $$;
set local role authenticated; select set_config('request.jwt.claims','{"email":"estranho@exemplo.com","role":"authenticated"}',true);
insert into r select 'estranho admin', public.posta_ai_is_admin()::text;
do $$ begin perform count(*) from posta_ai.equipe; insert into r values ('estranho le tabela','LEU (ruim)'); exception when others then insert into r values ('estranho le tabela','barrado'); end $$;
reset role; set local role anon; select set_config('request.jwt.claims','{"role":"anon"}',true);
-- em producao o anon nem tem EXECUTE na funcao: "barrado" e o esperado (mais forte que false)
do $$ begin insert into r values ('anonimo admin', public.posta_ai_is_admin()::text); exception when insufficient_privilege then insert into r values ('anonimo admin','barrado'); end $$;
reset role;
set local role authenticated; select set_config('request.jwt.claims','{"email":"lucianapandolfo9@gmail.com","role":"authenticated"}',true);
do $$ begin perform public.posta_ai_equipe_tirar('lucianapandolfo9@gmail.com'); insert into r values ('dona tira a si','PASSOU-ruim'); exception when others then insert into r values ('dona tira a si','barrado'); end $$;
select public.posta_ai_equipe_tirar('teste.equipe@exemplo.com');
set local role authenticated; select set_config('request.jwt.claims','{"email":"teste.equipe@exemplo.com","role":"authenticated"}',true);
insert into r select 'teste depois de tirado', public.posta_ai_is_admin()::text;
reset role;
do $$ begin raise exception 'RESULTADO: %', (select string_agg(caso||'='||ok, ' ; ') from r); end $$;
