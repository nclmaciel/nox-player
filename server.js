/**
 * Servidor local do Nox Player.
 *
 * Divisao de trabalho:
 *  - o Node baixa, parseia e indexa a playlist M3U (ate ~316 mil canais) e o
 *    EPG XMLTV, expondo paginas via API;
 *  - o browser so recebe a pagina visivel (200 canais) e faz o playback
 *    atraves de /api/proxy, que elimina o bloqueio de CORS.
 *
 * Rotas:
 *   GET  /api/health
 *   GET  /api/playlist?url=&refresh=1    -> carrega/indexa a playlist
 *   GET  /api/status?url=                 -> progresso do carregamento
 *   GET  /api/probe?url=                  -> tipo real da fonte (mpegts/hls/direct)
 *   GET  /api/channels?group=&q=&offset=&limit=
 *   POST /api/channels/favorites          -> { ids: [...] }
 *   POST /api/channels/ids                -> { ids: [...] } (canais por id)
 *   GET  /api/vod/info?id=<idCanal>       -> detalhes de filme/serie (Xtream)
 *   GET  /api/vod/covers?ids=a,b,c        -> capas das series (lote)
 *   GET  /api/account?url=                -> validade da playlist (conta)
 *   GET  /api/parental                    -> estado do controle dos pais (PIN)
 *   POST /api/parental/check              -> { pin } confere o PIN
 *   POST /api/parental/pin                -> { atual, novo } troca o PIN
 *   GET  /api/epg?url=&refresh=1
 *   GET  /api/epg/channel?id=<idCanal>
 *   GET  /api/epg/now?group=
 *   POST /api/cache/clear                 -> { url, epgUrl } apaga o cache de uma playlist
 *   GET  /api/proxy?url=                  -> stream repassar (CORS + Range + HLS rewrite)
 *
 * Controle dos pais: as categorias adultas ficam trancadas. O browser manda o
 * PIN no header `X-Parental-Pin`; sem ele (ou com o PIN errado) o servidor
 * responde 403 e nao entrega o conteudo adulto.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { parseM3U, channelsOfGroup, indexPool, searchPage, seriesSearchPage, slicePool, CONTENT_TYPES } from './lib/playlist.js';
import { streamCreds, playlistCreds, matchSeries, normalizeMovie, normalizeSeries, seriesBaseName, chooseSeriesCover } from './lib/vod.js';
import { CATEGORY_ACTIONS, normalizeCategoryList, matchCategory, organizeCategories } from './lib/categories.js';
import { analyzeAdultContent } from './lib/adult.js';
import { parseEpg, programmesFor, epgIdFor } from './lib/epg.js';
import { proxyRequest } from './lib/proxy.js';
import { fetchUpstream, fetchJson, readBuffer } from './lib/upstream.js';
import {
  diskCacheStatus,
  rememberUrl,
  removeCache,
  readPlaylistCache,
  savePlaylistCache,
  readEpgCache,
  saveEpgCache,
  knownUrls,
} from './lib/diskcache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';

const MAX_TEXT_BYTES = 300 * 1024 * 1024;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

/* ------------------------------------------------------------------ */
/* configuracao local (opcional)                                       */
/* ------------------------------------------------------------------ */
//
// O "config.json" na raiz do projeto guarda so as preferencias do
// servidor. Ele e' opcional.
//
// O player NAO tem playlist padrao: quem escolhe a playlist e' o usuario,
// que cola a URL de qualquer servidor na pagina de Playlists. O servidor
// nao guarda nem sugere nenhuma — ele apenas indexa e serve o que o
// usuario pediu.
//
//   { "parentalPin": "0000" }
//
// O config.json do projeto (a pasta dele pode ser apontada para outro
// arquivo — e' assim que os testes nao mexem no config de verdade).
const CONFIG_FILE = process.env.NOX_CONFIG
  ? path.resolve(process.env.NOX_CONFIG)
  : path.join(__dirname, 'config.json');

function loadLocalConfig() {
  const file = CONFIG_FILE;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      // PIN do controle dos pais: 4 digitos. O padrao e' "0000".
      parentalPin: typeof parsed.parentalPin === 'string' && /^\d{4}$/.test(parsed.parentalPin.trim())
        ? parsed.parentalPin.trim()
        : '0000',
      // Token de sessao da API local: gerado na primeira execucao e guardado
      // aqui. So o navegador que carregou o app recebe o cookie com ele.
      apiToken: typeof parsed.apiToken === 'string' && /^[a-f0-9]{48,64}$/i.test(parsed.apiToken.trim())
        ? parsed.apiToken.trim()
        : '',
    };
  } catch {
    // Sem config.json (ou com JSON invalido): o app segue com o PIN padrao.
    return { parentalPin: '0000', apiToken: '' };
  }
}

const CONFIG = loadLocalConfig();

/**
 * Token que autoriza chamadas a /api/*.
 *
 * O servidor so escuta em 127.0.0.1, mas isso nao basta: qualquer site
 * aberto no navegador poderia chamar a API do app (roubar a URL da playlist
 * com usuario/senha, disparar downloads, forcar o PIN). O token vai num
 * cookie SameSite=Strict (sem acesso via JS) e no header X-Nox-Token; sem
 * ele, nenhuma rota /api responde.
 *
 * NOX_TOKEN no ambiente sobrescreve o token salvo (usado pelos testes).
 */
const API_TOKEN = (() => {
  const fromEnv = String(process.env.NOX_TOKEN || '').trim();
  if (fromEnv.length >= 8) return fromEnv;
  if (CONFIG.apiToken) return CONFIG.apiToken;
  const generated = crypto.randomBytes(24).toString('hex');
  try { saveLocalConfig({ apiToken: generated }); } catch { /* usa em memoria */ }
  return generated;
})();

// O PIN pode ser trocado em tempo de execucao (Configuracoes -> Controle dos
// pais): o valor novo e' gravado no config.json.
let parentalPin = CONFIG.parentalPin || '0000';

/**
 * Grava o config.json preservando o resto das chaves.
 *
 * As chaves de playlist (`playlistUrl`/`epgUrl`) sao removidas: o player nao
 * tem playlist padrao — uma URL antiga esquecida no arquivo so faria
 * confusao (ela nao e' lida por nada).
 *
 * @param {object} patch campos a atualizar
 */
function saveLocalConfig(patch) {
  const file = CONFIG_FILE;
  let atual = {};
  try {
    atual = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* arquivo novo: comeca vazio */ }
  const novo = { ...atual, ...patch };
  delete novo.playlistUrl;
  delete novo.epgUrl;
  fs.writeFileSync(file, `${JSON.stringify(novo, null, 2)}\n`, 'utf8');
  return novo;
}

/**
 * O PIN informado bate com o configurado?
 *
 * @param {string} pin
 * @returns {boolean}
 */
