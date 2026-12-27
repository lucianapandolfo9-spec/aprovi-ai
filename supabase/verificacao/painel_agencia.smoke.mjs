// node supabase/verificacao/painel_agencia.smoke.mjs   (precisa de: npm i jsdom)
// Teste de fumaça: abre index.html e cliente.html no jsdom com um Supabase falso,
// passa por todas as abas e confere que nada quebra.
import { JSDOM } from 'jsdom';  // npm i jsdom (só pra rodar este teste)
import { existsSync, readFileSync } from 'node:fs';
const repo = process.argv[2] || new URL('../..', import.meta.url).pathname;
const hoje = new Date();
const em = d => new Date(hoje.getTime() + d * 864e5).toISOString();
const brands = [
  { id:'b1', nome:'Meu Pai é Radialista', handle:'radiooioi', timezone:'America/Sao_Paulo', idioma:'pt-BR', secret_token:'tok1', criado_em:'2026-11-01', colaboradores_padrao:['pluriartproducoes'] },
  { id:'b2', nome:'Palácio dos Esportes', handle:'palacio', timezone:'America/Sao_Paulo', idioma:'pt-BR', secret_token:'tok2', criado_em:'2026-10-01', colaboradores_padrao:[] },
  { id:'b3', nome:'Gigi', handle:'gigi', timezone:'America/Los_Angeles', idioma:'en', secret_token:'tok3', criado_em:'2026-09-01', arquivada_em:'2026-12-01T10:00:00Z' },
];
const post = (id, st, f, d, extra={}) => ({ id, titulo_interno:`Post ${id}`, formato:f, status:st, agendado_para: d == null ? null : em(d), criado_em: em(-3), legenda_atual:'Legenda', assets:[{url:'https://x/a.jpg', tipo:'imagem'}], comentarios: st==='ajuste_pedido' ? [{autor:'aprovador', texto:'troca a foto'}] : [], assinatura_padrao:'assin', ...extra });
const posts = { b1:[post('p1','em_aprovacao','reel',2), post('p2','aprovado','carrossel',null), post('p3','agendado','feed',1), post('p4','rascunho','story',null), post('p5','ajuste_pedido','reel',null)],
                b2:[post('p6','agendado','reel',0), post('p7','falhou','feed',-1), post('p8','publicado','feed',-2)] };
const chamadas = [];
const rpc = async (nome, args) => {
  chamadas.push(nome);
  switch(nome){
    case 'posta_ai_admin_list_brands': return { data: brands };
    case 'posta_ai_admin_list_posts': return { data: JSON.parse(JSON.stringify(posts[args.p_brand_id] || [])) };
    case 'posta_ai_admin_canais_posts': return { data: [] };
    case 'posta_ai_client_link_resultados': return { data: args.p_token === 'tok1' ? 'https://dash.exemplo/#t=1' : null };
    case 'posta_ai_admin_colaboradores_posts': return { data: args.p_brand_id === 'b1' ? [{ post_id:'p1', proprios:['lotta'], final:['pluriartproducoes','lotta'] }] : [] };
    case 'posta_ai_admin_colaboradores_post': return { data: { proprios:['lotta'], padrao:['pluriartproducoes'], final:['pluriartproducoes','lotta'] } };
    case 'posta_ai_admin_get_caption_block': return { data: 'assin' };
    case 'posta_ai_admin_canais_meta': case 'posta_ai_admin_contas_rede': return { data: [] };
    case 'posta_ai_client_feed': return { data: posts.b1.filter(p => p.status !== 'rascunho') };
    case 'posta_ai_client_colaboradores': return { data: [{ post_id:'p1', colaboradores:['pluriartproducoes','lotta'] }] };
    case 'posta_ai_client_canais_posts': case 'posta_ai_client_opcoes_tiktok': case 'posta_ai_client_redes_marca': return { data: [] };
    case 'posta_ai_admin_avisos': return { data: [{ brand_id:'b1', iphone:2, android:1, outros:0, ultimo_aviso_em: em(-1), falhou:false }, { brand_id:'b2', iphone:0, android:0, outros:0, ultimo_aviso_em:null, falhou:false }] };
    case 'posta_ai_client_aviso_estado': return { data: { marca:'b1', chave:'PUB', ligado:false } };
    case 'posta_ai_admin_arquivar_brand': return { data: null };
    default: return { data: null };
  }
};
const fake = { auth: { getSession: async () => ({ data: { session: { user: { email:'luh@x.com' } } } }), onAuthStateChange(){} }, rpc,
  storage: { from: () => ({}) } };

