/**
 * Testes dos helpers de VOD (unitarios) e da API /api/vod/info (integracao).
 *
 * Rodar: node --test tests/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  streamCreds,
  playlistCreds,
  splitNames,
  wideImage,
  thumbImage,
  normRating,
  formatAdded,
  formatDate,
  formatDuration,
  formatMinutes,
  seriesBaseName,
  episodeTitle,
  matchSeries,
  chooseSeriesCover,
  normalizeMovie,
  normalizeSeries,
} from '../lib/vod.js';
import { NOX_TEST_TOKEN, installAuthFetch } from './noxtoken.js';

installAuthFetch();

/* ---------------- streamCreds ---------------- */

test('streamCreds deduz base, credenciais e id de um filme', () => {
  const creds = streamCreds('http://host.tv:8080/movie/abc/123/456.mp4');
  assert.equal(creds.base, 'http://host.tv:8080/');
  assert.equal(creds.user, 'abc');
  assert.equal(creds.pass, '123');
  assert.equal(creds.tipo, 'movie');
  assert.equal(creds.vodId, '456');
});

test('streamCreds deduz uma serie e ignora query/ancora', () => {
  const creds = streamCreds('https://x.tv/series/u/p/77.mkv?t=1#top');
  assert.equal(creds.tipo, 'series');
  assert.equal(creds.vodId, '77');
  assert.equal(creds.base, 'https://x.tv/');
});

test('streamCreds devolve null para URL que nao e stream VOD', () => {
  assert.equal(streamCreds('http://host.tv/live/u/p/100.m3u8'), null);
  assert.equal(streamCreds('http://host.tv/movie/u/p/arquivo.mp4'), null); // id nao numerico
  assert.equal(streamCreds(''), null);
});

test('playlistCreds extrai credenciais do get.php', () => {
  const creds = playlistCreds('https://host.tv/get.php?username=abc&password=123&type=m3u_plus');
  assert.equal(creds.base, 'https://host.tv/');
  assert.equal(creds.user, 'abc');
  assert.equal(creds.pass, '123');
  assert.equal(playlistCreds('https://host.tv/get.php?type=m3u_plus'), null);
});

/* ---------------- textos ---------------- */

test('splitNames quebra nomes por virgula e limpa espacos', () => {
  assert.deepEqual(splitNames(' A ,  B ,C '), ['A', 'B', 'C']);
  assert.deepEqual(splitNames(''), []);
  assert.deepEqual(splitNames(null), []);
});

test('wideImage prioriza backdrop e senao amplia o poster', () => {
  const poster = 'http://cdn.tv/p/w600_and_h900_bestv2/x.jpg';
  assert.equal(wideImage(poster, ['http://cdn.tv/b/w1280/y.jpg']), 'http://cdn.tv/b/w1280/y.jpg');
  assert.equal(wideImage(poster, []), 'http://cdn.tv/p/w1280_and_h720_bestv2/x.jpg');
  assert.equal(wideImage('', []), '');
});

test('normRating aceita virgula e limita 0-10', () => {
  assert.equal(normRating('7,5'), 7.5);
  assert.equal(normRating('99'), 10);
  assert.equal(normRating(''), null);
  assert.equal(normRating(null), null);
});

test('formatAdded converte unix e data ISO para dd/mm/aaaa (UTC)', () => {
  // 2025-01-08T00:00:00Z
  assert.equal(formatAdded(1736294400), '08/01/2025');
  assert.equal(formatAdded('2025-01-08'), '08/01/2025');
  assert.equal(formatAdded(''), '');
  assert.equal(formatAdded('lixo'), '');
  // Epoch 0 nao e data: o provedor usa 0 para "nunca visto".
  assert.equal(formatAdded(0), '');
});

