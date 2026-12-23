/**
 * Testes de integracao da API (sobe o servidor de verdade).
 *
 * Rodar: node --test tests/
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portaLivre } from './ajudante.js';
import { NOX_TEST_TOKEN, installAuthFetch } from './noxtoken.js';

installAuthFetch();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'server.js');
// Porta livre, escolhida pelo sistema operacional: dois arquivos de teste (ou
// qualquer outro programa da maquina) nao disputam a mesma porta fixa.
let PORT = 0;
let BASE = '';

// Playlist usada nos testes de repeticao (o provedor falso servido por este
// arquivo devolve este texto). As URLs sao LOCAIS e sinteticas: o parser so
// indexa a M3U, nunca busca essas fontes. Antes eram URLs de terceiros
// (mux.dev, test-videos.co.uk) — se caissem, a suinte quebrava sem motivo.
const DEMO_M3U = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="demo.hls" tvg-name="Canal HLS" group-title="Demonstracao | HLS",Canal HLS',
  'http://127.0.0.1:1/demo/hls/x36xhzz.m3u8',
  '#EXTINF:-1 tvg-id="demo.movie" tvg-name="Filme Demonstracao" group-title="Demonstracao | VOD",Filme Demonstracao',
  'http://127.0.0.1:1/demo/vod/1001.mp4',
  '',
].join('\n');

let server = null;

// O cache em disco do servidor (a pasta `.cache/`) fica fora do teste: sem
// isto, o servidor de teste restauraria o indice do cache de quem develope
// e os testes dependeriam do provedor de verdade.
const CACHE_DIR = mkdtempSync(path.join(tmpdir(), 'nox-cache-'));
process.env.NOX_CACHE_DIR = CACHE_DIR;
// O modulo le o NOX_CACHE_DIR na importacao: por isso a importacao e'
// dinamica (depois de armar a variavel).
const { savePlaylistCache, readPlaylistCache, removeCache } = await import('../lib/diskcache.js');

function startServer(port) {
  return spawn(process.execPath, [SERVER], {
    // ALLOW_PRIVATE_TARGETS: os testes sobem um "provedor" falso em loopback.
    env: {
      ...process.env,
      PORT: String(port),
      NOX_CONFIG: path.join(CACHE_DIR, 'config.json'),
      NOX_CACHE_DIR: CACHE_DIR,
      NOX_TOKEN: NOX_TEST_TOKEN,
      ALLOW_PRIVATE_TARGETS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForServer(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('servidor nao respondeu a tempo');
}

before(async () => {
  // A porta e' sorteada DEPOIS de o arquivo ser carregado (e nao no import):
  // assim cada execucao pega a sua, mesmo com varios arquivos subindo servidor.
  PORT = await portaLivre();
  BASE = `http://127.0.0.1:${PORT}`;
  server = startServer(PORT);
  await waitForServer();
});

after(() => {
  if (server) server.kill();
});

test('/api/health responde', async () => {
  const res = await fetch(`${BASE}/api/health`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.port, PORT);
});

test('/api/health sem token responde 401 (gate intacto)', async () => {
  // A sonda do Electron nao manda token: o servidor precisa responder (401),
  // nao ficar mudo. E' esse 401 que o `waitForServer` do Electron aceita como
  // prova de que o servidor subiu.
  const { status, body } = await new Promise((resolve, reject) => {
    const req = http.get(`${BASE}/api/health`, (res) => {
      let texto = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { texto += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: texto }));
    });
    req.on('error', reject);
  });
  assert.equal(status, 401);
  const data = JSON.parse(body);
  assert.equal(data.ok, false);
  assert.match(data.error, /Sessao invalida/);
});

test('o servidor nao expoe playlist padrao', async () => {
  const res = await fetch(`${BASE}/api/health`);
  const data = await res.json();
  // O player nao tem playlist padrao: o usuario escolhe a URL na pagina de
  // Playlists e o servidor nao sugere nenhuma.
  assert.equal('defaultPlaylist' in data, false);
  assert.equal('defaultEpg' in data, false);
  // O cache em disco e' listado sem URL (nem credencial).
  assert.ok(data.diskCache);
  assert.ok(Array.isArray(data.diskCache.playlists));
  assert.equal(JSON.stringify(data).includes('password='), false);
});

test('carrega a playlist de demonstracao', async () => {
  const url = `${BASE}/demo/demo.m3u`;
  const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(url)}`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.total, 3);
  assert.equal(data.typeCounts.live, 2);
  assert.equal(data.typeCounts.movie, 1);
});

test('a busca exclui categorias ocultas/bloqueadas antes de paginar', async () => {
  const url = `${BASE}/demo/demo.m3u`;
  await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(url)}`);

  const semFiltro = await (await fetch(`${BASE}/api/channels?type=movie&q=Filme`)).json();
  assert.equal(semFiltro.total, 1);

  // A chave e a mesma que o cliente guarda em `iptv:hiddenCategories`.
  const chave = 'movie:m3u:Demonstracao | VOD';
  const filtrado = await (await fetch(
    `${BASE}/api/channels?type=movie&q=Filme&exclude=${encodeURIComponent(chave)}`,
  )).json();
  assert.equal(filtrado.total, 0);
  assert.deepEqual(filtrado.items, []);

  // Excluir a categoria de CANAIS nao pode mexer na busca de filmes.
  const outros = await (await fetch(
    `${BASE}/api/channels?type=movie&q=Filme&exclude=${encodeURIComponent('live:m3u:Demonstracao | HLS')}`,
  )).json();
  assert.equal(outros.total, 1);
});

test('parametros invalidos nao esvaziam a lista (regressao do NaN)', async () => {
  const res = await fetch(`${BASE}/api/channels?type=live&offset=abc&limit=xyz`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.total, 2);
  assert.equal(data.items.length, 2);
});

test('offset/limit fora da faixa sao ajustados', async () => {
  const res = await fetch(`${BASE}/api/channels?type=live&offset=-5&limit=99999`);
  const data = await res.json();
  assert.equal(data.offset, 0);
  assert.equal(data.limit, 500);
  assert.equal(data.items.length, 2);
});

test('busca por id devolve o canal', async () => {
  const list = await (await fetch(`${BASE}/api/channels?type=live`)).json();
  const id = list.items[0].id;

  const res = await fetch(`${BASE}/api/channels?id=${encodeURIComponent(id)}`);
  const data = await res.json();
  assert.equal(data.total, 1);
  assert.equal(data.items[0].id, id);

  const vazio = await (await fetch(`${BASE}/api/channels?id=nao-existe`)).json();
  assert.equal(vazio.total, 0);
  assert.deepEqual(vazio.items, []);
});

test('a busca ignora acentos', async () => {
  const res = await fetch(`${BASE}/api/channels?q=canal`);
  const data = await res.json();
  assert.equal(data.total, 2);
});

test('favoritos devolvem os itens existentes', async () => {
  const list = await (await fetch(`${BASE}/api/channels?type=live`)).json();
  const ids = [list.items[0].id, 'id-que-nao-existe'];

  const res = await fetch(`${BASE}/api/channels/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  const data = await res.json();
  assert.equal(data.total, 1);
  assert.equal(data.items[0].id, list.items[0].id);
});

test('canais por id devolvem os itens existentes (grupo "Visto Recentemente")', async () => {
  const list = await (await fetch(`${BASE}/api/channels?type=live`)).json();
  const ids = [...list.items.map((item) => item.id), 'id-que-nao-existe'];

  const res = await fetch(`${BASE}/api/channels/ids`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  // O id que nao existe e descartado; a ordem do historico e preservada.
  assert.equal(data.total, list.items.length);
  assert.deepEqual(data.items.map((item) => item.id), list.items.map((item) => item.id));
});

test('/api/status normaliza a URL (a mesma playlist nao vira duas)', async () => {
  // A chave do estado e a URL normalizada: maiusculas no esquema/host e a
  // barra final na raiz nao podem criar um estado diferente.
  const normal = await (await fetch(`${BASE}/api/status?url=http%3A%2F%2F127.0.0.1%3A${PORT}%2Fdemo%2Fdemo.m3u`)).json();
  const caixa = await (await fetch(`${BASE}/api/status?url=HTTP%3A%2F%2F127.0.0.1%3A${PORT}%2Fdemo%2Fdemo.m3u`)).json();
  assert.equal(normal.state, caixa.state);
  assert.equal(normal.state, 'ready');
});

test('o EPG de demonstracao e indexado', async () => {
  const url = `${BASE}/demo/epg.xml`;
  const res = await fetch(`${BASE}/api/epg?url=${encodeURIComponent(url)}`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.ok(data.programmes > 0);
  assert.ok(data.channels > 0);
});

test('a segunda instancia na mesma porta sai com erro (regressao do zumbi)', async () => {
  const child = startServer(PORT);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', () => {});

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(null); // travado: o processo nao saiu
    }, 8000);
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 1, `o servidor deveria sair com codigo 1 (stderr: ${stderr})`);
  assert.match(stderr, /porta/i);
});

test('arquivo estatico inexistente devolve 404', async () => {
  const res = await fetch(`${BASE}/nao-existe.js`);
  assert.equal(res.status, 404);
});

/* ------------------------------------------------------------------ */
/* categorias pela API do provedor (Xtream)                            */
/* ------------------------------------------------------------------ */

