/**
 * Fotos do elenco via TMDB.
 *
 * A API do provedor (Xtream) manda o elenco como texto (`cast`/`actors`), sem
 * fotos. O TMDB guarda os retratos dos atores; o provedor entrega o `tmdb_id`
 * do titulo dentro de `get_vod_info` / `get_series_info`, o que basta para
 * buscar o elenco completo:
 *
 *   filme -> GET /3/movie/<id>/credits
 *   serie -> GET /3/tv/<id>/aggregate_credits
 *
 * A chave e opcional: sem ela a pagina de detalhes continua mostrando o elenco
 * em texto, como ja fazia. Com a chave configurada (config.json ou
 * TMDB_API_KEY no ambiente), o servidor busca os retratos e entrega ao
 * navegador, que exibe uma fileira de fotos abaixo do texto.
 */

import { fetchJson } from './upstream.js';

/** Base publica da API v3 do TMDB. */
const TMDB_BASE = 'https://api.themoviedb.org/3';
/** Retratos em tamanho medio: nitidos e leves (usada em cards pequenos). */
const TMDB_IMG = 'https://image.tmdb.org/t/p/w185';
/** Teto da chave: cobre as chaves v3 (32 chars) e os tokens v4 (JWT). */
const TMDB_CHAVE_MIN = 16;
const TMDB_CHAVE_MAX = 256;
/** Quantos atores vem na fileira de fotos (o TMDB entrega a ordem de credito). */
const ELENCO_FOTOS_MAX = 12;
/** Tempo maximo por consulta ao TMDB. */
const TMDB_TIMEOUT_MS = 8_000;

/**
 * A chave parece valida?
 *
 * Aceita a chave v3 (letras/números) e o token v4 (JWT, com pontos). O valor
 * nunca e' registrado: entra so na URL do pedido ao TMDB.
 *
 * @param {unknown} chave
 * @returns {boolean}
 */
export function chaveTmdbValida(chave) {
  if (typeof chave !== 'string') return false;
  const valor = chave.trim();
  if (valor.length < TMDB_CHAVE_MIN || valor.length > TMDB_CHAVE_MAX) return false;
  return /^[A-Za-z0-9._-]+$/.test(valor);
}

/**
 * Chave do TMDB definida pela variavel de ambiente `TMDB_API_KEY`.
 *
 * Tem prioridade sobre a gravada no config.json (util em testes e instalacoes
 * que preferem nao gravar segredo em disco).
 *
 * @returns {string}
 */
export function chaveTmdbDoAmbiente() {
  const valor = String(process.env.TMDB_API_KEY || '').trim();
  return chaveTmdbValida(valor) ? valor : '';
}

/**
 * URL da consulta de credito no TMDB.
 *
 * @param {'movie'|'series'} tipo
 * @param {string|number} tmdbId
 * @param {string} chave
 * @returns {URL}
 */
export function urlElencoTmdb(tipo, tmdbId, chave) {
  const caminho = tipo === 'series' ? 'tv' : 'movie';
  const final = tipo === 'series' ? 'aggregate_credits' : 'credits';
  const url = new URL(`${TMDB_BASE}/${caminho}/${String(tmdbId)}/${final}`);
  url.searchParams.set('language', 'pt-BR');
  // Token v4 (read access token): nao vai na URL, somente no header
  // Authorization (ver headersTmdb).
  if (!/^eyJ[A-Za-z0-9._-]+$/.test(String(chave))) {
    url.searchParams.set('api_key', String(chave).trim());
  }
  return url;
}

/**
 * Headers do pedido ao TMDB (token v4 no header; chave v3 nao precisa).
 *
 * @param {string} chave
 * @returns {Record<string, string>}
 */
export function headersTmdb(chave) {
  const valor = String(chave || '').trim();
  if (/^eyJ[A-Za-z0-9._-]+$/.test(valor)) return { Authorization: `Bearer ${valor}` };
  return {};
}

/** Nome do personagem dentro das duas formas que o TMDB usa. */
function personagemDe(item) {
  const papel = Array.isArray(item.roles) ? item.roles[0] : null;
  return String((papel && papel.character) || item.character || '').trim();
}

/**
 * Resposta `credits`/`aggregate_credits` -> fileira de atores com foto.
 *
 * Fica so quem tem nome e retrato; a ordem e a de credito do TMDB (os primeiros
 * sao o elenco principal). Sem foto o item sai: a fileira e' de fotos.
 *
 * @param {object} dados corpo JSON do TMDB
 * @returns {Array<{nome: string, personagem: string, foto: string}>}
 */
export function normalizarElencoTmdb(dados) {
  const bruto = Array.isArray(dados && dados.cast) ? dados.cast : [];
  const elenco = [];
  for (const item of bruto) {
    const nome = String(item && item.name ? item.name : '').trim();
    const perfil = String(item && item.profile_path ? item.profile_path : '').trim();
    if (!nome || !perfil) continue;
    if (elenco.some((pessoa) => pessoa.id === Number(item.id))) continue;
    elenco.push({
      id: Number(item.id) || 0,
      nome,
      personagem: personagemDe(item),
      foto: `${TMDB_IMG}${perfil}`,
    });
    if (elenco.length >= ELENCO_FOTOS_MAX) break;
  }
  return elenco.map(({ id, nome, personagem, foto }) => ({ id, nome, personagem, foto }));
}

/** Erro com o status HTTP do TMDB, para a rota traduzir sem vazar a chave. */
class ErroTmdb extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ErroTmdb';
    this.status = status;
  }
}

/**
 * Busca o elenco com fotos no TMDB.
 *
 * @param {object} opcoes
 * @param {'movie'|'series'} opcoes.tipo
 * @param {string|number} opcoes.tmdbId
 * @param {string} opcoes.chave chave v3 ou token v4
 * @param {(url: any, headers: any, timeout: number) => Promise<any>} [opcoes.buscar]
 *   injecao usada pelos testes (padrao: `fetchJson` de upstream.js)
 * @returns {Promise<Array<{id: number, nome: string, personagem: string, foto: string}>>}
 */
export async function buscarElencoTmdb({ tipo, tmdbId, chave, buscar = fetchJson }) {
  if (!chaveTmdbValida(chave)) throw new ErroTmdb('A chave do TMDB nao e valida.', 400);
  const id = String(tmdbId).trim();
  if (!/^\d+$/.test(id)) throw new ErroTmdb('O id do TMDB precisa ser numerico.', 400);
  const url = urlElencoTmdb(tipo === 'series' ? 'series' : 'movie', id, chave);
  let dados;
  try {
    dados = await buscar(url, headersTmdb(chave), TMDB_TIMEOUT_MS);
  } catch (err) {
    const status = err && err.status;
    if (status === 401 || status === 403) throw new ErroTmdb('A chave do TMDB foi recusada.', status);
    if (status === 404) throw new ErroTmdb('Este titulo nao foi encontrado no TMDB.', 404);
    throw new ErroTmdb('O TMDB nao respondeu agora.', status || 0);
  }
  return normalizarElencoTmdb(dados);
}
