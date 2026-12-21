// Teste da migration 18 num Postgres descartável (PGlite). Não toca em produção.
// Rodar: numa pasta temporária, `npm i @electric-sql/pglite`, e dali:
//   node "<repo>/supabase/verificacao/18_agente_por_marca.test.cjs"
// As tabelas vêm das migrations reais (00 e 04); só auth/vault são de mentira.
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const req = createRequire(process.cwd() + '/');
const { PGlite } = req('@electric-sql/pglite');
const { pgcrypto } = req('@electric-sql/pglite/contrib/pgcrypto');

const M = path.join(__dirname, '..', 'migrations');
const ler = (f) => fs.readFileSync(path.join(M, f), 'utf8');
const m00 = ler('00000000000000_fundacao_posta_ai.sql');
const m04 = ler('00000000000004_facebook_stories_automacao_limpeza.sql');
const bloco = (src, inicio, fim = '\n);') => {
  const i = src.indexOf(inicio);
  assert.ok(i >= 0, 'nao achei: ' + inicio);
  return src.slice(i, src.indexOf(fim, i) + fim.length);
};
const sha = (s) => require('node:crypto').createHash('sha256').update(s).digest('hex');

(async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema posta_ai; create schema vault; create schema extensions;
    create extension pgcrypto with schema extensions;
    create table vault.decrypted_secrets (name text, decrypted_secret text);
    set search_path to public, extensions;  -- como no Supabase
  `);
  for (const t of ['workspaces', 'brands', 'posts', 'post_assets', 'post_captions', 'post_comments', 'post_events'])
    await db.exec(bloco(m00, `create table posta_ai.${t} (`));
  await db.exec(bloco(m04, 'create table if not exists posta_ai.automacoes ('));
  await db.exec(`
    alter table posta_ai.posts add column automacao_id uuid references posta_ai.automacoes(id), add column chave_externa text;
    create unique index on posta_ai.posts (automacao_id, chave_externa) where automacao_id is not null;
    alter table posta_ai.post_captions add column corpo_fb text;
  `);
  await db.exec(bloco(m00, 'CREATE OR REPLACE FUNCTION public.posta_ai_brand_from_token', '$function$\n;'));
  await db.exec(ler('00000000000018_agente_por_marca.sql'));

  const q = async (sql, p) => (await db.query(sql, p)).rows;
  const como = (segredo) => db.query(`select set_config('request.headers', $1, false)`, [JSON.stringify(segredo == null ? {} : { 'x-automacao-secret': segredo })]);
  const falha = async (fn, re) => { await assert.rejects(fn, (e) => (assert.match(e.message, re), true)); };

  const [{ id: ws }] = await q(`insert into posta_ai.workspaces (nome) values ('w') returning id`);
  const marca = async (n) => (await q(`insert into posta_ai.brands (workspace_id, nome, secret_token) values ($1, $2, $3) returning id`, [ws, n, 'tok-' + n]))[0].id;
  const A = await marca('a'), B = await marca('b');
  const auto = (nome, b, seg, extra = '') => db.query(
    `insert into posta_ai.automacoes (brand_id, nome, segredo_sha256, formatos, url_base_midia ${extra ? ', janela_dias, agenda_ao_aprovar' : ''})
     values ($1, $2, $3, '{reel,feed,story,carrossel}', $4 ${extra})`, [b, nome, sha(seg), `https://x/${b}/`]);
  await auto('antiga', A, 'seg-antiga');                 // como as de hoje: 8 dias, não agenda sozinha
  await auto('agente-a', A, 'seg-a', ', 45, true');
  await auto('agente-b', B, 'seg-b', ', 45, true');

  const criar = (nome, chave, dias, url) => q(
    `select public.posta_ai_automacao_criar_post($1, $2, 't', 'reel', now() + make_interval(days => $3), $4::jsonb, 'legenda') r`,
    [nome, chave, dias, JSON.stringify([{ tipo: 'video', url }])]).then((r) => r[0].r);
  const status = async (id) => (await q(`select status from posta_ai.posts where id = $1`, [id]))[0].status;
  const decidir = (tok, id, d, c = null) => db.query(`select public.posta_ai_client_decide($1, $2, $3, $4)`, [tok, id, d, c]);
  const estado = async (nome) => (await q(`select public.posta_ai_automacao_estado($1) r`, [nome]))[0].r;
  const atualizar = (nome, chave, assets, leg) => q(
    `select public.posta_ai_automacao_atualizar_post($1, $2, $3::jsonb, $4) r`, [nome, chave, assets && JSON.stringify(assets), leg]);
  const upload = async (seg, b) => (await q(`select public.rpc_validar_upload($1, $2) r`, [seg == null ? null : sha(seg), b]))[0].r;

  // 1. Segredo: sem, errado, de outra automação, automação desligada
  await como(null);      await falha(() => criar('agente-a', 'k', 3, `https://x/${A}/v.mp4`), /nao autorizado/);
  await como('errado');  await falha(() => criar('agente-a', 'k', 3, `https://x/${A}/v.mp4`), /nao autorizado/);
  await como('seg-b');   await falha(() => criar('agente-a', 'k', 3, `https://x/${A}/v.mp4`), /nao autorizado/);
  await falha(() => estado('agente-a'), /nao autorizado/);
  await falha(() => atualizar('agente-a', 'k', null, 'x'), /nao autorizado/);

  // 2. Janela: a antiga continua em 8 dias; a do agente vai a 45 e não passa disso
  await como('seg-antiga');
  await falha(() => criar('antiga', 'longe', 9, `https://x/${A}/v.mp4`), /fora da janela/);
  const antigo = await criar('antiga', 'perto', 3, `https://x/${A}/v.mp4`);
  await como('seg-a');
  const p1 = await criar('agente-a', 'p1', 30, `https://x/${A}/v.mp4`);
  assert.equal(p1.status, 'em_aprovacao');
  await falha(() => criar('agente-a', 'longe', 46, `https://x/${A}/v.mp4`), /fora da janela/);
  await falha(() => criar('agente-a', 'fora', 3, `https://x/${B}/v.mp4`), /asset recusado/);   // mídia da pasta de outra marca

  // 3. Aprovação: agenda sozinha só na automação que pediu isso
  await decidir('tok-a', antigo.post_id, 'aprovado');
  assert.equal(await status(antigo.post_id), 'aprovado');
  await falha(() => decidir('tok-b', p1.post_id, 'aprovado'), /post not found/);           // cliente B não decide post da A
  await decidir('tok-a', p1.post_id, 'aprovado');
  assert.equal(await status(p1.post_id), 'agendado');
  assert.equal((await q(`select count(*)::int n from posta_ai.post_events where post_id = $1 and para_status = 'agendado'`, [p1.post_id]))[0].n, 1);
  await falha(() => atualizar('agente-a', 'p1', null, 'nova'), /agendado nao pode ser alterado/);

  // 4. Data vencida não agenda (sairia na hora, de surpresa)
  const p2 = await criar('agente-a', 'p2', 3, `https://x/${A}/v.mp4`);
  await db.query(`update posta_ai.posts set agendado_para = now() - interval '1 hour' where id = $1`, [p2.post_id]);
  await decidir('tok-a', p2.post_id, 'aprovado');
  assert.equal(await status(p2.post_id), 'aprovado');

  // 5. Ajuste pedido: o agente lê o pedido, manda versão nova, volta para aprovação
  const p3 = await criar('agente-a', 'p3', 5, `https://x/${A}/v.mp4`);
  await decidir('tok-a', p3.post_id, 'ajuste_pedido', 'troca a musica');
  let e = (await estado('agente-a')).find((x) => x.chave === 'p3');
  assert.equal(e.status, 'ajuste_pedido');
  assert.equal(e.pedidos_do_cliente[0].texto, 'troca a musica');
  await falha(() => atualizar('agente-a', 'p3', [{ tipo: 'video', url: `https://x/${B}/v.mp4` }], null), /asset recusado/);
  await atualizar('agente-a', 'p3', [{ tipo: 'video', url: `https://x/${A}/v2.mp4` }], 'legenda 2');
  e = (await estado('agente-a')).find((x) => x.chave === 'p3');
  assert.deepEqual([e.status, e.legenda], ['em_aprovacao', 'legenda 2']);
  assert.deepEqual(await q(`select url from posta_ai.post_assets where post_id = $1`, [p3.post_id]), [{ url: `https://x/${A}/v2.mp4` }]);

  // 6. Isolamento entre agentes: B não vê nem mexe em post da A
  await como('seg-b');
  await criar('agente-b', 'b1', 3, `https://x/${B}/v.mp4`);
  assert.deepEqual((await estado('agente-b')).map((x) => x.chave), ['b1']);
  await falha(() => atualizar('agente-b', 'p3', null, 'invadi'), /post nao encontrado/);
  await como('seg-a');
  assert.ok(!(await estado('agente-a')).some((x) => x.chave === 'b1'));

  // 7. Upload: segredo do agente vale só na marca dele; o global continua valendo; desligada não vale
  assert.equal(await upload('seg-a', A), 'ok');
  assert.equal(await upload('seg-a', B), 'nao_autorizado');
  assert.equal(await upload(null, A), 'nao_autorizado');
  assert.equal(await upload('global', A), 'nao_autorizado');            // sem segredo global no cofre
  await db.query(`insert into vault.decrypted_secrets values ('aprovi_upload_secret_sha256', $1)`, [sha('global')]);
  assert.equal(await upload('global', A), 'ok');
  assert.equal(await upload('global', B), 'ok');
  assert.equal(await upload('seg-a', '00000000-0000-0000-0000-000000000000'), 'nao_autorizado');
  await db.query(`update posta_ai.automacoes set ativo = false where nome = 'agente-a'`);
  assert.equal(await upload('seg-a', A), 'nao_autorizado');
  await falha(() => estado('agente-a'), /nao autorizado/);

  // 8. A função interna não fica exposta
  const acl = await q(`select has_function_privilege('anon', 'posta_ai.automacao_da_chamada(text)', 'execute') a, has_schema_privilege('anon', 'posta_ai', 'usage') u`);
  assert.deepEqual(acl[0], { a: false, u: false });

  console.log('OK: 8 grupos passaram');
})().catch((e) => { console.error('FALHOU:', e.message); process.exit(1); });