// Playlist de um provedor Xtream: os grupos da M3U ("Canais | Esportes",
// "Filmes | Acao") correspondem as categorias oficiais da API.
const XTREAM_M3U = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="Canais | Esportes",Canal Um',
  'http://cdn.example.com/live/canal1.ts',
  '#EXTINF:-1 group-title="Canais | Esportes",Canal Dois',
  'http://cdn.example.com/live/canal2.ts',
  '#EXTINF:-1 group-title="Filmes | Acao",Filme Um',
  'http://cdn.example.com/movie/u/p/1001.mp4',
  '',
].join('\n');

/**
 * Provedor Xtream de mentira: serve a playlist em /get.php e a taxonomia
 * oficial em /player_api.php (action=get_live_categories, get_vod_categories,
 * get_series_categories).
 */
async function startXtreamProvider({ m3u = XTREAM_M3U, categorias = {}, semApi = false } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/get.php') {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
      res.end(m3u);
      return;
    }
    if (url.pathname === '/player_api.php' && !semApi) {
      const action = url.searchParams.get('action');
      const lista = categorias[action] || [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(lista));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const porta = server.address().port;
  return {
    server,
    url: `http://127.0.0.1:${porta}/get.php?username=u&password=p&type=m3u_plus`,
  };
}

test('as categorias vem da API do provedor, separadas por tipo', async () => {
  const provedor = await startXtreamProvider({
    categorias: {
      get_live_categories: [{ category_id: '5', category_name: 'Esportes', parent_id: 0 }],
      get_vod_categories: [{ category_id: '6', category_name: 'Acao', parent_id: 0 }],
      get_series_categories: [],
    },
  });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 200);

    // Canais: so a categoria de live (e nao a de filmes).
    assert.deepEqual(data.categories.live.map((c) => c.key), ['live:5']);
    assert.equal(data.categories.live[0].label, 'Esportes');
    assert.equal(data.categories.live[0].count, 2);
    assert.equal(data.categories.live[0].source, 'xtream');

    // Filmes: so a categoria de vod.
    assert.deepEqual(data.categories.movie.map((c) => c.key), ['movie:6']);
    assert.equal(data.categories.movie[0].count, 1);

    assert.equal(data.categoriesSource.live, 'xtream');
    assert.equal(data.categoriesSource.movie, 'xtream');

    // Filtrar pela categoria devolve so os itens dela.
    const canais = await (await fetch(`${BASE}/api/channels?group=live%3A5&type=live`)).json();
    assert.equal(canais.total, 2);
    const filmes = await (await fetch(`${BASE}/api/channels?group=movie%3A6&type=movie`)).json();
    assert.equal(filmes.total, 1);
    assert.equal(filmes.items[0].name, 'Filme Um');
    // O rotulo do item e' a categoria oficial, nao o grupo da playlist.
    assert.equal(canais.items[0].categoryLabel, 'Esportes');
  } finally {
    provedor.server.close();
  }
});