test('formatDate le a data sem o fuso (a hora nao empurra o dia)', () => {
  assert.equal(formatDate('2024-01-15 00:00:00'), '15/01/2024');
  assert.equal(formatDate('2024-01-15'), '15/01/2024');
  assert.equal(formatDate(1736294400), '08/01/2025');
  assert.equal(formatDate(''), '');
});

test('thumbImage encolhe a imagem grande do provedor', () => {
  assert.equal(
    thumbImage('http://cdn.tv/p/w600_and_h900_bestv2/x.jpg'),
    'http://cdn.tv/p/w300_and_h450_bestv2/x.jpg',
  );
  assert.equal(thumbImage('http://cdn.tv/p/x.jpg'), 'http://cdn.tv/p/x.jpg');
  assert.equal(thumbImage(''), '');
});

test('episodeTitle tira o codigo do episodio do titulo', () => {
  assert.equal(episodeTitle('S01E02 - O inicio', 2), 'O inicio');
  assert.equal(episodeTitle('S01E02', 2), 'Episódio 2');
  assert.equal(episodeTitle('Piloto', 1), 'Piloto');
  assert.equal(episodeTitle('', 7), 'Episódio 7');
});

test('formatDuration entende HH:MM:SS e segundos', () => {
  assert.equal(formatDuration('01:33:52'), '01:33:52');
  assert.equal(formatDuration(5612), '1h 34min');
  assert.equal(formatDuration(300), '5 min');
  assert.equal(formatDuration(''), '');
});

test('formatMinutes formata o tempo de episodio do provedor', () => {
  assert.equal(formatMinutes(45), '45 min');
  assert.equal(formatMinutes('52'), '52 min');
  assert.equal(formatMinutes(0), '');
});

/* ---------------- nome/casamento de series ---------------- */

test('seriesBaseName tira o codigo do episodio', () => {
  assert.equal(seriesBaseName('Porchat S08E26'), 'Porchat');
  assert.equal(seriesBaseName('Serie S01 E04'), 'Serie');
  assert.equal(seriesBaseName('Serie'), 'Serie');
});

test('matchSeries casa por igualdade e por comeco de nome', () => {
  const lista = [
    { series_id: 1, name: 'Outra serie' },
    { series_id: 2, name: 'Que História é Essa, Porchat?' },
  ];
  assert.equal(matchSeries('Que História é Essa, Porchat? S08E26', lista).series_id, 2);
  assert.equal(matchSeries('Que História é Essa, Porchat? S08E03', lista).series_id, 2);
  // comecos: a m3u as vezes acrescenta palavras no nome do episodio
  assert.equal(matchSeries('Que História é Essa, Porchat? ao Vivo S03E01', lista).series_id, 2);
  assert.equal(matchSeries('Nada a ver 99', lista), null);
  assert.equal(matchSeries('Nome S01E01', []), null);
});

test('chooseSeriesCover prefere o provedor e usa a playlist como reserva', () => {
  const channel = { logo: 'https://playlist/capa.jpg' };
  assert.deepEqual(
    chooseSeriesCover(channel, { cover: 'https://provider/capa.jpg' }),
    { url: 'https://provider/capa.jpg', fromProvider: true },
  );
  assert.deepEqual(
    chooseSeriesCover(channel, null),
    { url: 'https://playlist/capa.jpg', fromProvider: false },
  );
  assert.deepEqual(
    chooseSeriesCover(channel, { cover: '' }),
    { url: 'https://playlist/capa.jpg', fromProvider: false },
  );
});

/* ---------------- normalizacao de payloads ---------------- */

