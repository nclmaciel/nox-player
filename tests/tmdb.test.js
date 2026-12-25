/**
 * Testes do modulo TMDB (fotos do elenco).
 *
 * Tudo aqui e' puro: a consulta ao TMDB e' injetada, entao a suíte nao depende
 * de internet nem de chave real.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chaveTmdbValida,
  chaveTmdbDoAmbiente,
  urlElencoTmdb,
  headersTmdb,
  normalizarElencoTmdb,
  buscarElencoTmdb,
} from '../lib/tmdb.js';

const CHAVE_V3 = 'a'.repeat(32);
const TOKEN_V4 = `eyJ${'b'.repeat(24)}.${'c'.repeat(24)}.${'d'.repeat(24)}`;

test('chaveTmdbValida aceita chave v3 e token v4', () => {
  assert.equal(chaveTmdbValida(CHAVE_V3), true);
  assert.equal(chaveTmdbValida(TOKEN_V4), true);
});

test('chaveTmdbValida recusa valores vazios, curtos ou com caracteres estranhos', () => {
  assert.equal(chaveTmdbValida(''), false);
  assert.equal(chaveTmdbValida(null), false);
  assert.equal(chaveTmdbValida(123), false);
  assert.equal(chaveTmdbValida('curta'), false);
  assert.equal(chaveTmdbValida('tem espaço na chave'), false);
  assert.equal(chaveTmdbValida(`x${'!'.repeat(32)}`), false);
});

test('chaveTmdbDoAmbiente le TMDB_API_KEY quando valida', () => {
  const anterior = process.env.TMDB_API_KEY;
  try {
    process.env.TMDB_API_KEY = CHAVE_V3;
    assert.equal(chaveTmdbDoAmbiente(), CHAVE_V3);
    process.env.TMDB_API_KEY = 'invalida';
    assert.equal(chaveTmdbDoAmbiente(), '');
    delete process.env.TMDB_API_KEY;
    assert.equal(chaveTmdbDoAmbiente(), '');
  } finally {
    if (anterior === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = anterior;
  }
});

test('urlElencoTmdb monta os caminhos de filme e serie com idioma pt-BR', () => {
  const filme = urlElencoTmdb('movie', '411772', CHAVE_V3);
  assert.equal(filme.pathname, '/3/movie/411772/credits');
  assert.equal(filme.searchParams.get('language'), 'pt-BR');
  assert.equal(filme.searchParams.get('api_key'), CHAVE_V3);

  const serie = urlElencoTmdb('series', '1399', CHAVE_V3);
  assert.equal(serie.pathname, '/3/tv/1399/aggregate_credits');
  assert.equal(serie.searchParams.get('api_key'), CHAVE_V3);
});

test('urlElencoTmdb nao grava token v4 na URL', () => {
  const url = urlElencoTmdb('movie', '5', TOKEN_V4);
  assert.equal(url.searchParams.has('api_key'), false);
  assert.deepEqual(headersTmdb(TOKEN_V4), { Authorization: `Bearer ${TOKEN_V4}` });
  assert.deepEqual(headersTmdb(CHAVE_V3), {});
});

test('normalizarElencoTmdb filtra, tira duplicados e monta a URL da foto', () => {
  const elenco = normalizarElencoTmdb({
    cast: [
      { id: 1, name: 'Atriz Um', character: 'Papel Um', profile_path: '/um.jpg' },
      { id: 1, name: 'Atriz Um', character: 'Duplicado', profile_path: '/duplicado.jpg' },
      { id: 2, name: 'Ator Sem Foto', profile_path: null },
      { id: 3, name: 'Ator Duplicado', roles: [{ character: 'Papel Tres' }], profile_path: '/tres.jpg' },
      { id: 4, name: '', profile_path: '/quatro.jpg' },
    ],
  });
  assert.deepEqual(elenco, [
    { id: 1, nome: 'Atriz Um', personagem: 'Papel Um', foto: 'https://image.tmdb.org/t/p/w185/um.jpg' },
    { id: 3, nome: 'Ator Duplicado', personagem: 'Papel Tres', foto: 'https://image.tmdb.org/t/p/w185/tres.jpg' },
  ]);
});

test('normalizarElencoTmdb para em 12 pessoas', () => {
  const cast = Array.from({ length: 20 }, (_, i) => ({ id: i, name: `Ator ${i}`, profile_path: `/p${i}.jpg` }));
  assert.equal(normalizarElencoTmdb({ cast }).length, 12);
});

test('buscarElencoTmdb usa o buscador injetado', async () => {
  const chamado = [];
  const elenco = await buscarElencoTmdb({
    tipo: 'series',
    tmdbId: '1399',
    chave: CHAVE_V3,
    buscar: async (url, headers, timeout) => {
      chamado.push({ pathname: url.pathname, headers, timeout });
      return { cast: [{ id: 7, name: 'Jon Snow', profile_path: '/snow.jpg' }] };
    },
  });
  assert.deepEqual(elenco, [
    { id: 7, nome: 'Jon Snow', personagem: '', foto: 'https://image.tmdb.org/t/p/w185/snow.jpg' },
  ]);
  assert.equal(chamado.length, 1);
  assert.equal(chamado[0].pathname, '/3/tv/1399/aggregate_credits');
  assert.equal(chamado[0].timeout, 8_000);
});

test('buscarElencoTmdb valida id e chave antes de consultar', async () => {
  await assert.rejects(
    () => buscarElencoTmdb({ tipo: 'movie', tmdbId: 'abc', chave: CHAVE_V3, buscar: async () => ({}) }),
    /numerico/,
  );
  await assert.rejects(
    () => buscarElencoTmdb({ tipo: 'movie', tmdbId: '1', chave: '', buscar: async () => ({}) }),
    /nao e valida/,
  );
});

test('buscarElencoTmdb traduz os erros do TMDB', async () => {
  const erro401 = Object.assign(new Error('x'), { status: 401 });
  await assert.rejects(
    () => buscarElencoTmdb({ tipo: 'movie', tmdbId: '1', chave: CHAVE_V3, buscar: async () => { throw erro401; } }),
    /chave do TMDB foi recusada/,
  );
  const erro404 = Object.assign(new Error('x'), { status: 404 });
  await assert.rejects(
    () => buscarElencoTmdb({ tipo: 'movie', tmdbId: '1', chave: CHAVE_V3, buscar: async () => { throw erro404; } }),
    /nao foi encontrado no TMDB/,
  );
});