function pinValido(pin) {
  const informado = String(pin || '').trim();
  if (!informado) return false;
  const a = Buffer.from(informado);
  const b = Buffer.from(String(parentalPin));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Freio de forca bruta no PIN: 5 erros por minuto de tranca. O PIN tem 4
 * digitos; sem limite, um site qualquer (ou um script local) testaria as
 * 10 mil combinacoes em segundos.
 */
const PIN_MAX_FALHAS = 5;
const PIN_JANELA_MS = 60 * 1000;
const pinFalhas = { count: 0, bloqueadoAte: 0 };

function pinBloqueado() {
  return Date.now() < pinFalhas.bloqueadoAte;
}

function registrarFalhaPin() {
  pinFalhas.count += 1;
  if (pinFalhas.count >= PIN_MAX_FALHAS) {
    pinFalhas.count = 0;
    pinFalhas.bloqueadoAte = Date.now() + PIN_JANELA_MS;
  }
}

function limparFalhasPin() {
  pinFalhas.count = 0;
  pinFalhas.bloqueadoAte = 0;
}

/**
 * O pedido traz o PIN correto (header X-Parental-Pin)?
 *
 * O PIN viaja no header (e nao na URL) para nao sobrar no historico do
 * navegador nem no log do servidor.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function pinDoRequest(req) {
  const header = req && req.headers ? req.headers['x-parental-pin'] : '';
  return pinValido(Array.isArray(header) ? header[0] : header);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.m3u': 'audio/x-mpegurl; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Sem CORS aberto: o app fala com a API somente pela mesma origem. Paginas
 * de terceiros nao conseguem ler respostas do servidor local nem disparar
 * acoes (o navegador bloqueia ate o preflight). Mas isso sozinho nao basta —
 * a guarda X-Nox-Token/Sec-Fetch-Site esta em `requisicaoAutorizada`.
 */

/** Cookie de sessao enviado para as paginas do proprio app. */
const SESSION_COOKIE = 'nox_session';

/** Compara strings em tempo constante (tamanhos iguais). */
function tokenIgual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Extrai um cookie do header Cookie. */
function cookieValue(req, nome) {
  const raw = req.headers.cookie;
  if (!raw) return '';
  for (const trecho of String(raw).split(';')) {
    const i = trecho.indexOf('=');
    if (i > 0 && trecho.slice(0, i).trim() === nome) {
      return decodeURIComponent(trecho.slice(i + 1).trim());
    }
  }
  return '';
}

/** A requisicao traz o token de sessao? (cookie ou header X-Nox-Token) */
function requisicaoAutorizada(req) {
  const cookieToken = cookieValue(req, SESSION_COOKIE);
  if (cookieToken && tokenIgual(cookieToken, API_TOKEN)) return true;
  const headerToken = req.headers['x-nox-token'];
  if (headerToken && tokenIgual(String(headerToken), API_TOKEN)) return true;
  return false;
}

/**
 * Rejeita chamadas cross-site sinalizadas pelo navegador
 * (Sec-Fetch-Site: cross-site). Ausencia do header e tratada como local
 * (curl, WebViews antigos) e cai na exigencia do token acima.
 */
function secFetchOk(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  return !site || site === 'same-origin' || site === 'same-site' || site === 'none';
}

/** Guarda unica para /api/*: token + Sec-Fetch-Site. */
function rotaApiPermitida(req, res) {
  if (!secFetchOk(req)) {
    sendJson(res, 403, { ok: false, error: 'Origem nao permitida.' });
    return false;
  }
  if (!requisicaoAutorizada(req)) {
    sendJson(res, 401, { ok: false, error: 'Sessao invalida. Recarregue o app.' });
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* estado + cache                                                      */
/* ------------------------------------------------------------------ */

// A playlist e o EPG nao sao guardados (nem em memoria, nem em disco): cada
// abertura busca a lista atual do provedor. O que sobra de cache aqui e' o
// progresso do carregamento e a promessa em curso (para dois pedidos do mesmo
// arquivo nao baixarem 90 MB ao mesmo tempo).
const loadingState = new Map(); // url -> { state, bytes, total, message, error, at }
const pendingPlaylist = new Map(); // url -> Promise (evita baixar 76 MB duas vezes)
const pendingEpg = new Map();
const downloadsAtivos = new Map(); // url -> AbortController (cancelar download em curso)

const LOADING_TTL_MS = 60 * 60 * 1000;
const LOADING_MAX = 200;

/** Atualiza `loadingState`, expurgando entradas antigas para nao vazar memoria. */
function touchLoading(key, value) {
  const agora = Date.now();
  if (loadingState.size >= LOADING_MAX) {
    for (const [k, v] of loadingState) {
      if (agora - (v.at || 0) > LOADING_TTL_MS || loadingState.size >= LOADING_MAX) {
        loadingState.delete(k);
      } else {
        break;
      }
    }
  }
  loadingState.set(key, { ...value, at: agora });
}

/** Aborta um download em andamento (usado pelo cache/clear). */
function cancelarDownload(key) {
  const controller = downloadsAtivos.get(key);
  if (controller) {
    downloadsAtivos.delete(key);
    controller.abort();
  }
}

function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || /cancelado/i.test(err.message || ''));
}
let currentPlaylist = null; // indice em memoria da playlist carregada
let currentEpg = null;
let currentEpgUrl = ''; // chave (URL normalizada) do EPG em currentEpg

/* Detalhes de VOD: sessao sinopse/elenco/temporadas moram na API do provedor
 * (player_api.php) e sao buscados sob demanda. Estes caches evitam repetir o
 * pedido quando o usuario abre varios detalhes seguidos (ou arrasta a janela
 * de episodios de uma serie). */
const VOD_TTL = 10 * 60 * 1000;
const VOD_INFO_MAX = 400; // detalhes montados + episodio -> series_id (leve)
const VOD_LIST_MAX = 16; // categorias + listas de series (~0,5 MB por lista)
const vodInfoCache = new Map(); // "movie:<id>" / "serie:<id>" -> { data, at }
const vodListCache = new Map(); // base|user(:categoria) -> { data, at }
const pendingVod = new Map(); // chave -> Promise (mesmo detalhe pedido 2x)
// Dados da conta (validade da playlist): uma entrada por provedor.
const ACCOUNT_MAX = 8;
const accountCache = new Map(); // base|user -> { data, at }

function normalizeTarget(raw) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

/** Converte um parametro de query em inteiro dentro dos limites. */
function toInt(raw, fallback, min, max) {
  // Sem o parametro (null/undefined/vazio) vale o padrao: `Number(null)` e' 0
  // (um numero valido), e sem esta guarda o "limit" caia no minimo (1) em
  // vez do padrao, devolvendo uma unica linha por pedido.
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Resposta HTTP. Sem CORS: a API so atende a propria pagina do app
 * (Same Origin) e ferramentas locais com o token de sessao.
 */
function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : String(body);
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function sendJson(res, status, value) {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8' });
}

/** Baixa um recurso texto com progresso (a playlist tem dezenas de MB). */
async function fetchTextWithProgress(url, state, signal = undefined) {
  const { req, res } = await fetchUpstream(url, {}, 'GET', 180_000, { signal });
  if (res.statusCode >= 400) {
    req.destroy();
    const err = new Error(`O provedor respondeu HTTP ${res.statusCode}`);
    // O status permite distinguir falha passageira (5xx) de definitiva
    // (senha errada, 404) — ver isTransientError.
    err.status = res.statusCode;
    throw err;
  }
  const total = Number(res.headers['content-length'] || 0);
  if (total && total > MAX_TEXT_BYTES) {
    req.destroy();
    throw new Error(`Arquivo muito grande (${(total / 1024 / 1024).toFixed(0)} MB)`);
  }
  const buffer = await readBuffer(res, MAX_TEXT_BYTES, (size) => {
    if (state) {
      state.bytes = size;
      state.total = total;
    }
  });
  req.destroy();
  return buffer.toString('utf8');
}

/**
 * A falha parece passageira (o provedor volta a responder) ou definitiva?
 *
 * 4xx nao volta sozinho: senha errada, URL inexistente ou conta bloqueada
 * exigem acao do usuario — insistir so gasta tempo. 5xx, timeout e conexao
 * derrubada no meio do download voltam em segundos: e' o jeito do provedor
 * recusar conexoes em rajada.
 */
function isTransientError(err) {
  if (!err) return false;
  // Falha marcada pelo validador de conteudo (corpo vazio ou invalido).
  if (err.transient) return true;
  const status = Number(err.status || 0);
  if (status >= 400 && status < 500) return false;
  if (status >= 500) return true;
  // AggregateError: o Node agrupa as tentativas de conexao (IPv4/IPv6).
  if (Array.isArray(err.errors) && err.errors.length) return true;
  const message = String(err.message || '').toLowerCase();
  return /tempo de resposta esgotado|conexao interrompida|econnreset|econnrefused|etimedout|epipe|socket hang up|falha de rede/.test(message);
}

/**
 * Baixa um recurso grande do provedor, repetindo quando a falha e'
 * passageira.
 *
 * Sem isto, um 502 no meio dos 76 MB da playlist (ou dos 15 MB do EPG)
 * deixava o app sem provedor ate o usuario clicar "Recarregar" de novo — o
 * provedor recusava conexoes em rajada com frequencia suficiente para
 * acontecer. Agora o download repete sozinho, com espera crescente.
 *
 * O `validar` olha o conteudo devolvido: o provedor as vezes responde 200
 * com o corpo VAZIO (a geracao do XMLTV estourou o tempo limite dele) — o
 * download "funcionou", mas nao veio nada. Sem esta checagem, o app ficaria
 * sem programacao e sem catalogo, sem nem tentar de novo.
 *
 * @param {URL} target destino
 * @param {object|null} state estado do progresso
 * @param {number} [tentativas] quantas vezes tentar
 * @param {((texto: string) => string|null)} [validar] devolve a mensagem do
 *   problema (ou null quando o conteudo esta bom)
 * @param {AbortSignal} [signal] cancela tudo (cache limpo / troca de playlist)
 * @returns {Promise<string>} o texto baixado
 */
async function fetchTextWithRetry(target, state, tentativas = 3, validar = null, signal = undefined) {
  let ultimoErro = null;
  for (let i = 0; i < tentativas; i += 1) {
    if (signal && signal.aborted) {
      const err = new Error('Download cancelado.');
      err.name = 'AbortError';
      throw err;
    }
    try {
      const text = await fetchTextWithProgress(target, state, signal);
      if (validar) {
        const problema = validar(text);
        if (problema) {
          const err = new Error(problema);
          // Passageira: o provedor tenta gerar o arquivo de novo.
          err.transient = true;
          throw err;
        }
      }
      return text;
    } catch (err) {
      ultimoErro = err;
      if (signal && signal.aborted) break; // cancelado: nao insiste
      if (i === tentativas - 1 || !isTransientError(err)) break;
      const espera = 1000 * (i + 1);
      if (state) {
        // Zera o progresso: a barra da tentativa que falhou nao deve
        // conviver com a contagem da que esta comecando.
        state.bytes = 0;
        state.total = 0;
        state.message = `O provedor falhou (${describeError(err)}). `
          + `Nova tentativa em ${(espera / 1000).toFixed(0)}s (${i + 2}/${tentativas})...`;
      }
      await new Promise((resolve) => setTimeout(resolve, espera));
    }
  }
  throw ultimoErro;
}

/**
 * O texto baixado e' uma playlist de verdade?
 *
 * O provedor pode responder 200 com o corpo vazio (ou com um HTML de
 * erro). Sem esta checagem, o servidor indexaria uma playlist de zero
 * itens e o app ficaria sem catalogo.
 *
 * @param {string} texto conteudo baixado
 * @returns {string|null} a mensagem do problema, ou null se estiver bom
 */
function problemaDaPlaylist(texto) {
  const limpo = String(texto || '').trim();
  if (!limpo) return 'O provedor devolveu a playlist vazia.';
  if (!/#EXTM3U/i.test(limpo) && !/#EXTINF/i.test(limpo)) {
    return 'O provedor devolveu um conteudo que nao parece uma playlist M3U.';
  }
  return null;
}

/**
 * O texto baixado e' um XMLTV de verdade?
 *
 * @param {string} texto conteudo baixado
 * @returns {string|null} a mensagem do problema, ou null se estiver bom
 */
function problemaDoEpg(texto) {
  const limpo = String(texto || '').trim();
  if (!limpo) return 'O provedor devolveu a programacao vazia.';
  if (!/<tv[\s>]/i.test(limpo)) {
    return 'O provedor devolveu um conteudo que nao parece um XMLTV.';
  }
  // Um <tv> sem canais nem programas nao serve para nada: o provedor
  // cortou a geracao no meio.
  if (!/<channel[\s>]/i.test(limpo) && !/<programme[\s>]/i.test(limpo)) {
    return 'O provedor devolveu uma programacao sem canais nem programas.';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* playlist                                                            */
/* ------------------------------------------------------------------ */

/**
 * Categorias oficiais do provedor (Xtream): uma lista por tipo de conteudo.
 *
 * Sao tres consultas pequenas (live, vod, series) que devolvem a taxonomia
 * do provedor — e' ela que separa as categorias de canais, filmes e series.
 * A resposta fica em cache (mesma politica das listas de series) porque o
 * provedor recusa conexoes em rajada.
 *
 * @param {{base: string, user: string, pass: string}} creds credenciais do provedor
 * @returns {Promise<{live: object[], movie: object[], series: object[]}>}
 */
async function providerCategories(creds) {
  const out = { live: [], movie: [], series: [] };
  const tipos = Object.keys(CATEGORY_ACTIONS);
  await emLote(tipos.map((type) => async () => {
    const key = `${creds.base}|${creds.user}:cats:${type}`;
    const cached = vodCacheGet(vodListCache, key);
    if (cached) {
      out[type] = cached;
      return;
    }
    try {
      const raw = await comTentativa(() => playerApi(creds, CATEGORY_ACTIONS[type]));
      const data = normalizeCategoryList(raw);
      vodCachePut(vodListCache, key, data, VOD_LIST_MAX);
      out[type] = data;
    } catch {
      // Sem as categorias da API, a playlist M3U continua organizando as
      // tres bibliotecas pelos grupos dela.
      out[type] = [];
    }
  }), 2);
  return out;
}

/**
 * Organiza a playlist pelas categorias do provedor.
 *
 * Sem credenciais de Xtream na URL (ou com o provedor fora do ar), cada
 * grupo da playlist vira uma categoria da aba correspondente — o
 * comportamento anterior, agora com as categorias separadas por tipo.
 *
 * As categorias oficiais sao devolvidas junto: elas sao gravadas no cache
 * em disco, para o indice restaurado ter a mesma lista de categorias do
 * original (sem elas, a navegacao usaria os grupos da M3U).
 *
 * @param {object} playlist indice devolvido por parseM3U
 * @returns {Promise<{data: object, apiCategories: object|null}>}
 */
/**
 * O cache dura o DIA: playlist (90 MB) e EPG (7 MB) so' sao buscados do
 * provedor na primeira entrada do dia. Nas entradas seguintes o servidor le o
 * que ja' baixou hoje e devolve na hora — sem tocar no provedor.
 *
 * A data oficial e' a da gravacao (`savedAt`), nao a do relogio de quem
 * pergunta: assim a regra e' a mesma para o app e para o navegador.
 *
 * @param {number} ts quando o cache foi gravado
 * @returns {boolean} true se foi hoje
 */
function guardadoHoje(ts) {
  if (!ts) return false;
  const antes = new Date(ts);
  const agora = new Date();
  return antes.getFullYear() === agora.getFullYear()
    && antes.getMonth() === agora.getMonth()
    && antes.getDate() === agora.getDate();
}

async function organizeWithProvider(playlist) {
  const creds = playlistCreds(playlist.sourceUrl);
  if (!creds) return { data: organizeCategories(playlist, null), apiCategories: null };
  try {
    const apiCategories = await providerCategories(creds);
    return { data: organizeCategories(playlist, apiCategories), apiCategories };
  } catch (err) {
    console.warn('[categorias] API do provedor indisponivel:', describeError(err));
    return { data: organizeCategories(playlist, null), apiCategories: null };
  }
}

async function loadPlaylist(rawUrl, refresh = false) {
  const target = normalizeTarget(rawUrl);
  if (!target) throw new Error('URL da playlist invalida (use http/https).');
  const key = target.toString();

  // Sem cache de playlist (a pedido): toda carga baixa e indexa de novo.
  // So o download em andamento e' compartilhado, para nao abrir duas conexoes
  // iguais quando o usuario clica duas vezes seguidas.

  // Um download em andamento ja serve tanto para a carga inicial quanto
  // para "Recarregar": baixar de novo o que esta vindo gastaria 76 MB a toa
  // (e o provedor pode recusar a conexao). Quem pediu refresh recebe o
  // download que ja era o mais fresco possivel.
  const pending = pendingPlaylist.get(key);
  if (pending) return pending;

  const controller = new AbortController();
  downloadsAtivos.set(key, controller);

  const promise = (async () => {
    const state = { state: 'downloading', bytes: 0, total: 0, message: 'Baixando playlist...' };
    touchLoading(key, state);
    const started = Date.now();

    // --- cache do dia ---------------------------------------------------
    // Se esta playlist ja' foi buscada hoje, nao baixa os 90 MB de novo: le o
    // que ficou gravado e reindexa. `refresh=1` (o botao "Recarregar" e a
    // primeira entrada do dia) ignora o cache e busca do provedor.
    if (!refresh) {
      const salvo = await readPlaylistCache(key).catch(() => null);
      if (salvo && guardadoHoje(salvo.meta && salvo.meta.savedAt)) {
        try {
          state.state = 'parsing';
          state.message = 'Restaurando a playlist de hoje...';
          const parsed = await parseM3U(salvo.m3u, key, (lines, channels) => {
            state.message = `Indexando canais... (${channels.toLocaleString('pt-BR')})`;
          });
          // As categorias oficiais do provedor foram gravadas junto: sem elas a
          // lista de categorias voltaria a ser a dos grupos da M3U.
          if (controller.signal.aborted) {
            const err = new Error('Download cancelado.');
            err.name = 'AbortError';
            throw err;
          }
          const data = organizeCategories(parsed, salvo.meta.categories || null);
          data.adult = analyzeAdultContent(data);
          currentPlaylist = data;
          rememberUrl(key).catch(() => { /* lista de URLs e' um extra */ });
          touchLoading(key, {
            state: 'ready',
            bytes: salvo.meta.bytes || data.bytes,
            total: salvo.meta.bytes || data.bytes,
            message: 'Pronto.',
          });
          return {
            data,
            stats: {
              total: data.total,
              bytes: data.bytes,
              fetchMs: 0,
              parseMs: Date.now() - started,
              organizeMs: 0,
              cached: true,
            },
          };
        } catch (err) {
          // Cancelado: nao vale a pena cair para o download de rede.
          if (controller.signal.aborted) throw err;
          // Cache corrompido/ilegivel: segue para o download normal.
          console.warn('[playlist] cache do dia nao pode ser restaurado:', describeError(err));
        }
      }
    }

    try {
      const text = await fetchTextWithRetry(target, state, 3, problemaDaPlaylist, controller.signal);
      if (controller.signal.aborted) {
        const err = new Error('Download cancelado.');
        err.name = 'AbortError';
        throw err;
      }
      state.state = 'parsing';
      state.message = `Indexando ${(text.length / 1024 / 1024).toFixed(1)} MB...`;
      const parseStarted = Date.now();
      const parsed = await parseM3U(text, key, (lines, channels) => {
        state.message = `Indexando canais... (${channels.toLocaleString('pt-BR')})`;
      });
      const parseMs = Date.now() - parseStarted;
      // Organiza as categorias pela API do provedor (Xtream): e' ela que
      // separa as categorias de canais, filmes e series. Sem credenciais
      // ou com o provedor fora do ar, a playlist segue valendo com os
      // grupos dela.
      state.message = 'Organizando categorias do provedor...';
      const organizeStarted = Date.now();
      const { data, apiCategories } = await organizeWithProvider(parsed);
      const organizeMs = Date.now() - organizeStarted;
      if (controller.signal.aborted) {
        const err = new Error('Download cancelado.');
        err.name = 'AbortError';
        throw err;
      }
      // Marca o conteudo adulto (categorias e titulos) uma unica vez, quando a
      // playlist e' indexada: o filtro do navegador e' so' uma consulta por
      // pedido, sem varrer a playlist toda vez.
      data.adult = analyzeAdultContent(data);
      const stats = {
        total: data.total,
        bytes: data.bytes,
        fetchMs: Date.now() - started,
        parseMs,
        organizeMs,
        cached: false,
      };
      // Guarda em disco o que acabou de baixar: e' o que poupa o download de 90 MB
      // nas proximas entradas do app HOJE. Falha ao gravar nao impede o uso —
      // so' faz a proxima entrada baixar de novo.
      savePlaylistCache(key, {
        m3u: text,
        categories: apiCategories || null,
        stats,
      }).catch((err) => {
        console.warn('[playlist] nao foi possivel gravar o cache do dia:', describeError(err));
      });
      // A playlist tambem fica em memoria para as consultas seguintes.
      currentPlaylist = data;
      // A URL fica na lista de "ja usadas" (so o endereco, nunca a M3U).
      rememberUrl(key).catch(() => { /* lista de URLs e' um extra: nao e' critico */ });
      touchLoading(key, { state: 'ready', bytes: data.bytes, total: data.bytes, message: 'Pronto.' });
      return { data, stats };
    } catch (err) {
      // Cancelado (cache limpo / troca de playlist): apaga o registro em vez
      // de marcar erro — o usuario pediu o cancelamento.
      if (controller.signal.aborted || isAbortError(err)) {
        loadingState.delete(key);
        throw err;
      }
      const message = describeError(err);
      // Sem cache: se o provedor falhar, a falha e' reportada. Nao existe
      // indice antigo para servir no lugar do conteudo novo.
      touchLoading(key, { state: 'error', bytes: 0, total: 0, message, error: message });
      throw err;
    }
  })();

  pendingPlaylist.set(key, promise);
  try {
    return await promise;
  } finally {
    if (pendingPlaylist.get(key) === promise) pendingPlaylist.delete(key);
    if (downloadsAtivos.get(key) === controller) downloadsAtivos.delete(key);
  }
}

function playlistSummary(data, stats, unlocked = false) {
  // O detector roda sempre: as categorias adultas aparecem marcadas como
  // bloqueadas (locked) e so abrem com o PIN do controle dos pais.
  const adult = data.adult || analyzeAdultContent(data);
  return {
    ok: true,
    total: data.total,
    liveCount: data.liveIndex.length,
    // Quantas series existem de verdade (um cartao por show, nao por
    // episodio): a aba "Series" lista estas, nao os 282 mil episodios.
    seriesTotal: data.seriesAll.length,
    typeCounts: {
      live: data.typeCounts.live,
      movie: data.typeCounts.movie,
      series: data.typeCounts.series,
    },
    // Categorias organizadas pela API do provedor (Xtream), uma lista por
    // tipo de conteudo: e' o que a navegacao usa para filtrar.
    categories: {
      live: (data.categories.live || []).map((cat) => publicCategory(cat, adult)),
      movie: (data.categories.movie || []).map((cat) => publicCategory(cat, adult)),
      series: (data.categories.series || []).map((cat) => publicCategory(cat, adult)),
    },
    // Controle dos pais: as categorias adultas ficam trancadas ate o usuario
    // digitar o PIN (ver /api/parental).
    parental: {
      required: true,
      unlocked: Boolean(unlocked),
      padrao: parentalPin === '0000',
    },
    // De onde veio cada lista: 'xtream' (API do provedor), 'playlist'
    // (grupos da M3U) ou 'mixed' (os dois).
    categoriesSource: data.categoriesSource || { live: 'playlist', movie: 'playlist', series: 'playlist' },
    groups: data.groups.map((group) => {
      const cartasSerie = (data.seriesByGroup.get(group.key) || []).length;
      return {
        key: group.key,
        label: group.label,
        count: group.count,
        live: group.live,
        primary: group.primary,
        // Grupo adulto: fica visivel, mas trancado (PIN).
        locked: adult.adultGroups.has(group.key),
        types: {
          live: group.types.live,
          movie: group.types.movie,
          // Series: um cartao por show (o provedor entrega o mesmo cartaz de
          // varias series e a playlist lista cada episodio em separado).
          series: cartasSerie,
        },
      };
    }),
    bytes: data.bytes,
    fetchMs: stats.fetchMs,
    parseMs: stats.parseMs,
    organizeMs: stats.organizeMs || 0,
    cached: stats.cached,
    // O indice veio do cache porque o provedor estava indisponivel: ele
    // funciona, mas pode estar desatualizado.
    stale: Boolean(stats.stale),
  };
}

/**
 * Categoria como o browser recebe: chave, rotulo e contagem real.
 *
 * `locked` marca as categorias adultas: elas aparecem na navegacao, mas so
 * abrem com o PIN do controle dos pais.
 */
function publicCategory(category, adult = null) {
  return {
    key: category.key,
    id: category.id,
    label: category.label,
    count: category.count,
    depth: category.depth || 0,
    source: category.source,
    locked: Boolean(adult && adult.adultCategoryKeys.has(category.key)),
  };
}

function publicChannel(channel) {
  // O rotulo da categoria oficial (organizada pela API do provedor) e' mais
  // preciso que o grupo da playlist; sem API, cai no grupo.
  const labels = currentPlaylist && currentPlaylist.categoryLabels
    ? currentPlaylist.categoryLabels[channel.type]
    : null;
  // O item adulto e' marcado para a interface poder esconde-lo: o controle
  // dos pais tranca a categoria, mas a tela inicial nunca mostra conteudo
  // adulto (nem quando o PIN ja' foi informado).
  const adulto = Boolean(currentPlaylist && currentPlaylist.adult
    && currentPlaylist.adult.adultIds.has(channel.id));
  return {
    id: channel.id,
    name: channel.name,
    group: channel.group,
    groupLabel: channel.groupLabel,
    categoryLabel: (labels && labels.get(channel.group)) || channel.groupLabel,
    logo: channel.logo,
    tvgId: channel.tvgId,
    url: channel.url,
    kind: channel.kind,
    type: channel.type,
    // So' o item adulto leva a marca (o resto nao pesa no payload).
    ...(adulto ? { adult: true } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* EPG                                                                 */
/* ------------------------------------------------------------------ */

async function loadEpg(rawUrl, refresh = false) {
  const target = normalizeTarget(rawUrl);
  if (!target) throw new Error('URL do EPG invalida (use http/https).');
  const key = target.toString();

  // Cache do dia (ver loadPlaylist): o XMLTV so' e' buscado na primeira entrada do dia.

  const pending = pendingEpg.get(key);
  if (pending) return pending;

  const controller = new AbortController();
  downloadsAtivos.set(`epg:${key}`, controller);

  const promise = (async () => {
    const state = { state: 'downloading', bytes: 0, total: 0, message: 'Baixando EPG...' };
    touchLoading(`epg:${key}`, state);
    const started = Date.now();

    // --- cache do dia ---------------------------------------------------
    // Se o XMLTV deste EPG ja' foi buscado hoje, nao baixa os 7 MB de novo:
    // le o que ficou gravado e reindexa. `refresh=1` (a primeira entrada do
    // dia e o botao "Recarregar") ignora o cache e busca do provedor.
    if (!refresh) {
      const salvo = await readEpgCache(key).catch(() => null);
      if (salvo && guardadoHoje(salvo.meta && salvo.meta.savedAt)) {
        try {
          state.state = 'parsing';
          state.message = 'Restaurando a programacao de hoje...';
          const data = await parseEpg(salvo.xml);
          if (controller.signal.aborted) {
            const err = new Error('Download cancelado.');
            err.name = 'AbortError';
            throw err;
          }
          const stats = {
            channels: data.channelCount,
            programmes: data.programmeCount,
            bytes: data.bytes,
            ms: Date.now() - started,
            cached: true,
          };
          currentEpg = data;
          currentEpgUrl = key;
          touchLoading(`epg:${key}`, { state: 'ready', bytes: data.bytes, total: data.bytes, message: 'Pronto.' });
          return { data, stats };
        } catch (err) {
          if (controller.signal.aborted) throw err;
          console.warn('[epg] cache do dia nao pode ser restaurado:', describeError(err));
        }
      }
    }

    try {
      const text = await fetchTextWithRetry(target, state, 3, problemaDoEpg, controller.signal);
      if (controller.signal.aborted) {
        const err = new Error('Download cancelado.');
        err.name = 'AbortError';
        throw err;
      }
      state.state = 'parsing';
      state.message = 'Indexando programação...';
      const data = await parseEpg(text);
      const stats = {
        channels: data.channelCount,
        programmes: data.programmeCount,
        bytes: data.bytes,
        ms: Date.now() - started,
        cached: false,
      };
      if (controller.signal.aborted) {
        const err = new Error('Download cancelado.');
        err.name = 'AbortError';
        throw err;
      }
      // Grava o XMLTV de hoje: nas proximas entradas o EPG volta sem baixar.
      saveEpgCache(key, text).catch((err) => {
        console.warn('[epg] nao foi possivel gravar o cache do dia:', describeError(err));
      });
      currentEpg = data;
      currentEpgUrl = key;
      touchLoading(`epg:${key}`, { state: 'ready', bytes: data.bytes, total: data.bytes, message: 'Pronto.' });
      return { data, stats };
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        loadingState.delete(`epg:${key}`);
        throw err;
      }
      const message = describeError(err);
      // Sem cache: provedor fora do ar significa EPG indisponivel.
      touchLoading(`epg:${key}`, { state: 'error', bytes: 0, total: 0, message, error: message });
      throw err;
    }
  })();

  pendingEpg.set(key, promise);
  try {
    return await promise;
  } finally {
    if (pendingEpg.get(key) === promise) pendingEpg.delete(key);
    if (downloadsAtivos.get(`epg:${key}`) === controller) downloadsAtivos.delete(`epg:${key}`);
  }
}

/* ------------------------------------------------------------------ */
/* handlers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Mensagem legivel para erros de rede.
 * O Node agrupa falhas de conexao (IPv4/IPv6) em `AggregateError`, que vem
 * sem `.message` — sem isso o usuario veria apenas "HTTP 502".
 */
function describeError(err) {
  if (!err) return 'Erro desconhecido.';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length) {
    const partes = err.errors
      .map((item) => (item && (item.code || item.message)) || 'falha')
      .filter(Boolean);
    if (partes.length) return `Falha de rede: ${partes.join(' / ')}`;
  }
  if (err.code) return `Falha de rede: ${err.code}`;
  return 'Falha de rede ao contatar o provedor.';
}

/**
 * O tipo real de um stream (MPEG-TS, HLS ou arquivo).
 *
 * A URL do canal nem sempre tem extensao: o provedor entrega MPEG-TS em
 * `/usuario/senha/id`, e so' o primeiro byte diz o que e'. Sem essa
 * informacao, o player tenta HLS, nao acha manifesto e fica parado.
 *
 * @param {string} contentType Content-Type da resposta
 * @param {string} url URL final (depois dos redirects)
 * @returns {'mpegts'|'hls'|'direct'|'unknown'}
 */
function kindDoStream(contentType, url) {
  const tipo = String(contentType || '').toLowerCase();
  if (/mpegurl/.test(tipo)) return 'hls';
  if (/mp2t|mpeg-?ts/.test(tipo)) return 'mpegts';
  const caminho = String(url || '').split('#')[0].split('?')[0].toLowerCase();
  if (caminho.endsWith('.m3u8') || caminho.endsWith('.m3u')) return 'hls';
  if (caminho.endsWith('.ts')) return 'mpegts';
  if (/^(video|audio)\//.test(tipo)) return 'direct';
  return 'unknown';
}

/**
 * Sonda um stream e devolve o tipo do fonte.
 *
 * Abre a conexao, olha o Content-Type e fecha na hora: o player usa isso
 * para escolher o motor certo (mpegts.js, hls.js ou o <video> puro).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URLSearchParams} query
 */
async function handleProbeApi(req, res, query) {
  const raw = query.get('url');
  const target = normalizeTarget(raw);
  if (!target) return sendJson(res, 400, { ok: false, error: 'Informe ?url=<stream>.' });
  try {
    const { req: upReq, res: upRes, url: finalUrl } = await fetchUpstream(target, {}, 'GET', 20_000);
    const contentType = upRes.headers['content-type'] || '';
    // O stream ao vivo nao acaba: fecha a conexao assim que o cabecalho
    // chega (o player abre a sua propria conexao para tocar).
    upRes.destroy();
    upReq.destroy();
    return sendJson(res, 200, {
      ok: true,
      contentType,
      kind: kindDoStream(contentType, finalUrl),
    });
  } catch (err) {
    return sendJson(res, 502, { ok: false, error: describeError(err) });
  }
}

async function handlePlaylistApi(req, res, query) {
  const url = query.get('url');
  if (!url) return sendJson(res, 400, { ok: false, error: 'Informe ?url=<playlist>.' });
  try {
    const { data, stats } = await loadPlaylist(url, query.get('refresh') === '1');
    currentPlaylist = data;
    return sendJson(res, 200, playlistSummary(data, stats, pinDoRequest(req)));
  } catch (err) {
    return sendJson(res, 502, { ok: false, error: describeError(err) });
  }
}

/** Cartao de serie (deduplicado): nome do show, sem o sufixo do episodio. */
function seriesCard(channel) {
  const item = publicChannel(channel);
  item.name = seriesBaseName(channel.name) || channel.name;
  return item;
}

function handleChannelsApi(req, res, query) {
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const group = query.get('group') || '__all__';
  const search = (query.get('q') || '').trim();
  const kindParam = query.get('type') || '';
  // Filtro de conteudo: 'live' (canais), 'movie' (filmes), 'series' (cartoes).
  const kind = CONTENT_TYPES.includes(kindParam) ? kindParam : null;
  // O PIN do controle dos pais: sem ele, as categorias adultas ficam
  // trancadas (403) e os itens adultos nao aparecem nas listagens.
  const unlocked = pinDoRequest(req);
  const adult = currentPlaylist.adult || analyzeAdultContent(currentPlaylist);
  const categoriaAdulta = adult.adultCategoryKeys.has(group) || adult.adultGroups.has(group);
  if (categoriaAdulta && !unlocked) {
    // Sem o PIN do controle dos pais, a categoria adulta fica trancada.
    return sendJson(res, 403, {
      ok: false,
      error: 'PIN necessario para acessar esta categoria.',
      requiresPin: true,
    });
  }
  // Itens adultos ficam de fora enquanto o PIN nao foi informado.
  const skipAdultos = !unlocked ? adult.adultIndexes : null;

  // Categorias ocultas nas Configuracoes (e as trancadas pelo PIN) tambem
  // nao aparecem na busca. O cliente manda as CHAVES das categorias; o
  // indice do catalogo transforma cada chave nos indices dos itens dela,
  // que entram no mesmo `skip` usado para paginar - assim o `total` e a
  // paginacao continuam corretos (filtrar depois da pagina deixaria buracos).
  const excluidos = new Set();
  for (const chave of String(query.get('exclude') || '').split(',')) {
    const categoria = chave.trim();
    if (!categoria) continue;
    for (const indice of currentPlaylist.categoryIndex?.get(categoria) || []) {
      excluidos.add(indice);
    }
  }
  const skip = excluidos.size
    ? new Set([...(skipAdultos || []), ...excluidos])
    : skipAdultos;
  // Sem esta protecao, "?offset=abc" virava NaN e o slice devolvia uma lista
  // vazia (o usuario via "nenhum canal encontrado" sem motivo).
  const offset = toInt(query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = toInt(query.get('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);

  // Busca direta por id (usado para restaurar o ultimo canal assistido).
  const id = query.get('id');
  if (id) {
    const found = currentPlaylist.byId.get(id);
    // adultIds e' o conjunto por id (O(1)): procurar o indice no array de
    // 300 mil canais seria O(n) a cada pedido.
    const bloqueado = found && skip && adult.adultIds.has(found.id);
    return sendJson(res, 200, {
      ok: true,
      total: found && !bloqueado ? 1 : 0,
      offset: 0,
      limit: 1,
      items: found && !bloqueado ? [publicChannel(found)] : [],
    });
  }

  if (kind === 'series') {
    // Aba "Series": um cartao por show (o primeiro episodio visto e a porta
    // de entrada; as demais temporadas/episodios ficam na pagina de detalhes,
    // e as capas corretas chegam via /api/vod/covers porque o tvg-logo da
    // playlist repete cartazes errados entre series diferentes).
    const seriesPool = (group && group !== '__all__')
      ? (currentPlaylist.seriesByCategory?.get(group)
        || currentPlaylist.seriesByGroup.get(group)
        || [])
      : currentPlaylist.seriesAll;
    let total;
    let raw;
    if (search) {
      const page = seriesSearchPage(currentPlaylist, seriesPool, search, offset, limit, skip);
      total = page.total;
      raw = page.items;
    } else {
      // Series do mais recente para o mais antigo (o fim da playlist e' o
      // que entrou por ultimo).
      const page = slicePool(currentPlaylist.channels, seriesPool, skip, offset, limit, true);
      total = page.total;
      raw = page.items;
    }
    return sendJson(res, 200, {
      ok: true,
      total,
      offset,
      limit,
      items: raw.map(seriesCard),
    });
  }

  // O pool sao *indices*, nao canais: paginar a aba "Filmes" (32 mil itens)
  // nao materializa centenas de milhares de objetos por pedido.
  const pool = indexPool(currentPlaylist, group, kind);
  let total;
  let items;

  if (search) {
    const page = searchPage(currentPlaylist, pool, search, offset, limit, skip);
    total = page.total;
    items = page.items;
  } else {
    // O catalogo de filmes lista do mais recente para o mais antigo (o fim
    // da playlist e' o que entrou por ultimo); canais ao vivo mantem a
    // ordem do provedor.
    const page = slicePool(currentPlaylist.channels, pool, skip, offset, limit, kind === 'movie');
    total = page.total;
    items = page.items;
  }

  return sendJson(res, 200, {
    ok: true,
    total,
    offset,
    limit,
    items: items.map(publicChannel),
  });
}

async function handleChannelsByIdsApi(req, res, { historyOnly = false } = {}) {
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let ids = [];
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    ids = Array.isArray(parsed.ids) ? parsed.ids.slice(0, 5000) : [];
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Corpo JSON invalido.' });
  }
  // O indice guarda id -> canal: antes este handler reconstruia um Map com
  // 316 mil entradas a cada chamada (o filtro de favoritos dispara uma por
  // pagina rolada).
  //
  // Os dois filtros sao diferentes:
  // - "Favoritos" e' uma lista de catalogo: depois do PIN, o conteudo adulto
  //   pode aparecer normalmente;
  // - "ids" alimenta os HISTORICOS: conteudo adulto nunca sai dali, mesmo
  //   com o PIN informado. O navegador pode usar `excludedAdultIds` para
  //   apagar da lista local uma entrada adulto que ja tenha sido gravada.
  const unlocked = pinDoRequest(req);
  const adult = currentPlaylist.adult || analyzeAdultContent(currentPlaylist);
  const excluirAdultos = historyOnly || !unlocked;
  const excludedAdultIds = excluirAdultos
    ? ids.filter((id) => {
      const channel = currentPlaylist.byId.get(id);
      return channel && adult.adultIds.has(channel.id);
    })
    : [];
  const items = ids
    .map((id) => currentPlaylist.byId.get(id))
    .filter(Boolean)
    .filter((channel) => !excluirAdultos || !adult.adultIds.has(channel.id))
    .map(publicChannel);
  return sendJson(res, 200, {
    ok: true,
    total: items.length,
    items,
    excludedAdultIds,
  });
}

/* ------------------------------------------------------------------ */
/* detalhes de VOD (filmes e series)                                    */
/* ------------------------------------------------------------------ */

/** Le um item do cache; vencido pelo TTL, descarta e devolve null. */
function vodCacheGet(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > VOD_TTL) {
    cache.delete(key);
    return null;
  }
  return hit.data;
}

/**
 * Repete uma operacao que falhou (o provedor recusa conexoes em rajada).
 * @param {Function} fn operacao assincrona
 * @param {number} tentativas numero de tentativas
 */
async function comTentativa(fn, tentativas = 2) {
  let ultimoErro = null;
  for (let i = 0; i < tentativas; i += 1) {
    try {
      return await fn();
    } catch (err) {
      ultimoErro = err;
      // Falha definitiva (senha errada, HTTP 404) nao melhora repetindo:
      // so gasta tempo. Espera curta antes de repetir (o provedor costuma
      // liberar em meio segundo).
      if (i === tentativas - 1 || !isTransientError(err)) break;
      // Espera crescente: o provedor demora mais que meio segundo para
      // liberar as conexoes quando esta recusando rajada.
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** i));
    }
  }
  throw ultimoErro;
}

/**
 * Portao de acesso a player_api.php do provedor.
 *
 * O provedor aceita poucas conexoes simultaneas: a resolucao de capas de uma
 * categoria inteira (625 filmes, lotes de 200 ids, 4 consultas em paralelo
 * por lote) abre uma rajada de pedidos, e qualquer consulta que entre no meio
 * — a pagina de detalhes de um filme, por exemplo — e recusada (ECONNRESET ou
 * timeout). O portao serializa o acesso ao provedor, entao o detalhe espera a
 * sua vez na fila em vez de ser derrubado.
 */
const PROVIDER_MAX_ATIVAS = 3;
let providerAtivas = 0;
const providerEspera = [];

function comPortaoProvider(fn) {
  return new Promise((resolve, reject) => {
    const entrar = () => {
      providerAtivas += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          providerAtivas -= 1;
          const proximo = providerEspera.shift();
          if (proximo) proximo();
        });
    };
    if (providerAtivas < PROVIDER_MAX_ATIVAS) entrar();
    else providerEspera.push(entrar);
  });
}

/**
 * Executa tarefas em paralelo, com limite de concorrencia.
 *
 * O provedor aceita poucas conexoes simultaneas: quinze `get_series` ao mesmo
 * tempo fazem ele recusar parte das consultas (e a leva de capas fica pela
 * metade). Com o limite, todas as categorias saem resolvidas.
 */
async function emLote(tarefas, limite = 4) {
  const fila = [...tarefas];
  const workers = [];
  for (let i = 0; i < Math.min(limite, fila.length); i += 1) {
    workers.push((async () => {
      while (fila.length) {
        const tarefa = fila.shift();
        await tarefa();
      }
    })());
  }
  await Promise.all(workers);
}

/** Grava no cache e descarta os mais antigos quando passa do limite. */
function vodCachePut(cache, key, value, max) {
  cache.set(key, { data: value, at: Date.now() });
  while (cache.size > max) cache.delete(cache.keys().next().value);
}

/**
 * Consulta a player_api.php do provedor (metadados de filme/serie).
 *
 * Usa o cliente nativo de lib/upstream.js, nao o `fetch` global: o undici
 * do Node 24 estoura um AssertionError quando o corpo e' cancelado no meio
 * do stream (um timeout de 20 s no meio da leitura e' exatamente isso), e o
 * `res.json()` deixaria a promessa pendurada para sempre.
 */
async function playerApi(creds, action, extra = '') {
  const url = `${creds.base}player_api.php?username=${encodeURIComponent(creds.user)}`
    + `&password=${encodeURIComponent(creds.pass)}&action=${action}${extra}`;
  // Passa pelo portao: a leva de capas nao pode derrubar o detalhe pedido.
  return comPortaoProvider(() => fetchJson(url, {}, 20_000));
}

/** Credenciais do provedor: do proprio stream ou, de fallback, da playlist. */
function providerFor(channel) {
  return streamCreds(channel.url)
    || (currentPlaylist ? playlistCreds(currentPlaylist.sourceUrl) : null);
}

/** Id numerico no fim da URL de stream (402620.mp4 -> 402620). */
function vodIdFromUrl(url) {
  const file = String(url || '').split('?')[0].split('/').pop() || '';
  const id = file.replace(/\..{1,5}$/, '');
  return /^\d+$/.test(id) ? id : '';
}

/** Duas clicadas rapidas no mesmo detalhe: uma consulta so. */
function withPendingVod(key, run) {
  const inFlight = pendingVod.get(key);
  if (inFlight) return inFlight;
  const promise = Promise.resolve().then(run).finally(() => pendingVod.delete(key));
  pendingVod.set(key, promise);
  return promise;
}

/**
 * Lista de categorias de series (`get_series_categories`).
 *
 * A resposta vem normalizada (id/nome/pai) e em cache: e' a mesma lista
 * usada para organizar as categorias da aba "Series".
 */
async function seriesCategories(creds) {
  const key = `${creds.base}|${creds.user}:cats:series`;
  const cached = vodCacheGet(vodListCache, key);
  if (cached) return cached;
  const raw = await playerApi(creds, 'get_series_categories');
  const data = normalizeCategoryList(raw);
  vodCachePut(vodListCache, key, data, VOD_LIST_MAX);
  return data;
}

/** Lista de series de uma categoria (`get_series`), pega por categoria. */
async function seriesOfCategory(creds, categoryId) {
  const key = `${creds.base}|${creds.user}|cat:${categoryId}`;
  const cached = vodCacheGet(vodListCache, key);
  if (cached) return cached;
  const raw = await playerApi(creds, 'get_series', `&category_id=${encodeURIComponent(categoryId)}`);
  const data = Array.isArray(raw) ? raw : (raw && raw.series) || [];
  vodCachePut(vodListCache, key, data, VOD_LIST_MAX);
  return data;
}

/**
 * Detalhes completos de um filme ou de um episodio de serie.
 *
 * Filme: get_vod_info resolve sozinho. Episodio: a API nao liga episodio ->
 * serie, entao descobrimos a serie pelo nome (mesma categoria da m3u + nome
 * igual sem o sufixo SxxEyy) e tras get_series_info, que traz as temporadas.
 */
async function buildVodDetail(channel) {
  const creds = providerFor(channel);
  if (!creds) throw new Error('Nao foi possivel deduzir as credenciais de acesso do provedor.');

  if (/\/movies?\//i.test(String(channel.url))) {
    const vodId = vodIdFromUrl(channel.url);
    if (!vodId) throw new Error('Nao foi possivel reconhecer o id deste filme na URL.');
    return withPendingVod(`movie:${vodId}`, async () => {
      const cached = vodCacheGet(vodInfoCache, `movie:${vodId}`);
      if (cached) return cached;
      // O provedor as vezes responde vazio/HTML em vez de JSON; a resposta
      // agora e' marcada como transiente e repetida.
      //
      // Eram 5 tentativas (espera de 0,5+1+2+4 = 7,5 s antes de desistir), e
      // isso fazia mal em vez de bem: quando o provedor esta LIMITANDO por
      // conexoes, insistir so abre mais conexoes e afunda o limite - o usuario
      // esperava 8 s por um detalhe que no fim daria erro. Com o portao de
      // concorrencia (comPortaoProvider) a leva de capas nao disputa mais as
      // conexoes, que era a causa que justificava tanto retry. Tres tentativas
      // cobrem o soluço passageiro (1,5 s no total) e falham rapido.
      const raw = await comTentativa(() => playerApi(creds, 'get_vod_info', `&vod_id=${vodId}`), 3);
      const detail = normalizeMovie(channel, raw.info || {}, raw.movie_data || {});
      vodCachePut(vodInfoCache, `movie:${vodId}`, detail, VOD_INFO_MAX);
      return detail;
    });
  }

  const epId = vodIdFromUrl(channel.url);
  if (!epId) throw new Error('Nao foi possivel reconhecer o id deste episodio na URL.');
  return withPendingVod(`serie:ep:${epId}`, async () => {
    // Episodio -> series_id vem do cache quando este episodio ja abriu antes;
    // sem ele, resolve pela categoria + nome (e lembra o resultado aqui).
    const epKey = `${creds.base}|${creds.user}:ep:${epId}`;
    let sid = vodCacheGet(vodInfoCache, epKey);
    let entry = null;
    if (sid) {
      const cachedDetail = vodCacheGet(vodInfoCache, `serie:${sid}`);
      if (cachedDetail) return cachedDetail;
    } else {
      const cats = await comTentativa(() => seriesCategories(creds));
      const cat = matchCategory(cats, channel.group, 70);
      if (!cat) throw new Error(`A categoria "${channel.group || '(sem categoria)'}" nao existe na API do provedor.`);
      const list = await comTentativa(() => seriesOfCategory(creds, cat.id));
      entry = matchSeries(channel.name, list);
      if (!entry) throw new Error('Nao foi possivel identificar a serie deste episodio no provedor.');
      sid = String(entry.series_id);
      vodCachePut(vodInfoCache, epKey, sid, VOD_INFO_MAX);
    }
    const detail = await withPendingVod(`serie:${sid}`, async () => {
      const cached = vodCacheGet(vodInfoCache, `serie:${sid}`);
      if (cached) return cached;
      const raw = await comTentativa(() => playerApi(creds, 'get_series_info', `&series_id=${encodeURIComponent(sid)}`));
      const data = normalizeSeries(channel, entry || {}, raw.info || {}, raw.episodes || {}, creds, raw.seasons || []);
      if (!data.temporadas.length) throw new Error('O provedor nao retornou episodios para esta serie.');
      vodCachePut(vodInfoCache, `serie:${sid}`, data, VOD_INFO_MAX);
      return data;
    });
    return detail;
  });
}

async function handleVodInfoApi(req, res, query) {
  const id = (query.get('id') || '').trim();
  if (!id) return sendJson(res, 400, { ok: false, error: 'Informe o id do canal.' });
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const channel = currentPlaylist.byId.get(id);  if (!channel) return sendJson(res, 404, { ok: false, error: 'Canal nao encontrado.' });
  const adult = currentPlaylist.adult || analyzeAdultContent(currentPlaylist);
  if (adult.adultIds.has(channel.id)) {
    // Sem o PIN do controle dos pais, o item adulto nao abre.
    if (!pinDoRequest(req)) {
      return sendJson(res, 403, {
        ok: false,
        error: 'PIN necessario para acessar este conteudo.',
        requiresPin: true,
      });
    }
  }
  try {
    const detail = await buildVodDetail(channel);
    return sendJson(res, 200, { ok: true, detail });
  } catch (err) {
    return sendJson(res, 502, { ok: false, error: describeError(err) });
  }
}

/**
 * Capas de filmes e series em lote — SEMPRE da API do provedor; o `tvg-logo`
 * da playlist so entra se a API nao trouxer uma capa.
 *
 * O tvg-logo da playlist nao e confiavel: o mesmo cartaz se repete em obras
 * diferentes (o provedor copia o poster por bloco), e o catalogo acabava
 * mostrando a capa errada. O poster correto vem do `get_vod_info` (filmes)
 * ou do `get_series` (series, campo `cover`), resolvido por categoria quando
 * possivel para uma consulta atender varios ids.
 *
 * A reserva da playlist nao e' cacheada: quando a API voltar a responder,
 * a capa correta do provedor a substitui.
 *
 * @param {string[]} ids ids dos cartoes
 * @returns {Promise<Record<string, string>>} id -> url da capa
 */
async function resolveSeriesCovers(ids) {
  const covers = {};
  const pendentes = [];
  for (const id of ids) {
    const cached = vodCacheGet(vodInfoCache, `capa:${id}`);
    if (cached) covers[id] = cached;
    else pendentes.push(id);
  }
  if (!pendentes.length) return covers;

  // Usa o logo da playlist somente quando ainda nao existe uma capa melhor.
  // A reserva nao e' cacheada: quando a API voltar a responder, a capa
  // correta do provedor a substitui.
  const usarCapaDaPlaylist = (id) => {
    if (covers[id]) return;
    const channel = currentPlaylist.byId.get(id);
    const fallback = chooseSeriesCover(channel, null).url;
    if (fallback) covers[id] = fallback;
  };

  // Filmes e series resolvem de jeitos diferentes na API.
  const filmes = [];
  const series = [];
  for (const id of pendentes) {
    const channel = currentPlaylist.byId.get(id);
    if (channel && channel.type === 'movie') filmes.push(id);
    else series.push(id);
  }

  // Filmes: o id do filme esta no caminho do stream da M3U (o mesmo id que
  // a pagina de detalhes usa). Uma consulta get_vod_info por filme, em lote
  // limitado para o provedor nao recusar rajadas.
  await emLote(filmes.map((id) => async () => {
    const channel = currentPlaylist.byId.get(id);
    const creds = providerFor(channel);
    const vodId = creds ? vodIdFromUrl(channel.url) : '';
    if (!vodId) {
      usarCapaDaPlaylist(id);
      return;
    }
    try {
      const raw = await comTentativa(() => playerApi(creds, 'get_vod_info', `&vod_id=${vodId}`));
      const info = (raw && raw.info) || {};
      const capa = String(info.movie_image || info.cover_big || info.cover || '').trim();
      if (capa) {
        covers[id] = capa;
        vodCachePut(vodInfoCache, `capa:${id}`, capa, VOD_INFO_MAX);
      } else {
        usarCapaDaPlaylist(id);
      }
    } catch {
      usarCapaDaPlaylist(id);
    }
  }), 4);

  // Series: agrupa por (provedor + categoria) para que um unico get_series
  // atenda varios episodios da mesma categoria.
  const grupos = new Map();
  for (const id of series) {
    const channel = currentPlaylist.byId.get(id);
    if (!channel) continue;
    const creds = providerFor(channel);
    // Sem credenciais nao ha capa da API: a serie fica sem capa em vez de
    // mostrar o tvg-logo da M3U (que repete cartazes entre series).
    if (!creds) continue;
    const chave = `${creds.base}|${creds.user}|${channel.group}`;
    if (!grupos.has(chave)) grupos.set(chave, { creds, canal: channel, ids: [] });
    grupos.get(chave).ids.push(id);
  }

  // As categorias sao resolvidas com limite de concorrencia (o provedor
  // recusa rajadas) e com repeticao em caso de falha.
  await emLote([...grupos.values()].map((grupo) => async () => {
    try {
      const cats = await comTentativa(() => seriesCategories(grupo.creds));
      const cat = matchCategory(cats, grupo.canal.group, 70);
      if (!cat) return; // sem categoria na API, nenhuma serie do grupo tem capa
      const lista = await comTentativa(() => seriesOfCategory(grupo.creds, cat.id));
      for (const id of grupo.ids) {
        const channel = currentPlaylist.byId.get(id);
        const entry = channel ? matchSeries(channel.name, lista) : null;
        const escolha = chooseSeriesCover(channel, entry);
        // So entra a capa que veio da API. Sem correspondencia na API, a
        // serie fica sem capa — nunca com o cartaz generico da M3U.
        if (!escolha.fromProvider || !escolha.url) continue;
        covers[id] = escolha.url;
        vodCachePut(vodInfoCache, `capa:${id}`, escolha.url, VOD_INFO_MAX);
      }
    } catch {
      // Categoria fora do ar: nenhuma serie do grupo recebe capa.
    }
  }), 4);
  return covers;
}

async function handleVodCoversApi(req, res, query) {
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const raw = (query.get('ids') || '').trim();
  const ids = raw ? raw.split(',').map((id) => id.trim()).filter(Boolean).slice(0, 200) : [];
  if (!ids.length) return sendJson(res, 200, { ok: true, covers: {} });
  // Capa de serie adulta so sai com o PIN do controle dos pais.
  const adult = !pinDoRequest(req)
    ? (currentPlaylist.adult || analyzeAdultContent(currentPlaylist))
    : null;
  const pedidos = adult ? ids.filter((id) => !adult.adultIds.has(id)) : ids;
  const covers = await resolveSeriesCovers(pedidos);
  return sendJson(res, 200, { ok: true, covers });
}

/* ------------------------------------------------------------------ */
/* controle dos pais (PIN das categorias adultas)                      */
/* ------------------------------------------------------------------ */

/**
 * Estado do controle dos pais.
 *
 * O PIN em si nunca sai do servidor: o browser so precisa saber se ainda e'
 * o padrao (para a tela de configuracao avisar) e se o acesso esta liberado.
 */
function handleParentalStatusApi(res) {
  return sendJson(res, 200, {
    ok: true,
    required: true,
    padrao: parentalPin === '0000',
  });
}

/**
 * Confere o PIN informado (sem liberar nada: o browser guarda o PIN em
 * memoria e o envia no header das proximas chamadas).
 */
async function handleParentalCheckApi(req, res) {
  if (pinBloqueado()) {
    res.setHeader('Retry-After', '60');
    return sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Tente de novo em 1 minuto.' });
  }
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { ok: false, error: 'Corpo JSON invalido.' });
  if (!pinValido(body.pin)) {
    registrarFalhaPin();
    return sendJson(res, 403, { ok: false, error: 'PIN incorreto.' });
  }
  limparFalhasPin();
  return sendJson(res, 200, { ok: true });
}

/**
 * Troca o PIN do controle dos pais.
 *
 * Exige o PIN atual (ninguem troca a tranca sem saber a chave) e grava o
 * novo no config.json, valendo para todos os navegadores da maquina.
 */
async function handleParentalPinApi(req, res) {
  if (pinBloqueado()) {
    res.setHeader('Retry-After', '60');
    return sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Tente de novo em 1 minuto.' });
  }
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { ok: false, error: 'Corpo JSON invalido.' });
  if (!pinValido(body.atual)) {
    registrarFalhaPin();
    return sendJson(res, 403, { ok: false, error: 'PIN atual incorreto.' });
  }
  const novo = String(body.novo || '').trim();
  if (!/^\d{4}$/.test(novo)) {
    return sendJson(res, 400, { ok: false, error: 'O novo PIN deve ter 4 digitos.' });
  }
  parentalPin = novo;
  limparFalhasPin();
  try {
    saveLocalConfig({ parentalPin: novo });
  } catch (err) {
    parentalPin = String(body.atual).trim();
    return sendJson(res, 500, { ok: false, error: `Nao foi possivel gravar o config.json: ${describeError(err)}` });
  }
  return sendJson(res, 200, { ok: true, padrao: novo === '0000' });
}

/** Teto de corpo JSON: o maior payload legitimo sao algumas centenas de ids. */
const MAX_JSON_BODY = 64 * 1024;

/** Le o corpo JSON de um POST (devolve null quando o corpo e' invalido). */
async function readJsonBody(req) {
  // Content-Length declarado alem do teto: nem chega a ler.
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_JSON_BODY) return null;
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_JSON_BODY) {
        req.destroy();
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* dados da conta (validade da playlist)                                */
/* ------------------------------------------------------------------ */

/**
 * Dados da conta no provedor: validade da assinatura, estado e conexoes.
 *
 * O Xtream responde `user_info` com `exp_date` (timestamp Unix) — a data em
 * que a playlist expira. Alguns provedores devolvem `exp_date` nulo/zero
 * (assinatura sem vencimento ou data escondida): nesse caso a playlist nao
 * tem expiracao a mostrar.
 *
 * @param {string} source URL da playlist (tem as credenciais)
 * @returns {Promise<object>}
 */
async function providerAccount(source) {
  const creds = playlistCreds(source);
  if (!creds) return { ok: false, error: 'A URL da playlist nao tem credenciais do provedor.' };
  const key = `${creds.base}|${creds.user}`;
  const cached = vodCacheGet(accountCache, key);
  if (cached) return cached;
  try {
    const raw = await comTentativa(() => playerApi(creds, 'user_info'));
    const info = (raw && raw.user_info) || {};
    const exp = Number(info.exp_date);
    const hasExp = Number.isFinite(exp) && exp > 0;
    const data = {
      ok: true,
      status: String(info.status || ''),
      trial: Number(info.is_trial) === 1,
      activeConnections: Number(info.active_cons) || 0,
      maxConnections: Number(info.max_connections) || 0,
      createdAt: Number(info.created_at) || null,
      // ISO 8601 para o browser formatar no fuso local.
      expiresAt: hasExp ? new Date(exp * 1000).toISOString() : null,
    };
    vodCachePut(accountCache, key, data, ACCOUNT_MAX);
    return data;
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

async function handleAccountApi(res, query) {
  // A URL vem do navegador (a playlist que o usuario escolheu); sem ela,
  // usa a playlist que o servidor tem carregada.
  const source = (query.get('url') || '').trim()
    || (currentPlaylist && currentPlaylist.sourceUrl);
  if (!source) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const data = await providerAccount(source);
  return sendJson(res, data.ok ? 200 : 502, data);
}

async function handleEpgApi(res, query) {
  const url = query.get('url');
  if (!url) return sendJson(res, 400, { ok: false, error: 'Informe ?url=<xmltv>.' });
  try {
    const { data, stats } = await loadEpg(url, query.get('refresh') === '1');
    return sendJson(res, 200, {
      ok: true,
      channels: stats.channels,
      programmes: stats.programmes,
      bytes: stats.bytes,
      ms: stats.ms,
      cached: stats.cached,
    });
  } catch (err) {
    return sendJson(res, 502, { ok: false, error: describeError(err) });
  }
}

/**
 * Apaga o cache de uma playlist que o usuario excluiu.
 *
 * O navegador manda a URL da playlist e, quando conhecida, a do EPG. O
 * servidor esquece o indice e a programacao em memoria e apaga os arquivos
 * do disco. So mexe no que pertence aquela URL: as outras playlists (e seus
 * EPGs) continuam em cache.
 */
async function handleClearCacheApi(req, res) {
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { ok: false, error: 'Corpo JSON invalido.' });
  const target = normalizeTarget(body.url);
  if (!target) return sendJson(res, 400, { ok: false, error: 'Informe a URL da playlist.' });
  const key = target.toString();
  const epgTarget = normalizeTarget(body.epgUrl);
  const epgKey = epgTarget ? epgTarget.toString() : '';

  // Cancela um download em andamento desta playlist (e do EPG, se houver):
  // sem isto, o arquivo em cache voltava a ser gravado no mesmo segundo
  // seguinte ao "limpar cache".
  cancelarDownload(key);
  if (epgKey) cancelarDownload(`epg:${epgKey}`);

  // Memoria: o indice da playlist, o progresso e a programacao.
  loadingState.delete(key);
  pendingPlaylist.delete(key);
  if (currentPlaylist && currentPlaylist.sourceUrl === key) currentPlaylist = null;

  const creds = playlistCreds(key);
  if (creds) {
    const prefixo = `${creds.base}|${creds.user}`;
    for (const cache of [vodListCache, accountCache]) {
      for (const chave of cache.keys()) {
        if (chave === prefixo || chave.startsWith(`${prefixo}:`)) cache.delete(chave);
      }
    }
  }
  // Os detalhes de VOD sao indexados so pelo id do provedor (sem escopo):
  // nao da' para separar por playlist. O cache e' pequeno e efemero, entao
  // ele inteiro cai junto.
  vodInfoCache.clear();
  pendingVod.clear();

  if (epgKey) {
    pendingEpg.delete(epgKey);
    loadingState.delete(`epg:${epgKey}`);
    if (currentEpgUrl === epgKey) {
      currentEpg = null;
      currentEpgUrl = '';
    }
  }

  // Disco.
  await removeCache('playlist', key);
  if (epgKey) await removeCache('epg', epgKey);

  return sendJson(res, 200, { ok: true });
}

function handleEpgChannelApi(res, query) {
  if (!currentEpg) return sendJson(res, 409, { ok: false, error: 'Nenhum EPG carregado ainda.' });
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const id = query.get('id');
  if (!id) return sendJson(res, 400, { ok: false, error: 'Informe ?id=<canal>.' });
  const channel = currentPlaylist.byId.get(id);
  if (!channel) return sendJson(res, 404, { ok: false, error: 'Canal nao encontrado.' });
  const result = programmesFor(currentEpg, channel);
  return sendJson(res, 200, { ok: true, ...result });
}

/** Programa em andamento de cada canal de um grupo (para exibir na lista). */
function handleEpgNowApi(res, query) {
  if (!currentEpg) return sendJson(res, 409, { ok: false, error: 'Nenhum EPG carregado ainda.' });
  if (!currentPlaylist) return sendJson(res, 409, { ok: false, error: 'Nenhuma playlist carregada ainda.' });
  const group = query.get('group') || '__live__';
  const channels = group === '__all__'
    ? currentPlaylist.liveIndex.map((index) => currentPlaylist.channels[index])
    : channelsOfGroup(currentPlaylist, group);

  const now = Date.now();
  const items = [];
  for (const channel of channels) {
    const epgId = epgIdFor(currentEpg, channel);
    if (!epgId) continue;
    const programmes = currentEpg.byId.get(epgId) || [];
    for (const programme of programmes) {
      if (programme.start <= now && (programme.stop === null || programme.stop > now)) {
        items.push({ channelId: channel.id, title: programme.title, start: programme.start, stop: programme.stop });
        break;
      }
    }
  }
  return sendJson(res, 200, { ok: true, total: items.length, items });
}

/* ------------------------------------------------------------------ */
/* EPG de demonstracao (gerado em tempo real)                           */
/* ------------------------------------------------------------------ */

const pad = (n) => String(n).padStart(2, '0');

function xmltvStamp(date) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

function buildDemoEpg() {
  const channels = [
    { id: 'demo.hls', name: 'Canal HLS' },
    { id: 'demo.live', name: 'Canal Ao Vivo' },
    { id: 'demo.movie', name: 'Filme Demonstracao' },
  ];
  const titles = {
    'demo.hls': ['Jornal da Manha', 'Programa da Tarde', 'Faroeste em Cena', 'Show da Noite'],
    'demo.live': ['Esporte Ao Vivo', 'Pre-jogo', 'Bate-papo Esportivo', 'Resumo do Dia'],
    'demo.movie': ['Aventura Total', 'Comedia da Noite', 'Documentario Brasil'],
  };
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="nox-player-demo">'];
  for (const channel of channels) {
    parts.push(`  <channel id="${channel.id}">`);
    parts.push(`    <display-name>${channel.name}</display-name>`);
    parts.push('  </channel>');
  }
  for (const channel of channels) {
    const list = titles[channel.id];
    for (let i = 0; i < list.length; i += 1) {
      const from = new Date(start.getTime() + i * 6 * 60 * 60 * 1000);
      const to = new Date(from.getTime() + 6 * 60 * 60 * 1000);
      parts.push(`  <programme start="${xmltvStamp(from)}" stop="${xmltvStamp(to)}" channel="${channel.id}">`);
      parts.push(`    <title lang="pt-BR">${list[i]}</title>`);
      parts.push(`    <desc lang="pt-BR">${list[i]} - programacao de demonstracao.</desc>`);
      parts.push('  </programme>');
    }
  }
  parts.push('</tv>');
  return parts.join('\n');
}

/* ------------------------------------------------------------------ */
/* playlist de demonstracao (gerada em tempo real)                      */
/* ------------------------------------------------------------------ */

/**
 * M3U de demonstracao, gerado no codigo.
 *
 * Serve para experimentar o player sem ter provedor nenhum (e para os
 * testes): tres canais publicos da internet — dois ao vivo (HLS) e um filme
 * (MP4). Nao ha nada hospedado aqui: sao URLs de terceiros.
 *
 * Os `tvg-id` casam com os canais do `buildDemoEpg()`, entao a grade de
 * programacao aparece junto.
 *
 * @returns {string}
 */
function buildDemoM3U() {
  const linhas = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="demo.hls" tvg-name="Canal HLS" group-title="Demonstracao | HLS",Canal HLS',
    'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    '#EXTINF:-1 tvg-id="demo.live" tvg-name="Canal Ao Vivo" group-title="Demonstracao | Ao Vivo",Canal Ao Vivo',
    'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
    '#EXTINF:-1 tvg-id="demo.movie" tvg-name="Filme Demonstracao" group-title="Demonstracao | VOD",Filme Demonstracao',
    'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4',
    '',
  ];
  return linhas.join('\n');
}

/* ------------------------------------------------------------------ */
/* arquivos estaticos                                                  */
/* ------------------------------------------------------------------ */

/**
 * Entrega um arquivo de `public/`.
 *
 * A URL e' decodificada UMA vez so'. A recursao de diretorio antes passava o
 * caminho ja' decodificado de volta para ca', e ele era decodificado uma
 * segunda vez — o que abria a porta para caminhos inesperados (`%252e` etc.).
 * Agora a decodificacao acontece na entrada e a recursao trabalha com o
 * caminho pronto.
 *
 * @param {string} rel caminho relativo (sem decode) dentro de public/
 */
async function serveStatic(req, res, rel) {
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, `.${rel}`);
  // Trava de escape: nada fora de PUBLIC_DIR.
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return send(res, 403, 'Acesso negado', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  try {
    const stat = await fsp.stat(filePath);
    // Diretorio: cai no index.html dele. A recursao passa o caminho ja'
    // decodificado — nao passa pelo decode de novo.
    if (stat.isDirectory()) return serveStatic(req, res, path.posix.join(rel, 'index.html'));
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    };
    // A pagina inicial recebe o cookie de sessao da API: a partir dai todo
    // fetch/media igual-de-origem leva a credencial automaticamente.
    if (path.basename(filePath) === 'index.html') {
      headers['Set-Cookie'] = `${SESSION_COOKIE}=${API_TOKEN}; Path=/; SameSite=Strict; HttpOnly`;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  } catch {
    send(res, 404, 'Nao encontrado', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
}

/** Ponto de entrada do servico de estaticos: decodifica a URL uma vez. */
function servirEstatico(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, 'URL invalida', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  return serveStatic(req, res, rel);
}

/* ------------------------------------------------------------------ */
/* roteador                                                            */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname, searchParams } = url;

  if (req.method === 'OPTIONS') {
    // Sem CORS: preflight cross-origin nao tem o que fazer aqui.
    res.writeHead(204, { 'Allow': 'GET, POST, HEAD, OPTIONS' });
    return res.end();
  }

  const ehApi = pathname.startsWith('/api/');
  if (ehApi && !rotaApiPermitida(req, res)) return;
  if (ehApi && req.method !== 'GET' && req.method !== 'HEAD') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return sendJson(res, 415, { ok: false, error: 'Use Content-Type: application/json.' });
    }
  }

  try {
    if (pathname === '/api/health') {
      // O cache em disco: e' o que permite ao app funcionar (com o aviso de
      // "provedor indisponivel") quando o servidor reinicia com o provedor
      // fora do ar.
      const disco = await diskCacheStatus();
      return sendJson(res, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        port: PORT,
        playlistLoaded: Boolean(currentPlaylist),
        playlistChannels: currentPlaylist ? currentPlaylist.total : 0,
        playlistTypes: currentPlaylist ? currentPlaylist.typeCounts : null,
        epgLoaded: Boolean(currentEpg),
        // O caminho do cache nao e informado: e detalhe local sem uso pro cliente.
        diskCache: { playlists: disco.playlists, epgs: disco.epgs },
      });
    }

    if (pathname === '/api/status') {
      const urlParam = searchParams.get('url') || '';
      // A chave do estado e a URL *normalizada* (a mesma que o carregamento
      // gravou). Sem normalizar, colar "https://x.com" no campo e pedir
      // "https://x.com/" dava estados diferentes e o polling nunca achava o
      // download em andamento.
      const normalized = normalizeTarget(urlParam);
      const key = normalized ? normalized.toString() : urlParam;
      // A mesma URL pode ter um carregamento de playlist e outro de EPG.
      // `tipo=epg` pede explicitamente o estado do XMLTV, sem misturar com
      // o da playlist (a splash mostrava um e depois o outro, alternando).
      const tipo = searchParams.get('tipo');
      const entry = tipo === 'epg'
        ? (loadingState.get(`epg:${key}`) || { state: 'idle' })
        : (loadingState.get(key) || { state: 'idle' });
      // Nao vaza o timestamp interno de controle para o cliente.
      const { at, ...state } = entry;
      return sendJson(res, 200, state);
    }

    if (pathname === '/api/playlist') return await handlePlaylistApi(req, res, searchParams);
    if (pathname === '/api/probe') return await handleProbeApi(req, res, searchParams);
    if (pathname === '/api/channels') return handleChannelsApi(req, res, searchParams);
    if (pathname === '/api/channels/favorites' && req.method === 'POST') return await handleChannelsByIdsApi(req, res);
    if (pathname === '/api/channels/ids' && req.method === 'POST') return await handleChannelsByIdsApi(req, res, { historyOnly: true });
    if (pathname === '/api/vod/info') return await handleVodInfoApi(req, res, searchParams);
    if (pathname === '/api/vod/covers') return await handleVodCoversApi(req, res, searchParams);
    if (pathname === '/api/parental' && req.method === 'GET') return handleParentalStatusApi(res);
    if (pathname === '/api/parental/check' && req.method === 'POST') return await handleParentalCheckApi(req, res);
    if (pathname === '/api/parental/pin' && req.method === 'POST') return await handleParentalPinApi(req, res);
    if (pathname === '/api/account') return await handleAccountApi(res, searchParams);
    if (pathname === '/api/epg') return await handleEpgApi(res, searchParams);
    if (pathname === '/api/epg/channel') return handleEpgChannelApi(res, searchParams);
    if (pathname === '/api/epg/now') return handleEpgNowApi(res, searchParams);
    if (pathname === '/api/cache/clear' && req.method === 'POST') return await handleClearCacheApi(req, res);
    if (pathname === '/api/proxy') {
      return await proxyRequest(req, res, searchParams.get('url'), { live: searchParams.get('live') === '1' });
    }

    if (pathname === '/demo/epg.xml') {
      return send(res, 200, buildDemoEpg(), { 'Content-Type': 'application/xml; charset=utf-8' });
    }

    if (pathname === '/demo/demo.m3u') {
      return send(res, 200, buildDemoM3U(), {
        'Content-Type': 'audio/x-mpegurl; charset=utf-8',
      });
    }

    return await servirEstatico(req, res, pathname);
  } catch (err) {
    console.error('[erro]', err);
    return send(res, 500, `Erro interno: ${describeError(err)}`, { 'Content-Type': 'text/plain; charset=utf-8' });
  }
});