test('sem a API de categorias, a playlist segue com os grupos dela', async () => {
  const provedor = await startXtreamProvider({ semApi: true });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.categoriesSource.live, 'playlist');
    assert.equal(data.categories.live[0].key, 'live:m3u:Canais | Esportes');
    assert.equal(data.categories.live[0].count, 2);
    // O filtro pela categoria da playlist continua funcionando.
    const canais = await (await fetch(`${BASE}/api/channels?group=${encodeURIComponent('live:m3u:Canais | Esportes')}&type=live`)).json();
    assert.equal(canais.total, 2);
  } finally {
    provedor.server.close();
  }
});

/* ------------------------------------------------------------------ */
/* robustez com o provedor                                            */
/* ------------------------------------------------------------------ */

/**
 * Sobe um "provedor" local que falha as primeiras N requisicoes com 502
 * (o jeito do provedor recusar conexoes em rajada) e depois responde.
 */
async function startFlakyProvider({ falhas = 1, status = 502, corpo = DEMO_M3U, tipo = 'audio/x-mpegurl' }) {
  let tentativas = 0;
  const server = http.createServer((req, res) => {
    tentativas += 1;
    if (tentativas <= falhas) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end('provedor ocupado');
      return;
    }
    res.writeHead(200, { 'Content-Type': tipo });
    res.end(corpo);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    get tentativas() { return tentativas; },
    url: `http://127.0.0.1:${server.address().port}/get.php`,
  };
}

