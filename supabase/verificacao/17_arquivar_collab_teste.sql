-- Teste da migration 17 (arquivar cliente + collab no painel). Roda num banco de TESTE,
-- depois da base, da 14 e da 17. Cada bloco levanta exceção se algo der errado.
-- Precisa de auth.email() controlável (no teste local: tabela auth.atual).

insert into posta_ai.brands (id, nome, handle) values
  ('00000000-0000-0000-0000-0000000000b1', 'Marca A', 'marca_a'),
  ('00000000-0000-0000-0000-0000000000b2', 'Marca B', 'marca_b');
insert into posta_ai.posts (id, brand_id, formato, status) values
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', 'reel',  'em_aprovacao'),
  ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000b1', 'story', 'em_aprovacao'),
  ('00000000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-0000000000b2', 'feed',  'em_aprovacao');

-- 1) sem login (anônimo) nada passa
delete from auth.atual;
do $$ begin
  begin perform public.posta_ai_admin_arquivar_brand('00000000-0000-0000-0000-0000000000b1', true); raise exception 'FALHA: anon arquivou';
  exception when others then if sqlerrm like 'FALHA%' then raise; end if; end;
  begin perform public.posta_ai_admin_set_colaboradores_post('00000000-0000-0000-0000-0000000000a1', array['x']); raise exception 'FALHA: anon mudou collab';
  exception when others then if sqlerrm like 'FALHA%' then raise; end if; end;
  if (select count(*) from public.posta_ai_admin_colaboradores_posts('00000000-0000-0000-0000-0000000000b1')) <> 0 then raise exception 'FALHA: anon leu collab'; end if;
end $$;

-- 2) admin
insert into auth.atual values ('luh@x.com');
do $$ declare v text[]; j jsonb; begin
  -- normaliza: tira @, espaço, maiúscula e repetida; tira a própria conta
  v := public.posta_ai_admin_set_colaboradores_post('00000000-0000-0000-0000-0000000000a1', array[' @RadioOiOi ', '@radiooioi', '@marca_a', 'pluri.art']);
  if v <> array['radiooioi', 'pluri.art'] then raise exception 'FALHA normalizar: %', v; end if;
  -- @ inválida e mais de 3 são recusadas
  begin perform public.posta_ai_admin_set_colaboradores_post('00000000-0000-0000-0000-0000000000a1', array['com espaço']); raise exception 'FALHA: aceitou invalida';
  exception when others then if sqlerrm like 'FALHA%' then raise; end if; end;
  begin perform public.posta_ai_admin_set_colaboradores_post('00000000-0000-0000-0000-0000000000a1', array['a','b','c','d']); raise exception 'FALHA: aceitou 4';
  exception when others then if sqlerrm like 'FALHA%' then raise; end if; end;
  -- padrão da marca + do post, sem repetir, cortado em 3
  perform public.posta_ai_admin_set_colaboradores_padrao('00000000-0000-0000-0000-0000000000b1', array['lotta', 'radiooioi']);
  j := public.posta_ai_admin_colaboradores_post('00000000-0000-0000-0000-0000000000a1');
  if j->'final' <> '["lotta", "radiooioi", "pluri.art"]'::jsonb then raise exception 'FALHA final: %', j; end if;
  -- story nunca leva
  j := public.posta_ai_admin_colaboradores_post('00000000-0000-0000-0000-0000000000a2');
  if j->'final' <> '[]'::jsonb then raise exception 'FALHA story: %', j; end if;
  if exists (select 1 from public.posta_ai_admin_colaboradores_posts('00000000-0000-0000-0000-0000000000b1') where post_id = '00000000-0000-0000-0000-0000000000a2')
    then raise exception 'FALHA: story na lista'; end if;
  -- vazio tira o collab
  v := public.posta_ai_admin_set_colaboradores_post('00000000-0000-0000-0000-0000000000a1', '{}');
  if v <> '{}' then raise exception 'FALHA limpar'; end if;
  -- arquivar e restaurar
  perform public.posta_ai_admin_arquivar_brand('00000000-0000-0000-0000-0000000000b2', true);
  if (select arquivada_em from posta_ai.brands where id = '00000000-0000-0000-0000-0000000000b2') is null then raise exception 'FALHA arquivar'; end if;
  perform public.posta_ai_admin_arquivar_brand('00000000-0000-0000-0000-0000000000b2', false);
  if (select arquivada_em from posta_ai.brands where id = '00000000-0000-0000-0000-0000000000b2') is not null then raise exception 'FALHA restaurar'; end if;
end $$;

-- 3) cliente: o token de uma marca só vê o collab dela
delete from auth.atual;
do $$ declare t text; n int; begin
  select secret_token into t from posta_ai.brands where id = '00000000-0000-0000-0000-0000000000b2';
  select count(*) into n from public.posta_ai_client_colaboradores(t) c
   join posta_ai.posts p on p.id = c.post_id where p.brand_id <> '00000000-0000-0000-0000-0000000000b2';
  if n <> 0 then raise exception 'FALHA: token viu collab de outra marca'; end if;
  begin perform public.posta_ai_client_colaboradores('token-errado'); raise exception 'FALHA: token errado passou';
  exception when others then if sqlerrm like 'FALHA%' then raise; end if; end;
end $$;

select 'ok: migration 17' as resultado;
