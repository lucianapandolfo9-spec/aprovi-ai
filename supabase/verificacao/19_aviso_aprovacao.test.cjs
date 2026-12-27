// Teste da migration 19 (notificação pro cliente) num Postgres descartável (PGlite). Não toca em produção.
// Rodar: numa pasta temporária, `npm i @electric-sql/pglite`, e dali:
//   node "<repo>/supabase/verificacao/19_aviso_aprovacao.test.cjs"
// Tabelas e funções vêm da migration 00 real; auth, vault e net são de mentira.
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const req = createRequire(process.cwd() + '/');
const { PGlite } = req('@electric-sql/pglite');
const { pgcrypto } = req('@electric-sql/pglite/contrib/pgcrypto');
const { uuid_ossp } = req('@electric-sql/pglite/contrib/uuid_ossp');
const ler = f => fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8');

async function montar(){
  const db = new PGlite({ extensions: { pgcrypto, uuid_ossp } });
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema extensions; create schema auth; create schema vault; create schema net;
    create extension pgcrypto with schema extensions;
    -- como no Supabase: função nova em public nasce executável pra todo mundo
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    create function auth.email() returns text language sql stable as $$ select nullif(current_setting('teste.email', true), '') $$;
    create table vault.secrets (name text unique, segredo text);
    create view vault.decrypted_secrets as select name, segredo as decrypted_secret from vault.secrets;
    create function vault.create_secret(s text, n text, d text) returns void language sql as $$ insert into vault.secrets values (n, s) $$;
    create table net.pedidos (url text, headers jsonb);
    create function net.http_post(url text, body jsonb, headers jsonb) returns void language sql as $$ insert into net.pedidos values (url, headers) $$;
    set search_path to public, extensions;
  `);
  await db.exec(ler('00000000000000_fundacao_posta_ai.sql'));
  await db.exec(`alter table posta_ai.brands add column arquivada_em timestamptz;`);
  await db.exec(ler('00000000000019_aviso_aprovacao.sql'));
  await db.exec(ler('00000000000019_aviso_aprovacao.sql'));  // aplicar duas vezes não quebra
  await db.exec(`
    insert into posta_ai.workspaces (id, nome) values ('00000000-0000-0000-0000-0000000000a0', 'W');
    insert into posta_ai.brands (id, workspace_id, nome, timezone, secret_token) values
      ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a0', 'Marca A', 'America/Recife', 'tokA'),
      ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-0000000000a0', 'Marca B', 'America/Sao_Paulo', 'tokB');`);
  return db;
}
module.exports = { montar };
if (require.main !== module) return;

const A = '00000000-0000-0000-0000-00000000000a', B = '00000000-0000-0000-0000-00000000000b';
const P = 'x'.repeat(87), S = 'y'.repeat(22), iphone = 'https://web.push.apple.com/', android = 'https://fcm.googleapis.com/fcm/send/';
const DIA = '2026-12-28T15:00:00Z';                       // 12h em Recife
const antes = min => new Date(Date.parse(DIA) - min * 6e4).toISOString();

