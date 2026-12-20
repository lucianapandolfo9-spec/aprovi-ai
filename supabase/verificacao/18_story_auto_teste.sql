-- Teste da migration 18 em banco LOCAL vazio (cria tabelas mínimas). Não rodar em produção.
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
end $$;
create schema posta_ai;
create table posta_ai.posts (id uuid primary key default gen_random_uuid(), brand_id uuid, titulo_interno text, formato text,
  status text, agendado_para timestamptz, post_origem_id uuid, canais_desligados text[]);
create table posta_ai.post_assets (post_id uuid, ordem int, tipo text, url text, duracao_seg numeric);
create table posta_ai.post_captions (post_id uuid, versao int, corpo text, autor text);
create function posta_ai.canais_da_marca(uuid, text) returns text[] language sql as $$ select array['instagram','facebook'] $$;
create function posta_ai.limite_story_ig_seg() returns numeric language sql as $$ select 60 $$;
create function posta_ai.proximo_horario_livre(uuid, text, timestamptz) returns timestamptz language sql as $$ select null::timestamptz $$;
\ir ../migrations/00000000000018_story_auto_so_de_reel.sql
\ir ../migrations/00000000000018_story_auto_so_de_reel.sql

do $$
declare b uuid := gen_random_uuid(); f uuid; r uuid; c uuid; l uuid; s uuid;
begin
  insert into posta_ai.posts(brand_id,titulo_interno,formato,agendado_para) values (b,'feed','feed',now()) returning id into f;
  insert into posta_ai.posts(brand_id,titulo_interno,formato,agendado_para) values (b,'reel','reel',now()) returning id into r;
  insert into posta_ai.posts(brand_id,titulo_interno,formato,agendado_para) values (b,'carrossel','carrossel',now()) returning id into c;
  insert into posta_ai.posts(brand_id,titulo_interno,formato,agendado_para) values (b,'longo','reel',now()) returning id into l;
  insert into posta_ai.post_assets values (f,0,'imagem','f.jpg',null),(r,0,'video','r.mp4',20),(c,0,'imagem','c.jpg',null),(l,0,'video','l.mp4',90);
  assert posta_ai.gerar_story_companheiro(f) is null, 'feed nao pode gerar story';
  assert posta_ai.gerar_story_companheiro(c) is null, 'carrossel nao pode gerar story';
  s := posta_ai.gerar_story_companheiro(r);
  assert s is not null, 'reel tem que gerar story';
  assert (select url from posta_ai.post_assets where post_id = s) = 'r.mp4', 'story leva o video do reel';
  assert posta_ai.gerar_story_companheiro(r) is null, 'nao duplica';
  s := posta_ai.gerar_story_companheiro(l);
  assert (select canais_desligados from posta_ai.posts where id = s) = array['instagram'], 'reel longo sai so no facebook';
  assert not has_function_privilege('anon','posta_ai.gerar_story_companheiro(uuid)','execute'), 'anon barrado';
  raise notice 'OK: 7 checagens';
end $$;