test('normalizeMovie monta o objeto da pagina de detalhes', () => {
  const channel = { id: 'x1', name: 'RE 4K', logo: 'http://c/l.jpg', url: 'http://h/movie/u/p/402620.mp4' };
  const info = {
    name: 'Resident Evil',
    genre: 'Terror, Ficção científica',
    rating: '7.5',
    rating_5based: '3.8',
    duration: '01:33:52',
    duration_secs: 5632,
    bitrate: 4500,
    plot: ' Sinopse ',
    cast: 'Atriz X, Ator Y',
    director: 'Diretor Z',
    country: 'Estados Unidos',
    age: '16',
    tmdb_id: '1234',
    movie_image: 'http://c/poster.jpg',
    backdrop_path: ['http://c/back.jpg'],
    youtube_trailer: 'abc12345678',
    releasedate: '2026-09-16',
  };
  const detail = normalizeMovie(channel, info, { added: 1736294400, year: '2026', category_id: '299', category_ids: [299], container_extension: 'mp4' });
  assert.equal(detail.tipo, 'movie');
  assert.equal(detail.titulo, 'Resident Evil');
  assert.equal(detail.ano, '2026');
  assert.deepEqual(detail.generos, ['Terror', 'Ficção científica']);
  assert.equal(detail.nota, 7.5);
  assert.equal(detail.plot, 'Sinopse');
  assert.deepEqual(detail.elenco, ['Atriz X', 'Ator Y']);
  assert.equal(detail.fundo, 'http://c/back.jpg');
  assert.equal(detail.trailer, 'https://www.youtube.com/watch?v=abc12345678');
  assert.equal(detail.dataAdicionada, '08/01/2025');
  assert.equal(detail.streamUrl, channel.url);
  // O resto do payload do provedor tambem chega ao cliente.
  assert.equal(detail.nota5, 3.8);
  assert.equal(detail.tmdb, '1234');
  assert.equal(detail.categoria, '299');
  assert.equal(detail.categorias, '299');
  assert.equal(detail.formato, 'mp4');
  assert.equal(detail.bitrate, 4500);
  assert.equal(detail.duracaoSegundos, 5632);
  // O JSON cru nao viaja mais para o cliente (a tela mostra so o necessario).
  assert.equal(detail.crud, undefined);
});

test('normalizeMovie tolera info vazia (usa o canal)', () => {
  const channel = { id: 'x2', name: 'Filme Sem Dados', logo: '', url: 'http://h/movie/u/p/1.mp4' };
  const detail = normalizeMovie(channel, {}, {});
  assert.equal(detail.titulo, 'Filme Sem Dados');
  assert.equal(detail.nota, null);
  assert.equal(detail.trailer, '');
  assert.equal(detail.capa, '');
});

test('normalizeSeries monta temporadas e URL de episodio', () => {
  const channel = { id: 'x3', name: 'Serie S01E01', logo: '', url: 'http://h/series/u/p/77.mp4' };
  const entry = { series_id: '9', name: 'Serie', rating: '8', year: '2025' };
  const info = { episode_run_time: '45' };
  const episodes = {
    1: [
      { id: '101', episode_num: '2', title: 'S01E02', container_extension: 'mkv', info: { duration: '00:42:00' } },
      { id: '102', episode_num: '1', title: 'S01E01', container_extension: 'mp4', info: {} },
    ],
  };
  const detail = normalizeSeries(channel, entry, info, episodes, { base: 'http://h/', user: 'u', pass: 'p' });
  assert.equal(detail.tipo, 'series');
  assert.equal(detail.seriesId, '9');
  assert.equal(detail.titulo, 'Serie');
  assert.equal(detail.nota, 8);
  assert.equal(detail.duracao, '45 min');
  assert.equal(detail.temporadas.length, 1);
  assert.equal(detail.temporadas[0].temporada, '1');
  // episodios ordenados por numero
  assert.deepEqual(detail.temporadas[0].episodios.map((e) => e.num), [1, 2]);
  assert.equal(detail.temporadas[0].episodios[0].url, 'http://h/series/u/p/102.mp4');
  assert.equal(detail.temporadas[0].episodios[1].url, 'http://h/series/u/p/101.mkv');
  assert.equal(detail.temporadas[0].episodios[0].duracao, '');
  assert.equal(detail.temporadas[0].episodios[1].duracao, '00:42:00');
});