(async () => {
  const db = await montar();
  const q = async (s, p) => (await db.query(s, p)).rows;
  const um = async (s, p) => Object.values((await q(s, p))[0])[0];
  const falha = (pr, re) => assert.rejects(pr, re);
  const ok = m => console.log('ok -', m);
  const ligar = (tok, end, sis = 'iphone') => q('select public.posta_ai_client_aviso_ligar($1,$2,$3,$4,$5)', [tok, end, P, S, sis]);
  const post = async (marca, st = 'em_aprovacao', min = 10) => {
    const id = await um('insert into posta_ai.posts (brand_id, status) values ($1,$2) returning id', [marca, st]);
    await q('update posta_ai.avisos_fila set criado_em = $1 where post_id = $2', [antes(min), id]);
    return id;
  };
  const fila = () => um('select count(*)::int from posta_ai.avisos_fila');
  const reservar = (t = DIA) => q('select * from public.rpc_avisos_reservar($1)', [t]);
  const limpar = () => q('delete from posta_ai.posts');

  // ---- segurança
  await falha(ligar('errado', iphone + '1'), /invalid token/);
  await falha(q('select public.posta_ai_client_aviso_estado($1)', ['errado']), /invalid token/);
  await falha(q('select public.posta_ai_client_aviso_estado(null)'), /invalid token/);
  for (const ruim of ['http://web.push.apple.com/1', 'https://evil.com/', 'https://web.push.apple.com.evil.com/x', 'https://evil.com/fcm.googleapis.com/', 'https://169.254.169.254/', 'https://x@evil.com/.push.apple.com/', 'https://fcm.googleapis.com@evil.com/'])
    await falha(ligar('tokA', ruim), /endereco/);
  await falha(q('select public.posta_ai_client_aviso_ligar($1,$2,$3,$4,$5)', ['tokA', iphone + '1', 'curta', S, 'iphone']), /chave do aparelho/);
  for (const papel of ['anon', 'authenticated']) {
    await db.exec(`set role ${papel}`);
    for (const f of ['public.rpc_avisos_reservar()', 'public.rpc_avisos_chave()', `public.rpc_avisos_resultado('${A}','[]')`, 'posta_ai.marcas_com_aviso()', `posta_ai.disparar_avisos('x','y')`])
      await falha(q('select ' + f), /permission denied/);
    await falha(q('select * from posta_ai.avisos_aparelhos'), /permission denied/);
    await db.exec('reset role');
  }
  await db.exec('set role anon'); await falha(q('select * from public.posta_ai_admin_avisos()'), /permission denied/); await db.exec('reset role');
  assert.equal((await q('select * from public.posta_ai_admin_avisos()')).length, 0);
  ok('token errado, endereço falso, anônimo e logado sem permissão: tudo barrado');

  // ---- chave
  await db.exec('set role anon');
  assert.equal((await um('select public.posta_ai_client_aviso_estado($1)', ['tokA'])).chave, null);
  await db.exec('reset role');
  assert.equal(await um('select public.rpc_avisos_chave()'), null);
  const k1 = await um('select public.rpc_avisos_chave($1)', [{ publica: 'PUB1', privada: { d: 'SEGREDO' } }]);
  const k2 = await um('select public.rpc_avisos_chave($1)', [{ publica: 'PUB2', privada: { d: 'x' } }]);
  assert.deepEqual([k1.publica, k2.publica], ['PUB1', 'PUB1']);
  const est = await um('select public.posta_ai_client_aviso_estado($1)', ['tokA']);
  assert.deepEqual(est, { marca: A, chave: 'PUB1', ligado: false });
  ok('chave nasce uma vez só e o cliente só vê a parte pública');

  // ---- quem não ligou não entra na fila
  await post(A); assert.equal(await fila(), 0); await limpar();
  await ligar('tokA', iphone + '1'); await ligar('tokA', iphone + '1'); await ligar('tokA', android + '2', 'android');
  await ligar('tokB', iphone + '3');
  assert.equal(await um('select count(*)::int from posta_ai.avisos_aparelhos where brand_id = $1', [A]), 2);
  assert.equal((await um('select public.posta_ai_client_aviso_estado($1,$2)', ['tokA', iphone + '1'])).ligado, true);
  assert.equal((await um('select public.posta_ai_client_aviso_estado($1,$2)', ['tokB', iphone + '1'])).ligado, false);
  ok('ligar duas vezes não duplica e cada marca vê só o próprio aparelho');

  // ---- vários juntos = 1 aviso, só pra marca certa
  for (let i = 0; i < 12; i++) await post(A);
  await post(A, 'rascunho');
  let r = await reservar();
  assert.equal(r.length, 1); assert.equal(r[0].brand_id, A); assert.equal(r[0].qtd, 12);
  assert.deepEqual(r[0].aparelhos.map(a => a.endpoint).sort(), [android + '2', iphone + '1']);
  assert.equal(JSON.stringify(r).includes('tok'), false);
  assert.equal((await reservar()).length, 0);
  ok('12 conteúdos viram 1 aviso, só pros aparelhos daquela marca, sem repetir');

  // ---- resultado: chegou → sai da fila; o que entrou no meio do envio fica
  const novo = await post(A, 'em_aprovacao', 0);
  const [a1, a2] = r[0].aparelhos;
  await q('select public.rpc_avisos_resultado($1,$2)', [A, JSON.stringify([{ id: a1.id, codigo: 201 }, { id: a2.id, codigo: 410 }])]);
  assert.deepEqual((await q('select post_id from posta_ai.avisos_fila')).map(x => x.post_id), [novo]);
  assert.equal(await um('select count(*)::int from posta_ai.avisos_aparelhos where brand_id = $1', [A]), 1);
  ok('aparelho que desinstalou é apagado e o conteúdo que entrou durante o envio não se perde');

  // ---- espera e horário
  assert.equal((await reservar()).length, 0);                                    // acabou de entrar
  await q('update posta_ai.avisos_fila set criado_em = $1', [antes(6)]);
  assert.equal((await reservar('2026-12-28T04:00:00Z')).length, 0);              // 1h da manhã em Recife
  await q('update posta_ai.avisos_fila set criado_em = $1', ['2026-12-28T04:00:00Z']);
  assert.equal((await reservar('2026-12-28T10:59:00Z')).length, 0);              // 7h59
  assert.equal((await reservar('2026-12-28T11:00:00Z')).length, 1);              // 8h
  await limpar(); await post(A);
  await q('update posta_ai.avisos_fila set criado_em = $1', ['2026-12-28T23:40:00Z']);
  assert.equal((await reservar('2026-12-29T00:00:00Z')).length, 0);              // 21h
  assert.equal((await reservar('2026-12-28T23:59:00Z')).length, 1);              // 20h59
  await limpar(); await post(A, 'em_aprovacao', 31); await post(A, 'em_aprovacao', 1);
  assert.equal((await reservar())[0].qtd, 2);                                    // subindo sem parar: 30 min no máximo
  await limpar();
  ok('espera 5 min, no máximo 30, e só das 8h às 21h');

  // ---- cliente já decidiu / voltou do ajuste / arquivada / gatilho de update
  let p = await post(A, 'rascunho'); assert.equal(await fila(), 0);
  await q(`update posta_ai.posts set status = 'em_aprovacao' where id = $1`, [p]); assert.equal(await fila(), 1);
  await q('select public.posta_ai_client_decide($1,$2,$3)', ['tokA', p, 'ajuste_pedido']); assert.equal(await fila(), 0);
  await q(`update posta_ai.posts set status = 'em_aprovacao' where id = $1`, [p]); assert.equal(await fila(), 1);
  await q(`update posta_ai.posts set titulo_interno = 'x' where id = $1`, [p]);
  await q('update posta_ai.avisos_fila set criado_em = $1', [antes(10)]);
  await q('update posta_ai.brands set arquivada_em = now() where id = $1', [A]); assert.equal((await reservar()).length, 0);
  await q('update posta_ai.brands set arquivada_em = null where id = $1', [A]); assert.equal((await reservar()).length, 1);
  ok('decidiu = sai da fila, versão nova depois do ajuste avisa de novo, arquivada não recebe');

  // ---- falha passageira: tenta 3 vezes e avisa no painel
  const ap = await um('select id from posta_ai.avisos_aparelhos where brand_id = $1', [A]);
  const deu503 = () => q('select public.rpc_avisos_resultado($1,$2)', [A, JSON.stringify([{ id: ap, codigo: 503 }])]);
  const em = m => new Date(Date.parse(DIA) + m * 6e4).toISOString();
  await deu503(); assert.equal((await reservar(em(5))).length, 0);
  assert.equal((await reservar(em(11))).length, 1); await deu503();
  assert.equal((await reservar(em(22))).length, 1); await deu503();
  assert.equal((await reservar(em(60))).length, 0);
  await q(`update posta_ai.brands set nome = nome`);
  await q(`select set_config('teste.email', 'lucianapandolfo9@gmail.com', false)`);
  const pa = Object.fromEntries((await q('select * from public.posta_ai_admin_avisos()')).map(x => [x.brand_id, x]));
  assert.deepEqual([pa[A].iphone + pa[A].android, pa[A].falhou, pa[B].iphone, pa[B].falhou], [1, true, 1, false]);
  await q(`update posta_ai.posts set status = 'aprovado' where id = $1`, [p]);
  assert.equal((await q('select falhou from public.posta_ai_admin_avisos() where brand_id = $1', [A]))[0].falhou, false);
  ok('falha passageira tenta 3 vezes e o painel mostra');

  // ---- cron só chama quando precisa
  await limpar(); await q('delete from net.pedidos');
  await q(`select posta_ai.disparar_avisos('https://f','ANON')`); assert.equal(await um('select count(*)::int from net.pedidos'), 0);
  await q('delete from vault.secrets');
  await q(`select posta_ai.disparar_avisos('https://f','ANON')`); assert.equal(await um('select count(*)::int from net.pedidos'), 1);
  ok('cron só chama a função quando tem aviso ou falta a chave');

  // ---- desligar, limite, excluir marca, e gatilho que não atrapalha
  await q('select public.posta_ai_client_aviso_desligar($1,$2)', ['tokB', iphone + '1']);
  assert.equal(await um('select count(*)::int from posta_ai.avisos_aparelhos where brand_id = $1', [A]), 1);
  const end = await um('select endpoint from posta_ai.avisos_aparelhos where brand_id = $1', [A]);
  await post(A); await q('select public.posta_ai_client_aviso_desligar($1,$2)', ['tokA', end]);
  assert.equal((await reservar()).length, 0); assert.equal(await fila(), 0);
  for (let i = 0; i < 25; i++) await ligar('tokA', iphone + 'n' + i);
  assert.equal(await um('select count(*)::int from posta_ai.avisos_aparelhos where brand_id = $1', [A]), 20);
  assert.equal((await um('select public.posta_ai_client_aviso_estado($1,$2)', ['tokA', iphone + 'n24'])).ligado, true);
  await post(A); await q('select public.posta_ai_admin_delete_brand($1)', [A]);
  assert.equal(await um('select count(*)::int from posta_ai.avisos_aparelhos where brand_id = $1', [A]), 0);
  await db.exec('alter table posta_ai.avisos_fila rename to quebrada');
  await post(B).catch(() => {});
  assert.equal(await um('select count(*)::int from posta_ai.posts where brand_id = $1', [B]), 1);
  ok('desligar, limite de 20, excluir marca, e aviso quebrado não impede o post');
})().catch(e => { console.error('FALHA:', e); process.exit(1); });