async function abrir(arquivo, url){
  let html = readFileSync(`${repo}/${arquivo}`, 'utf8')
    .replace(/<script src="https:\/\/cdn[^"]*"><\/script>/, '')
    .replace('<script src="config.js"></script>', `<script>const postaAiClient = window.__fake; const POSTA_AI_ADMIN_EMAIL='x'; const POSTA_AI_STORAGE_BUCKET='b';</script>`)
    .replace(/<link rel="stylesheet"[^>]*>/g, '');
  const erros = [];
  const dom = new JSDOM(html, { url, runScripts:'dangerously', pretendToBeVisual:true,
    beforeParse(w){ w.__fake = fake; w.supabase = {}; w.matchMedia = () => ({ matches:false, addEventListener(){} });
      w.scrollTo = () => {}; w.IntersectionObserver = class { observe(){} unobserve(){} };
      w.HTMLDialogElement && (w.HTMLDialogElement.prototype.showModal = function(){ this.open = true; });
      w.addEventListener('error', e => erros.push(e.message)); } });
  dom.virtualConsole?.on?.('jsdomError', e => erros.push(String(e)));
  await new Promise(r => setTimeout(r, 300));
  return { w: dom.window, erros };
}
const espera = () => new Promise(r => setTimeout(r, 200));
const ok = (c, msg) => { if(!c){ console.error('FALHA:', msg); process.exitCode = 1; } else console.log('ok -', msg); };

