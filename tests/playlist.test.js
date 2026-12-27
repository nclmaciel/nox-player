/**
 * Testes do parser/indexador de playlist.
 *
 * Rodar: node --test tests/
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseM3U, indexPool, searchPage, slicePool, contentType, mediaKind } from '../lib/playlist.js';

// Pares de URLs que produzem o mesmo hash de 32 bits (djb2). Sem a
// resolucao de colisao, os dois canais ficariam com o mesmo id e o favorito
// de um apontaria para o outro.
const COLLIDING_A = 'http://cdn.example.com/live/9ard3tjyn6tgdz35ptx8l.ts';
const COLLIDING_B = 'http://cdn.example.com/live/e34mcn43yeiofl4oefwpq.ts';

const SAMPLE = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="canal1.ts" tvg-logo="http://logo/1.png" group-title="Ao Vivo",Canal Um',
  'http://cdn.example.com/live/canal1.ts',
  '#EXTINF:-1 group-title="Ao Vivo",Canal Dois',
  'http://cdn.example.com/live/canal2.ts',
  '#EXTINF:-1 group-title="Filmes",O Poderoso Chefão (2019)',
  'http://cdn.example.com/movie/user/pass/1001.mp4',
  '#EXTINF:-1 group-title="Series",Breaking Bad S01E02',
  'http://cdn.example.com/series/user/pass/2002.mp4',
  '#EXTINF:-1 group-title="Series",Breaking Bad S01E03',
  'http://cdn.example.com/series/user/pass/2003.mp4',
  '',
].join('\n');

test('parseM3U classifica canal, filme e serie', async () => {
  const data = await parseM3U(SAMPLE);
  assert.equal(data.total, 5);
  assert.equal(data.typeCounts.live, 2);
  assert.equal(data.typeCounts.movie, 1);
  assert.equal(data.typeCounts.series, 2);
});

test('parseM3U mantem logo, tvg-id e grupo', async () => {
  const data = await parseM3U(SAMPLE);
  const canal = data.channels[0];
  assert.equal(canal.name, 'Canal Um');
  assert.equal(canal.tvgId, 'canal1.ts');
  assert.equal(canal.logo, 'http://logo/1.png');
  assert.equal(canal.group, 'Ao Vivo');
  assert.equal(canal.kind, 'mpegts');
  assert.equal(canal.type, 'live');
});

test('ids de canais sao unicos mesmo quando o hash colide', async () => {
  const text = ['#EXTM3U', '#EXTINF:-1,Primeiro', COLLIDING_A, '#EXTINF:-1,Segundo', COLLIDING_B].join('\n');
  const data = await parseM3U(text);

  assert.equal(data.total, 2);
  assert.notEqual(data.channels[0].id, data.channels[1].id);
  assert.equal(data.byId.size, 2);
  // O indice por id aponta para o canal certo.
  assert.equal(data.byId.get(data.channels[0].id).name, 'Primeiro');
  assert.equal(data.byId.get(data.channels[1].id).name, 'Segundo');
});

test('o indice por id cobre todos os canais', async () => {
  const data = await parseM3U(SAMPLE);
  assert.equal(data.byId.size, data.total);
  for (const channel of data.channels) {
    assert.equal(data.byId.get(channel.id), channel);
  }
});

test('indexPool devolve os indices do grupo+tipo', async () => {
  const data = await parseM3U(SAMPLE);

  const series = indexPool(data, 'Series', 'series');
  assert.equal(series.length, 2);
  assert.deepEqual(series.map((i) => data.channels[i].name), ['Breaking Bad S01E02', 'Breaking Bad S01E03']);

  const live = indexPool(data, 'Ao Vivo', 'live');
  assert.equal(live.length, 2);

  // Grupo sem tipo: todos os canais do grupo, na ordem original.
  assert.equal(indexPool(data, 'Series', null).length, 2);
  // Tipo sem grupo: todos os canais do tipo.
  assert.equal(indexPool(data, '__all__', 'movie').length, 1);
  // Sem grupo e sem tipo: null (o chamador itera os canais direto).
  assert.equal(indexPool(data, '__all__', null), null);
  // Grupo inexistente.
  assert.deepEqual(indexPool(data, 'Nao Existe', 'live'), []);
});

test('searchPage conta o total e devolve so a janela pedida', async () => {
  const data = await parseM3U(SAMPLE);

  const page = searchPage(data, indexPool(data, '__all__', 'series'), 'breaking', 0, 1);
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);

  const second = searchPage(data, indexPool(data, '__all__', 'series'), 'breaking', 1, 1);
  assert.equal(second.total, 2);
  assert.equal(second.items.length, 1);
  assert.notEqual(page.items[0].id, second.items[0].id);
});

test('searchPage ignora acentos e maiusculas', async () => {
  const text = ['#EXTM3U', '#EXTINF:-1,Programação RTP1', 'http://x/a.ts'].join('\n');
  const data = await parseM3U(text);
  assert.equal(searchPage(data, null, 'programacao', 0, 10).total, 1);
  assert.equal(searchPage(data, null, 'RTP1', 0, 10).total, 1);
  assert.equal(searchPage(data, null, 'inexistente', 0, 10).total, 0);
});

test('slicePool pagina do fim para o comeco quando reverse', async () => {
  const data = await parseM3U(SAMPLE);
  const pool = indexPool(data, '__all__', 'series');

  const normal = slicePool(data.channels, pool, null, 0, 10);
  assert.deepEqual(normal.items.map((c) => c.name), ['Breaking Bad S01E02', 'Breaking Bad S01E03']);

  const reversed = slicePool(data.channels, pool, null, 0, 10, true);
  assert.deepEqual(reversed.items.map((c) => c.name), ['Breaking Bad S01E03', 'Breaking Bad S01E02']);

  const page = slicePool(data.channels, pool, null, 1, 1, true);
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((c) => c.name), ['Breaking Bad S01E02']);

  // O filtro de categorias bloqueadas continua valendo na ordem invertida.
  const skip = new Set([pool[1]]);
  const comFiltro = slicePool(data.channels, pool, skip, 0, 10, true);
  assert.equal(comFiltro.total, 1);
  assert.deepEqual(comFiltro.items.map((c) => c.name), ['Breaking Bad S01E02']);
});

test('contentType usa o caminho do provedor', () => {
  assert.equal(contentType('http://x/movie/u/p/1.mp4', 'Qualquer'), 'movie');
  assert.equal(contentType('http://x/series/u/p/1.mp4', 'Qualquer'), 'series');
  assert.equal(contentType('http://x/live/1.ts', 'Qualquer'), 'live');
  // Sem marcacao no caminho: MP4 e filme, a nao ser que o nome seja de episodio.
  assert.equal(contentType('http://x/vod/1.mp4', 'Filme'), 'movie');
  assert.equal(contentType('http://x/vod/1.mp4', 'Nome S01E05'), 'series');
});

test('mediaKind olha a extensao sem query nem fragmento', () => {
  assert.equal(mediaKind('http://x/a.m3u8?token=1'), 'hls');
  assert.equal(mediaKind('http://x/a.ts#frag'), 'mpegts');
  assert.equal(mediaKind('http://x/a.mp4'), 'direct');
  assert.equal(mediaKind('http://x/stream'), 'unknown');
});