/**
 * Sobe um "provedor" local que devolve um corpo INVALIDO nas primeiras N
 * requisicoes (200 com corpo vazio, ou 200 com um HTML de erro) e a playlist
 * boa depois.
 *
 * E' o jeito do provedor avisar que a geracao do arquivo estourou o tempo
 * limite dele: o download "funcionou", mas nao veio nada.
 */
async function startBadBodyProvider({ falhas = 1, corpoRuim = '' }) {
  let tentativas = 0;
  const server = http.createServer((req, res) => {
    tentativas += 1;
    if (tentativas <= falhas) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(corpoRuim);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
    res.end(DEMO_M3U);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    get tentativas() { return tentativas; },
    url: `http://127.0.0.1:${server.address().port}/get.php`,
  };
}

test('corpo vazio do provedor vira erro na hora (sem repetir o download)', async () => {
  // A pedido do usuario a playlist nao repete o download: se o provedor
  // devolve 200 com o corpo VAZIO (a geracao do arquivo estourou o tempo
  // limite dele), o app ve o erro na hora em vez de esperar tentativas.
  const provedor = await startBadBodyProvider({ falhas: 1, corpoRuim: '' });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.ok, false);
    assert.match(data.error, /vazia/i);
    assert.equal(provedor.tentativas, 1, 'a carga deve tentar uma unica vez');
  } finally {
    provedor.server.close();
  }
});

test('HTML de erro do provedor vira erro na hora (sem repetir o download)', async () => {
  // Mesmo caso do corpo vazio, mas com a pagina de erro do provedor: o
  // texto nem parece uma M3U.
  const provedor = await startBadBodyProvider({
    falhas: 1,
    corpoRuim: '<html><body>502 Bad Gateway</body></html>',
  });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.ok, false);
    assert.match(data.error, /M3U/i);
    assert.equal(provedor.tentativas, 1, 'a carga deve tentar uma unica vez');
  } finally {
    provedor.server.close();
  }
});

test('502 passageiro do provedor vira erro na hora (sem repetir o download)', async () => {
  // A pedido do usuario: o erro chega logo, sem a repeticao silenciosa. O
  // usuario ve a mensagem na tela de carregamento e decide recarregar.
  const provedor = await startFlakyProvider({ falhas: 1 });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.ok, false);
    assert.match(data.error, /HTTP 502/);
    assert.equal(provedor.tentativas, 1, 'a carga deve tentar uma unica vez');
  } finally {
    provedor.server.close();
  }
});