test('normalizeSeries marca o episodio que esta na URL do canal', () => {
  const channel = { id: 'x4', name: 'S S02E03', logo: '', url: 'http://h/series/u/p/55.mp4' };
  const detail = normalizeSeries(channel, { series_id: '4', name: 'S' }, {}, { 2: [{ id: '55', episode_num: '3' }] }, { base: 'http://h/', user: 'u', pass: 'p' });
  assert.equal(detail.temporadas[0].episodios[0].atual, true);
});

test('normalizeSeries leva para o cliente tudo o que a API diz do episodio', () => {
  const channel = { id: 'x5', name: 'Serie S01E01', logo: '', url: 'http://h/series/u/p/77.mp4' };
  const info = {
    episode_run_time: '45',
    cover: 'http://cdn.tv/serie.jpg',
    backdrop_path: ['http://cdn.tv/fundo1.jpg', 'http://cdn.tv/fundo2.jpg'],
    releaseDate: '2018-01-01',
    country: 'Brasil',
    age: '12',
  };
  const episodes = {
    1: [{
      id: '101',
      episode_num: '1',
      title: 'S01E01',
      container_extension: 'mkv',
      added: 1736294400,
      info: {
        plot: 'A familia vizinha se muda para o bairro.',
        duration: '00:22:15',
        duration_secs: 1335,
        released: '2018-01-01 00:00:00',
        rating: '8.4',
        bitrate: 3000,
        movie_image: 'http://cdn.tv/p/w600_and_h900_bestv2/ep.jpg',
        tmdb_id: 99,
        episode_run_time: '22',
      },
    }],
  };
  const detail = normalizeSeries(channel, { series_id: '9', name: 'Serie' }, info, episodes, { base: 'http://h/', user: 'u', pass: 'p' });
  const ep = detail.temporadas[0].episodios[0];
  assert.equal(ep.titulo, 'Episódio 1');
  assert.equal(ep.plot, 'A familia vizinha se muda para o bairro.');
  assert.equal(ep.duracao, '00:22:15');
  assert.equal(ep.duracaoSegundos, 1335);
  assert.equal(ep.lancamento, '01/01/2018');
  assert.equal(ep.nota, 8.4);
  assert.equal(ep.bitrate, 3000);
  assert.equal(ep.ext, 'mkv');
  assert.equal(ep.adicionado, '08/01/2025');
  assert.equal(ep.tmdb, '99');
  assert.equal(ep.tempoExibicao, '22 min');
  assert.equal(ep.temporada, '1');
  assert.deepEqual(ep.legendas, []);
  // O JSON cru nao viaja mais para o cliente.
  assert.equal(ep.crud, undefined);
  // A capa do episodio vem encolhida (ela entra na grade vertical).
  assert.equal(ep.capa, 'http://cdn.tv/p/w300_and_h450_bestv2/ep.jpg');
  // Ficha da serie: pais, classificacao, lancamento e os backdrops.
  assert.equal(detail.pais, 'Brasil');
  assert.equal(detail.classificacao, '12');
  assert.equal(detail.lancamento, '01/01/2018');
  assert.equal(detail.fundo, 'http://cdn.tv/fundo1.jpg');
  assert.deepEqual(detail.fundos, ['http://cdn.tv/fundo1.jpg', 'http://cdn.tv/fundo2.jpg']);
});

