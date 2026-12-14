-- Depois que a migration 16 estiver aplicada: libera a equipe da Lotta (acesso total ao painel).
insert into posta_ai.equipe (email, nome, papel, liberado_por) values
  ('thiagocelestino.pratis@gmail.com', 'Thiago Pratis', 'admin', 'lucianapandolfo9@gmail.com'),
  ('i_s_abella@yahoo.com.br', 'Isabella', 'admin', 'lucianapandolfo9@gmail.com')
on conflict (email) do update set ativo = true, atualizado_em = now();
select email, nome, papel, ativo from posta_ai.equipe order by papel, nome;
