/**
 * Testes do cache em disco (a M3U bruta gravada depois de um download).
 *
 * O cache existe para o app continuar funcionando quando o provedor esta
 * fora do ar: o servidor reparseia a M3U gravada e devolve o indice velho
 * em vez de responder 502.
 *
 * Rodar: node --test tests/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseM3U, m3uFromChannels } from '../lib/playlist.js';

// O teste usa um cache proprio: a pasta `.cache/` do projeto e' do
// servidor de verdade. O modulo le o NOX_CACHE_DIR na importacao, entao a
// importacao e' dinamica (depois de armar a variavel).
const CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nox-diskcache-'));
process.env.NOX_CACHE_DIR = CACHE_DIR;

const {
  savePlaylistCache,
  readPlaylistCache,
  saveEpgCache,
  readEpgCache,
  fileKey,
  pruneCache,
  diskCacheStatus,
  knownUrls,
  rememberUrl,
  removeCache,
  readCoversCache,
  saveCoversCache,
} = await import('../lib/diskcache.js');

const URL_PL = 'http://provedor.example.com/get.php?username=joao&password=segredo';

test('a M3U volta do cache com as categorias salvas', async () => {
  const m3u = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="c1" tvg-logo="http://logo/c1.png" group-title="Canais | gerais",Canal Um',
    'http://provedor.example.com/live/1.ts',
    '#EXTINF:-1 group-title="Filmes | acao",Filme Um',
    'http://provedor.example.com/movie/2.mp4',
    '',
  ].join('\n');
  const categorias = { live: [{ id: '1', name: 'Gerais', parent: '0', order: 0 }], movie: [], series: [] };
  const info = await savePlaylistCache(URL_PL, {
    m3u,
    categories: categorias,
    stats: { total: 2, typeCounts: { live: 1, movie: 1, series: 0 } },
  });
  assert.ok(info.savedAt > 0);
  assert.equal(info.total, 2);

  const lido = await readPlaylistCache(URL_PL);
  assert.ok(lido, 'o cache deveria ter a playlist');
  assert.equal(lido.m3u, m3u);
  assert.deepEqual(lido.meta.categories, categorias);
});

test('o nome do arquivo nao carrega a URL (ela tem senha)', async () => {
  await savePlaylistCache(URL_PL, { m3u: '#EXTM3U\n' });
  const dir = path.join(CACHE_DIR, 'playlist');
  const arquivos = fs.readdirSync(dir);
  assert.ok(arquivos.length > 0);
  for (const nome of arquivos) {
    assert.equal(nome.includes('segredo'), false, `o arquivo ${nome} vaza a senha`);
    assert.equal(nome.includes('username'), false, `o arquivo ${nome} vaza o usuario`);
  }
  // O meta tambem nao guarda a URL.
  const meta = fs.readFileSync(path.join(dir, `${fileKey(URL_PL)}.json`), 'utf8');
  assert.equal(meta.includes('segredo'), false);
  assert.equal(meta.includes('username'), false);
});

test('ler uma URL sem cache devolve null', async () => {
  assert.equal(await readPlaylistCache('http://outro.example.com/get.php'), null);
});

test('o EPG volta do cache', async () => {
  const url = 'http://provedor.example.com/xmltv.php?username=joao';
  const xml = '<?xml version="1.0"?><tv></tv>';
  await saveEpgCache(url, xml);
  const lido = await readEpgCache(url);
  assert.ok(lido);
  assert.equal(lido.xml, xml);
  assert.equal(await readEpgCache('http://outro.example.com/xmltv.php'), null);
});

test('as copias mais antigas sao apagadas', async () => {
  const dir = path.join(CACHE_DIR, 'playlist');
  for (let i = 0; i < 4; i += 1) {
    await savePlaylistCache(`http://p${i}.example.com/get.php`, { m3u: `#EXTM3U\n# ${i}\n` });
  }
  await pruneCache('playlist', 2);
  const m3us = fs.readdirSync(dir).filter((n) => n.endsWith('.m3u'));
  assert.ok(m3us.length <= 2, `esperava no maximo 2 arquivos, veio ${m3us.length}`);
});

test('o status do cache nao expoe a URL', async () => {
  await savePlaylistCache(URL_PL, { m3u: '#EXTM3U\n', stats: { total: 1 } });
  const status = await diskCacheStatus();
  assert.ok(Array.isArray(status.playlists), 'a lista de playlists deveria aparecer');
  assert.ok(status.playlists.length > 0, 'o cache da playlist deveria aparecer');
  const daUrl = status.playlists.find((p) => p.total === 1);
  assert.ok(daUrl, 'o cache da playlist deveria aparecer');
  assert.ok(daUrl.savedAt > 0);
  assert.equal(JSON.stringify(status).includes('segredo'), false);
});

test('as URLs usadas ficam guardadas para o boot do servidor', async () => {
  const url = 'http://provedor.example.com/get.php?username=joao&password=segredo';
  const antes = await knownUrls();
  assert.equal(Array.isArray(antes), true);

  const depois = await rememberUrl(url);
  assert.ok(depois.includes(url), 'a URL usada deveria ser lembrada');
  assert.ok((await knownUrls()).includes(url), 'a URL deveria sobreviver a uma releitura');

  // A URL mais recente vem primeiro (e' a que o boot tenta primeiro).
  const lista = await knownUrls();
  assert.equal(lista[0], url);
  // Nao duplica a mesma URL.
  await rememberUrl(url);
  assert.equal((await knownUrls()).filter((u) => u === url).length, 1);
});

test('so entram URLs http(s) na lista', async () => {
  const antes = (await knownUrls()).length;
  await rememberUrl('arquivo://nao-e-http');
  await rememberUrl('');
  assert.equal((await knownUrls()).length, antes);
});

test('remover o cache de uma playlist apaga so o dela', async () => {
  const outra = 'http://outra-unica.example.com/get.php?username=maria&password=outra';
  const epg = 'http://provedor.example.com/xmltv.php?username=joao&password=segredo';
  await saveEpgCache(epg, '<?xml version="1.0"?><tv></tv>');
  await rememberUrl(URL_PL);
  await rememberUrl(outra);

  // Gravadas uma de cada vez: com MAX_FILES = 1 (o cache e' diario, uma entrada
  // antiga nao serve), a gravacao seguinte apaga a anterior. Por isso cada
  // assercao usa a playlist que esta' viva no momento.
  await savePlaylistCache(URL_PL, { m3u: '#EXTM3U\n' });
  assert.ok(await readPlaylistCache(URL_PL), 'a playlist deveria estar no cache');

  assert.equal(await removeCache('playlist', URL_PL), true);
  assert.equal(await readPlaylistCache(URL_PL), null);
  assert.equal((await knownUrls()).includes(URL_PL), false, 'a URL removida sai da lista do boot');

  assert.equal(await removeCache('epg', epg), true);
  assert.equal(await readEpgCache(epg), null);
  // Remover de novo nao quebra (nao ha' arquivo).
  assert.equal(await removeCache('playlist', URL_PL), false);
});

test('cache com conteudo alterado e checksum invalido e apagado', async () => {
  const url = 'http://checksum.example.com/get.php?username=a&password=b';
  const m3u = '#EXTM3U\n#EXTINF:-1,Canal\nhttps://cdn.example.com/live/1.ts\n';
  await savePlaylistCache(url, { m3u });
  const dir = path.join(CACHE_DIR, 'playlist');
  const key = fileKey(url);
  const dataFile = path.join(dir, `${key}.m3u`);
  const metaFile = path.join(dir, `${key}.json`);
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  assert.equal(meta.bytes, fs.statSync(dataFile).size);

  // Um byte a mais (ou trocado) muda o sha256: o cache nao pode ser servido.
  fs.appendFileSync(dataFile, '#EXTINF:-1,Intruso\nhttps://cdn.example.com/live/2.ts\n', 'utf8');
  assert.equal(await readPlaylistCache(url), null);
  assert.equal(fs.existsSync(dataFile), false, 'o dado corrompido deve ser apagado');
  assert.equal(fs.existsSync(metaFile), false, 'o meta corrompido deve ser apagado');
});

test('cache do EPG em formato antigo (sem sha256) e descartado', async () => {
  const url = 'http://epg-checksum.example.com/xmltv.php?username=a';
  await saveEpgCache(url, '<?xml version="1.0"?><tv></tv>');
  const dir = path.join(CACHE_DIR, 'epg');
  const key = fileKey(url);
  const dataFile = path.join(dir, `${key}.xml`);
  const metaFile = path.join(dir, `${key}.json`);
  fs.writeFileSync(metaFile, JSON.stringify({ savedAt: Date.now(), bytes: 29 }), 'utf8');

  assert.equal(await readEpgCache(url), null);
  assert.equal(fs.existsSync(dataFile), false);
  assert.equal(fs.existsSync(metaFile), false);
});

test('urls.json guarda timestamp, descarta URLs vencidas e nao deixa temporarios', async () => {
  const recente = 'http://recente.example.com/get.php?u=1';
  const vencida = 'http://vencida.example.com/get.php?u=2';
  const agora = Date.now();
  const oitoDias = 8 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(path.join(CACHE_DIR, 'urls.json'), JSON.stringify({
    version: 1,
    urls: [
      { url: vencida, at: agora - oitoDias },
      { url: recente, at: agora },
    ],
  }), 'utf8');

  const urls = await knownUrls();
  assert.ok(urls.includes(recente));
  assert.equal(urls.includes(vencida), false, 'URL vencida nao pode voltar no boot');
  const gravado = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'urls.json'), 'utf8'));
  assert.equal(gravado.version, 1);
  assert.deepEqual(gravado.urls.map((e) => e.url), [recente]);
  assert.ok(gravado.urls[0].at > 0);

  const nova = 'http://nova.example.com/get.php?u=3';
  await rememberUrl(nova);
  const depois = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'urls.json'), 'utf8'));
  const entrada = depois.urls.find((e) => e.url === nova);
  assert.ok(entrada && Number.isFinite(entrada.at) && entrada.at > 0);
  assert.deepEqual(fs.readdirSync(CACHE_DIR).filter((n) => n.endsWith('.tmp')), []);
});

test('podas simultaneas sao serializadas e nao derrubam o cache recem-gravado', async () => {
  const url = 'http://concorrente.example.com/get.php?u=4';
  const m3u = '#EXTM3U\n#EXTINF:-1,Canal\nhttps://cdn.example.com/live/4.ts\n';
  await savePlaylistCache(url, { m3u });
  await Promise.all(Array.from({ length: 8 }, () => pruneCache('playlist', 2)));
  const lido = await readPlaylistCache(url);
  assert.ok(lido, 'o cache recem-gravado deveria continuar legivel');
  assert.equal(lido.m3u, m3u);
  const dir = path.join(CACHE_DIR, 'playlist');
  assert.ok(fs.readdirSync(dir).filter((n) => n.endsWith('.m3u')).length <= 2);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test('m3uFromChannels reconstrói uma M3U que o parser entende de novo', async () => {
  const canais = [
    {
      name: 'Canal com "aspas"',
      group: 'Canais | gerais',
      logo: 'http://logo/c1.png',
      tvgId: 'c1',
      url: 'http://provedor.example.com/live/1.ts',
      type: 'live',
    },
    {
      name: 'Filme, com virgula no nome',
      group: 'Filmes | acao',
      logo: '',
      tvgId: '',
      url: 'http://provedor.example.com/movie/2.mp4',
      type: 'movie',
    },
  ];
  const m3u = m3uFromChannels(canais);
  const indice = await parseM3U(m3u, 'http://provedor.example.com/get.php');
  assert.equal(indice.total, 2);
  assert.equal(indice.channels[0].name, 'Canal com "aspas"');
  assert.equal(indice.channels[0].group, 'Canais | gerais');
  assert.equal(indice.channels[0].logo, 'http://logo/c1.png');
  assert.equal(indice.channels[0].tvgId, 'c1');
  assert.equal(indice.channels[0].type, 'live');
  assert.equal(indice.channels[1].name, 'Filme, com virgula no nome');
  assert.equal(indice.channels[1].group, 'Filmes | acao');
  assert.equal(indice.channels[1].type, 'movie');
});

test('gravacoes simultaneas de capas e de URLs nao perdem atualizacoes', async () => {
  const coversUrl = 'http://capas.example.com/get.php?u=10';
  await saveCoversCache(coversUrl, { a: 'https://img.example.com/a.jpg' });
  await Promise.all([
    saveCoversCache(coversUrl, { b: 'https://img.example.com/b.jpg' }),
    saveCoversCache(coversUrl, { c: 'https://img.example.com/c.jpg' }),
  ]);
  const covers = await readCoversCache(coversUrl);
  assert.equal(covers.a, 'https://img.example.com/a.jpg');
  assert.equal(covers.b, 'https://img.example.com/b.jpg');
  assert.equal(covers.c, 'https://img.example.com/c.jpg');

  const u1 = 'http://concorrente1.example.com/get.php?u=11';
  const u2 = 'http://concorrente2.example.com/get.php?u=12';
  await Promise.all([rememberUrl(u1), rememberUrl(u2)]);
  const urls = await knownUrls();
  assert.ok(urls.includes(u1));
  assert.ok(urls.includes(u2));
});

test('remover a playlist apaga tambem o cache de capas dela', async () => {
  const url = 'http://capas-remover.example.com/get.php?u=13';
  await saveCoversCache(url, { 1: 'https://img.example.com/1.jpg' });
  assert.equal((await readCoversCache(url))['1'], 'https://img.example.com/1.jpg');
  await removeCache('playlist', url);
  assert.deepEqual(await readCoversCache(url), {});
});