const { w, erros } = await abrir('index.html', 'https://luhpanda.online/index.html');
const d = w.document;
ok(d.querySelectorAll('#visoes .aba').length === 5, '5 abas no painel');
const temLogo = doc => { const i = doc.querySelector('.topbar .brandmark img'); return !!i && i.alt === 'Lotta' && existsSync(`${repo}/${i.getAttribute('src')}`) && /aprovi\.ai/.test(doc.querySelector('.topbar .brandmark').textContent); };
ok(temLogo(d), 'painel com a logo da Lotta no topo');
const txt = () => d.getElementById('visao').textContent;
ok(/Em aprovação/.test(txt()) && /Aprovado, falta agendar/.test(txt()), 'visão geral mostra os grupos');
ok(/Falhou/.test(txt()), 'mostra Falhou quando tem falha');
ok(!/Gigi/.test(txt()), 'cliente arquivado fica fora da visão geral');
ok([...d.querySelectorAll('#visao button')].some(x => /Relatório/.test(x.textContent)), 'botão de relatório quando tem dash');
ok(d.querySelector('a[href*="cliente.html?t=tok1&agencia=1"]'), 'ver como o cliente abre em modo agência');
ok(/Collab: @pluriartproducoes, @lotta/.test(txt()), 'collab aparece no item');
ok(/Notificação ligada: 2 iPhone · 1 Android/.test(txt()) && /Ainda não ligou a notificação/.test(txt()), 'painel mostra quem ligou a notificação e quem não ligou');
w.escolherGrupo('agendar'); await espera();
ok(d.querySelector('.ag-item') && /Agendar/.test(txt()), 'grupo aprovado tem botão Agendar');
w.trocarVisao('calendario'); await espera();
ok(d.querySelectorAll('.cal-dia').length >= 28 && /Todos/.test(txt()), 'calendário de todos desenhado');
ok(d.querySelectorAll('.cal-bols .bol').length >= 3, 'bolinhas de vários clientes');
w.filtrarMarca('b2'); await espera();
ok(!d.querySelector('.filtro.ativo') || /Palácio/.test(d.querySelector('.filtro.ativo').textContent), 'filtro por cliente');
w.mudarMesAg(1); await espera(); w.mudarMesAg(-1); await espera();
w.trocarVisao('relatorios'); await espera();
ok(/Meu Pai é Radialista/.test(txt()) && /Ver relatório/.test(txt()), 'aba relatórios lista quem tem dash');
ok(/Sem relatório ligado/.test(txt()) && /Palácio dos Esportes/.test(txt()), 'aba relatórios lista quem não tem');
ok(!/Gigi/.test(txt()), 'arquivado fora dos relatórios');
w.abrirRelatorio('b1'); await espera();
const ifr = d.querySelector('#rel-root iframe');
ok(ifr && ifr.getAttribute('src') === 'https://dash.exemplo/#t=1', 'relatório abre dentro do painel com o link do cliente');
ok(d.body.classList.contains('rel-aberto'), 'tela cheia do relatório');
w.fecharRelatorio(true); await espera();
ok(!d.querySelector('#rel-root iframe'), 'voltar fecha o relatório');
w.abrirRelatorio('b2'); await espera();
ok(!d.querySelector('#rel-root iframe'), 'cliente sem dash não abre nada');
w.trocarVisao('clientes'); await espera();
ok(/Arquivados/.test(txt()) && /Restaurar/.test(txt()), 'aba clientes mostra arquivado com Restaurar');
ok(d.querySelectorAll('.btn-perigo').length === 3, 'Excluir em cada cliente');
await w.confirmarArquivar('b1'); await espera();
ok(/1 post agendado continua saindo/.test(d.getElementById('modal-root').textContent), 'aviso de agendado ao arquivar');
await w.arquivarMarca('b1', true); await espera();
ok(chamadas.includes('posta_ai_admin_arquivar_brand'), 'chama arquivar');
w.trocarVisao('cliente'); await espera(); await espera();
ok(d.getElementById('brand-select') && d.querySelectorAll('.kanban-col').length >= 6, 'aba por cliente (kanban) continua funcionando');
ok(/Ver como o cliente/.test(d.getElementById('brand-panel').textContent) && /Arquivar/.test(d.getElementById('brand-panel').textContent), 'painel da marca com ver como cliente e arquivar');
w.selectBrand('b2'); await espera(); w.selectBrand('b1'); await espera();
ok(/Relatório/.test(d.getElementById('rel-marca').textContent), 'aba por cliente tem o botão de relatório da marca com dash');
await w.openPostDetail('p1'); await espera();
ok(/Vai sair como collab com @pluriartproducoes, @lotta/.test(d.getElementById('pd-collab').textContent), 'detalhe do post mostra collab final');
ok(/Convidar colaborador/.test(d.getElementById('pd-collab').textContent), 'passo a passo do collab à mão');
w.closeModal(); w.openNewPost(); await espera();
ok(d.getElementById('np-collab'), 'novo conteúdo tem campo de collab');
ok(erros.length === 0, 'sem erro de JS no painel ' + erros.join(' | '));

const c = await abrir('cliente.html', 'https://luhpanda.online/cliente.html?t=tok1&agencia=1');
await espera();
const cd = c.w.document;
ok(cd.querySelector('.aviso-agencia'), 'cliente em modo agência mostra o aviso');
ok(temLogo(cd), 'tela do cliente com a logo da Lotta no topo');
ok(cd.body.classList.contains('modo-agencia'), 'classe modo-agencia');
ok(!/notificação/i.test(cd.getElementById('app').textContent), 'modo agência não oferece ligar notificação');
ok(cd.getElementById('sig-field').disabled, 'assinatura travada');
ok([...cd.querySelectorAll('.pending-post textarea')].every(t => t.disabled), 'campos do post travados');
ok(/Sai em collab com @pluriartproducoes e @lotta/.test(cd.getElementById('app').textContent), 'cliente vê o collab');
ok(c.w.localStorage.getItem('aprovi_token') === null, 'modo agência não grava o token');
const antes = chamadas.length; await c.w.decide('p1', 'aprovado'); ok(!chamadas.slice(antes).includes('posta_ai_client_decide'), 'modo agência não aprova');
const n = await abrir('cliente.html', 'https://luhpanda.online/cliente.html?t=tok1');
await espera();
ok(!n.w.document.querySelector('.aviso-agencia') && n.w.localStorage.getItem('aprovi_token') === 'tok1', 'link normal do cliente segue igual');
ok(c.erros.length === 0 && n.erros.length === 0, 'sem erro de JS no cliente ' + c.erros.concat(n.erros).join(' | '));