test('sem cache: com o provedor fora do ar a carga falha', async () => {
  // A playlist nao e' guardada em disco nem em memoria: se o provedor cair,
  // nao existe indice antigo para servir. A falha e' informada ao app.
  const url = 'http://127.0.0.1:9/get.php';
  await removeCache('playlist', url);

  const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(url)}`);
  const data = await res.json();
  assert.equal(res.status, 502);
  assert.equal(data.ok, false);
});

test('/api/cache/clear apaga o cache da playlist', async () => {
  const url = 'http://127.0.0.1:9/outra-get.php?username=joao&password=segredo';
  await savePlaylistCache(url, { m3u: '#EXTM3U\n', stats: { total: 0 } });
  assert.ok(await readPlaylistCache(url), 'o cache deveria existir antes');

  const res = await fetch(`${BASE}/api/cache/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(await readPlaylistCache(url), null, 'o cache em disco deveria sair');
});

test('/api/cache/clear sem URL -> HTTP 400', async () => {
  const res = await fetch(`${BASE}/api/cache/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
});

test('/api/probe devolve o tipo real da fonte', async () => {
  // A URL do canal nem sempre tem extensao: so' o Content-Type diz se a
  // fonte e' MPEG-TS, HLS ou um arquivo. E' o que o player usa para escolher
  // o motor certo (mpegts.js, hls.js ou o <video> puro).
  const fonte = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end('stream');
  });
  await new Promise((resolve) => fonte.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${fonte.address().port}/live/1`;
    const res = await fetch(`${BASE}/api/probe?url=${encodeURIComponent(url)}`);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.kind, 'mpegts');
    assert.equal(data.contentType, 'video/mp2t');
  } finally {
    fonte.close();
  }
});

test('/api/probe sem url -> HTTP 400', async () => {
  const res = await fetch(`${BASE}/api/probe`);
  assert.equal(res.status, 400);
});

test('erro definitivo (404) nao e repetido', async () => {
  // Senha errada ou URL inexistente nao melhoram sozinhas: insistir so
  // gasta tempo e conexoes do provedor.
  //
  // A unica repeticao permitida e' a do fallback de User-Agent: alguns
  // provedores respondem 404 a QUALQUER pedido que se pareca com um
  // navegador, e so' atendem quando o cliente nao se identifica. O pedido
  // sem o User-Agent acontece uma unica vez — nunca em laco.
  const provedor = await startFlakyProvider({ falhas: 5, status: 404 });
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.ok, false);
    assert.ok(
      provedor.tentativas <= 2,
      `um 404 nao deveria ser repetido (vieram ${provedor.tentativas} tentativas)`,
    );
  } finally {
    provedor.server.close();
  }
});

test('o EPG volta sozinho quando o provedor falha uma vez', async () => {
  const provedor = await startFlakyProvider({
    falhas: 1,
    corpo: '<?xml version="1.0"?><tv><channel id="a"><display-name>A</display-name></channel></tv>',
    tipo: 'application/xml',
  });
  try {
    const res = await fetch(`${BASE}/api/epg?url=${encodeURIComponent(provedor.url)}`);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.channels, 1);
    assert.equal(provedor.tentativas, 2);
  } finally {
    provedor.server.close();
  }
});

test('a mensagem de erro do provedor chega no status do carregamento', async () => {
  const provedor = await startFlakyProvider({ falhas: 9, status: 500 });
  const url = encodeURIComponent(provedor.url);
  try {
    const res = await fetch(`${BASE}/api/playlist?url=${url}`);
    assert.equal(res.status, 502);
    const status = await (await fetch(`${BASE}/api/status?url=${url}`)).json();
    assert.equal(status.state, 'error');
    assert.match(status.message, /HTTP 500/);
  } finally {
    provedor.server.close();
  }
});