test('normalizeSeries usa o bloco seasons da API (capa, estreia, total, nota)', () => {
  const channel = { id: 'x6', name: 'Serie S01E01', logo: '', url: 'http://h/series/u/p/77.mp4' };
  const seasons = [{
    season_number: 1,
    name: 'Temporada 1',
    overview: 'A primeira temporada.',
    air_date: '2018-06-18',
    episode_count: 30,
    vote_average: 9,
    cover: 'http://cdn.tv/p/w600_and_h900_bestv2/t1.jpg',
  }];
  const detail = normalizeSeries(
    channel,
    { series_id: '9', name: 'Serie' },
    { rating_5based: '4.5', category_id: '7', category_ids: [7, 9], last_modified: 1736294400 },
    { 1: [{ id: '101', episode_num: '1' }] },
    { base: 'http://h/', user: 'u', pass: 'p' },
    seasons,
  );
  assert.equal(detail.temporadaInfos.length, 1);
  assert.equal(detail.temporadaInfos[0].temporada, '1');
  assert.equal(detail.temporadaInfos[0].nome, 'Temporada 1');
  assert.equal(detail.temporadaInfos[0].estreia, '18/06/2018');
  assert.equal(detail.temporadaInfos[0].total, 30);
  assert.equal(detail.temporadaInfos[0].nota, 9);
  assert.equal(detail.temporadaInfos[0].capa, 'http://cdn.tv/p/w300_and_h450_bestv2/t1.jpg');
  assert.equal(detail.nota5, 4.5);
  assert.equal(detail.categoria, '7');
  assert.equal(detail.categorias, '7, 9');
  assert.equal(detail.ultimaModificacao, '08/01/2025');
  assert.equal(detail.crud, undefined);
});

test('normalizeSeries prefere direct_source e custom_sid na URL do episodio', () => {
  const channel = { id: 'x7', name: 'Serie S01E01', logo: '', url: 'http://h/series/u/p/77.mp4' };
  const episodes = {
    1: [
      { id: '101', episode_num: '1', direct_source: 'http://cdn.tv/direto/101.mp4' },
      { id: '102', episode_num: '2', custom_sid: '999' },
    ],
  };
  const detail = normalizeSeries(channel, { series_id: '9', name: 'Serie' }, {}, episodes, { base: 'http://h/', user: 'u', pass: 'p' });
  const eps = detail.temporadas[0].episodios;
  assert.equal(eps[0].url, 'http://cdn.tv/direto/101.mp4');
  assert.equal(eps[1].url, 'http://h/series/u/p/999.mp4');
  assert.equal(eps[1].customSid, '999');
});

/* ---------------- integracao (servidor real) ---------------- */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'server.js');
// Porta dedicada: api.test.js tambem sobe um servidor (na 4399) e node --test
// roda os arquivos em paralelo — na porta compartilhada o arquivo podia cair
// no servidor do outro arquivo (com playlist ja carregada).
const PORT = 4398;
const BASE = `http://127.0.0.1:${PORT}`;

// O cache em disco do servidor (a pasta `.cache/`) fica fora do teste: sem
// isto, o servidor de teste restauraria o indice do cache de quem develope
// e o teste "sem playlist carregada" passaria a encontrar uma playlist.
const CACHE_DIR = mkdtempSync(path.join(tmpdir(), 'nox-cache-'));

test('GET /api/vod/info sem playlist carregada -> HTTP 409', async () => {
  const server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), NOX_CACHE_DIR: CACHE_DIR, NOX_TOKEN: NOX_TEST_TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const deadline = Date.now() + 15000;
    let pronto = false;
    while (Date.now() < deadline && !pronto) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        pronto = res.ok;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(pronto, 'servidor nao subiu');
    const res = await fetch(`${BASE}/api/vod/info?id=abc`);
    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.ok, false);
  } finally {
    server.kill();
  }
});

test('GET /api/vod/info sem id -> HTTP 400', async () => {
  const server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), NOX_CACHE_DIR: CACHE_DIR, NOX_TOKEN: NOX_TEST_TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const deadline = Date.now() + 15000;
    let pronto = false;
    while (Date.now() < deadline && !pronto) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        pronto = res.ok;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(pronto, 'servidor nao subiu');
    const res = await fetch(`${BASE}/api/vod/info`);
    assert.equal(res.status, 400);
  } finally {
    server.kill();
  }
});