/* ------------------------------------------------------------------ */
/* inicializacao                                                       */
/* ------------------------------------------------------------------ */

// Um unico request problematico nao pode derrubar o player inteiro.
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});

// Erro de bind (porta ocupada, permissao negada) e o unico erro que precisa
// derrubar o processo: sem isso o handler de uncaughtException engolia o
// EADDRINUSE e o servidor ficava vivo sem nunca escutar a porta.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n  A porta ${PORT} ja esta em uso. Feche o outro processo ou rode com outra porta:\n`);
    console.error(`    $env:PORT=4301; npm start\n`);
  } else {
    console.error('\n  Erro do servidor:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Nox Player rodando em http://${HOST}:${PORT}\n`);
  console.log(`  Playlist de demonstracao: http://${HOST}:${PORT}/demo/demo.m3u`);
  console.log(`  EPG de demonstracao:       http://${HOST}:${PORT}/demo/epg.xml\n`);
});

/**
 * Restaura, ao subir, a playlist que foi buscada hoje.
 *
 * Sem isto a segunda entrada do dia ainda baixaria: o servidor e' um processo
 * filho do Electron, entao ele nasce vazio a cada abertura. O que ficou em
 * disco (a M3U bruta de hoje) e' reindexado aqui — poucos segundos, zero
 * conexao com o provedor.
 */
async function restaurarPlaylistDoDia() {
  const urls = await knownUrls();
  for (const url of urls) {
    const salvo = await readPlaylistCache(url).catch(() => null);
    if (!salvo || !guardadoHoje(salvo.meta && salvo.meta.savedAt)) continue;
    try {
      const parsed = await parseM3U(salvo.m3u, url, () => {});
      const data = organizeCategories(parsed, salvo.meta.categories || null);
      data.adult = analyzeAdultContent(data);
      currentPlaylist = data;
      console.log(`  Playlist restaurada do cache de hoje: ${data.total.toLocaleString('pt-BR')} canais.`);
      return data;
    } catch (err) {
      console.warn('[playlist] nao foi possivel restaurar o cache de hoje:', describeError(err));
    }
  }
  return null;
}

restaurarPlaylistDoDia().catch(() => { /* sem cache de hoje: a primeira entrada baixa */ });
