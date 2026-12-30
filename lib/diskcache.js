/**
 * Cache em disco das playlists e do EPG.
 *
 * O cache em memoria do servidor vive enquanto o processo vive: quando o
 * servidor reinicia, o indice de 300 mil canais evapora. Se o provedor
 * estiver fora do ar nesse momento (ele ja esteve), o app fica morto — sem
 * `/api/playlist` nao ha categorias, e o usuario nao troca de playlist nem
 * assiste.
 *
 * Aqui a playlist BRUTA (o M3U como veio do provedor) e' gravada em disco
 * depois de um download bem-sucedido. Quando o provedor falha, o servidor
 * reparseia esse M3U e devolve o indice velho (marcado com `stale: true`) em
 * vez de responder 502.
 *
 * O nome do arquivo e' o HASH da URL: a URL da playlist carrega usuario e
 * senha, e as credenciais nao podem ficar no nome do arquivo (nem no
 * `meta.json`).
 *
 * Como o servidor NAO tem playlist padrao (o usuario escolhe a dele), ele
 * precisa saber quais URLs ja usou para reconstruir o indice do disco ao
 * subir. Essa lista fica em `urls.json`, ao lado dos arquivos — a pasta e'
 * local e nao e' versionada, e o proprio M3U do cache ja contem as URLs dos
 * streams (com credenciais) do mesmo provedor. A lista tem validade (TTL) para
 * nao guardar credenciais para sempre.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Pasta do cache (`.cache/` na raiz do projeto). */
export const CACHE_DIR = process.env.NOX_CACHE_DIR
  ? path.resolve(process.env.NOX_CACHE_DIR)
  : path.join(ROOT, '.cache');

const PLAYLIST_DIR = path.join(CACHE_DIR, 'playlist');
const EPG_DIR = path.join(CACHE_DIR, 'epg');
const COVERS_DIR = path.join(CACHE_DIR, 'covers');
/** Lista das URLs que o servidor ja usou (para restaurar o indice no boot). */
const URLS_FILE = path.join(CACHE_DIR, 'urls.json');

// Quantas copias de cada tipo ficam no disco. A playlist real tem ~76 MB:
// guardar todas as URLs que o usuario ja usou enche o disco sem ganho.
// Quantas playlists ficam guardadas. O cache agora e' DIARIO: uma entrada
// antiga nao serve para nada (o app so' reusa o que foi baixado hoje). Manter
// mais de uma significaria 90 MB ocupados a troa — com uma playlist de ~92 MB,
// guardar 2 chega a 190 MB em disco sem nenhum beneficio.
const MAX_FILES = 1;
// Capas de filmes/series: mapa pequeno (id -> url). Sem exigencia de
// validacao forte — o pior caso e uma URL de imagem errada, que a UI ignora.
const COVERS_MAX_ENTRIES = 2000;
const COVERS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Quantas URLs ficam na lista de "já usei" (o cache em disco só guarda as
// duas últimas de cada tipo — o resto da lista é só memória do servidor).
const MAX_URLS = 10;
// Validade das URLs guardadas em `urls.json` (elas carregam credenciais).
const URLS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const URL_RE = /^https?:\/\//i;
// Teto de seguranca da playlist (o M3U real tem ~90 MB).
const MAX_BYTES = 300 * 1024 * 1024;
// Teto do XMLTV (o EPG real tem ~7 MB; 60 MB ja' e' folgado demais).
const MAX_EPG_BYTES = 60 * 1024 * 1024;

/**
 * O nome do arquivo de uma URL: hash (a URL tem credenciais).
 *
 * @param {string} url URL da playlist/EPG
 * @returns {string} hash hexadecimal
 */
export function fileKey(url) {
  return crypto.createHash('sha256').update(String(url)).digest('hex').slice(0, 20);
}

function pathsFor(kind, url) {
  const key = fileKey(url);
  const dir = kind === 'epg' ? EPG_DIR : PLAYLIST_DIR;
  const ext = kind === 'epg' ? '.xml' : '.m3u';
  return {
    dir,
    data: path.join(dir, `${key}${ext}`),
    meta: path.join(dir, `${key}.json`),
    key,
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Grava um arquivo de forma atomica: arquivo temporario exclusivo na mesma
 * pasta, fsync e rename por cima do destino.
 *
 * Sem isso, um servidor derrubado no meio da escrita deixaria um M3U pela
 * metade — e o cache corrompido e' pior do que nenhum cache.
 *
 * @param {string} file caminho final
 * @param {string} data conteudo
 */
async function writeAtomic(file, data) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let handle = null;
  try {
    handle = await fsp.open(tmp, 'wx', 0o600);
    await handle.writeFile(data, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(tmp, file);
  } catch (err) {
    if (handle) { try { await handle.close(); } catch { /* ja fechado */ } }
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function digestBytes(texto) {
  const buffer = Buffer.from(String(texto), 'utf8');
  return {
    bytes: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

/** Apaga dado + meta de um cache que falhou na validacao. */
async function invalidarCache(data, meta) {
  await Promise.all([
    fsp.rm(data, { force: true }).catch(() => {}),
    fsp.rm(meta, { force: true }).catch(() => {}),
  ]);
}

/** Apaga as copias mais antigas de um tipo (LRU pelo horario de gravacao). */
async function pruneCacheSemTrava(kind, max) {
  const dir = kind === 'epg' ? EPG_DIR : PLAYLIST_DIR;
  let arquivos;
  try {
    arquivos = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  const dados = arquivos.filter((name) => name.endsWith(kind === 'epg' ? '.xml' : '.m3u'));
  if (dados.length <= max) return 0;
  const infos = await Promise.all(dados.map(async (name) => {
    const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
    return { name, at: stat ? stat.mtimeMs : 0 };
  }));
  infos.sort((a, b) => b.at - a.at);
  let apagados = 0;
  for (const info of infos.slice(max)) {
    await fsp.rm(path.join(dir, info.name), { force: true });
    await fsp.rm(path.join(dir, `${info.name.replace(/\.(m3u|xml)$/, '')}.json`), { force: true });
    apagados += 1;
  }
  return apagados;
}

// A poda apaga dado + meta: duas podas simultaneas poderiam apagar o meta de
// uma copia recem-gravada pela outra. Uma fila unica serializa as podas.
let pruneQueue = Promise.resolve();

/**
 * Apaga as copias mais antigas de um tipo (LRU pelo horario de gravacao).
 *
 * @param {string} kind 'playlist' | 'epg'
 * @param {number} [max] quantos arquivos ficam
 */
export function pruneCache(kind, max = MAX_FILES) {
  const run = pruneQueue.then(() => pruneCacheSemTrava(kind, max));
  pruneQueue = run.catch(() => {});
  return run;
}

// Fila unica para os arquivos pequenos compartilhados (urls.json e capas):
// sao read-modify-write; duas gravacoes simultaneas perderiam atualizacoes.
let arquivoQueue = Promise.resolve();

function emFilaEscrita(tarefa) {
  const run = arquivoQueue.then(tarefa);
  arquivoQueue = run.catch(() => {});
  return run;
}

/**
 * Grava a playlist bruta em disco.
 *
 * @param {string} url URL da playlist
 * @param {{m3u: string, categories?: object|null, stats?: object}} dados
 * @returns {Promise<object|null>} o meta gravado, ou null se nao coube
 */
export async function savePlaylistCache(url, { m3u, categories = null, stats = null } = {}) {
  if (!url || typeof m3u !== 'string' || !m3u.length) return null;
  const { bytes, sha256 } = digestBytes(m3u);
  if (bytes > MAX_BYTES) return null;
  const { dir, data, meta } = pathsFor('playlist', url);
  ensureDir(dir);
  const savedAt = Date.now();
  const info = {
    savedAt,
    bytes,
    sha256,
    total: (stats && stats.total) || 0,
    typeCounts: (stats && stats.typeCounts) || null,
    // As categorias oficiais do provedor: sem elas, o indice restaurado
    // usaria os grupos da M3U (a lista de categorias ficaria diferente).
    categories: categories || null,
  };
  await writeAtomic(data, m3u);
  await writeAtomic(meta, `${JSON.stringify(info, null, 2)}\n`);
  await pruneCache('playlist');
  return info;
}

/**
 * Le um cache (dado + meta) conferindo bytes e sha256 do conteudo.
 *
 * Cache sem checksum, com tamanho diferente ou com hash diferente e' apagado
 * (dado e meta) e tratado como ausente: nunca se serve conteudo corrompido.
 *
 * @param {'playlist'|'epg'} kind
 * @param {string} url
 * @param {'m3u'|'xml'} campo
 * @returns {Promise<object|null>}
 */
async function lerCacheValidado(kind, url, campo) {
  if (!url) return null;
  const { data, meta } = pathsFor(kind, url);
  let info;
  try {
    info = JSON.parse(await fsp.readFile(meta, 'utf8'));
  } catch {
    await invalidarCache(data, meta);
    return null;
  }
  if (!info || typeof info !== 'object'
    || typeof info.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(info.sha256)
    || !Number.isInteger(info.bytes) || info.bytes <= 0) {
    await invalidarCache(data, meta);
    return null;
  }
  let conteudo;
  try {
    conteudo = await fsp.readFile(data, 'utf8');
  } catch {
    await invalidarCache(data, meta);
    return null;
  }
  if (!conteudo.length) {
    await invalidarCache(data, meta);
    return null;
  }
  const buffer = Buffer.from(conteudo, 'utf8');
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  if (buffer.length !== info.bytes || digest !== info.sha256) {
    await invalidarCache(data, meta);
    return null;
  }
  return { [campo]: conteudo, meta: info };
}

/**
 * Le a playlist bruta do cache em disco.
 *
 * @param {string} url URL da playlist
 * @returns {Promise<{m3u: string, meta: object}|null>} null se nao houver
 */
export function readPlaylistCache(url) {
  return lerCacheValidado('playlist', url, 'm3u');
}

/**
 * Grava o EPG bruto em disco.
 *
 * @param {string} url URL do EPG
 * @param {string} xml conteudo do XMLTV
 * @returns {Promise<object|null>} o meta gravado, ou null se nao coube
 */
export async function saveEpgCache(url, xml) {
  if (!url || typeof xml !== 'string' || !xml.length) return null;
  const { bytes, sha256 } = digestBytes(xml);
  if (bytes > MAX_EPG_BYTES) return null;
  const { dir, data, meta } = pathsFor('epg', url);
  ensureDir(dir);
  const savedAt = Date.now();
  const info = { savedAt, bytes, sha256 };
  await writeAtomic(data, xml);
  await writeAtomic(meta, `${JSON.stringify(info, null, 2)}\n`);
  await pruneCache('epg');
  return info;
}

/**
 * Le o EPG bruto do cache em disco.
 *
 * @param {string} url URL do EPG
 * @returns {Promise<{xml: string, meta: object}|null>} null se nao houver
 */
export function readEpgCache(url) {
  return lerCacheValidado('epg', url, 'xml');
}

function normalizarEntradasUrls(raw) {
  const agora = Date.now();
  const entradas = [];
  if (Array.isArray(raw)) {
    // Formato antigo (so' strings, sem data): vale como recente nesta leitura
    // e e' migrado para o formato com timestamp na primeira leitura.
    for (const url of raw) {
      if (typeof url === 'string' && URL_RE.test(url) && !entradas.some((e) => e.url === url)) {
        entradas.push({ url, at: agora });
      }
    }
    return { entradas: entradas.slice(0, MAX_URLS), mudou: true };
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.urls)) {
    return { entradas: [], mudou: true };
  }
  let mudou = false;
  for (const item of raw.urls) {
    if (!item || typeof item !== 'object' || typeof item.url !== 'string' || !URL_RE.test(item.url)) {
      mudou = true;
      continue;
    }
    const at = Number(item.at);
    if (!Number.isFinite(at) || agora - at > URLS_TTL_MS) {
      mudou = true;
      continue;
    }
    if (entradas.some((e) => e.url === item.url)) {
      mudou = true;
      continue;
    }
    entradas.push({ url: item.url, at });
  }
  if (entradas.length > MAX_URLS) {
    entradas.length = MAX_URLS;
    mudou = true;
  }
  return { entradas, mudou };
}

function serializarUrls(entradas) {
  return `${JSON.stringify({
    version: 1,
    urls: entradas.map(({ url, at }) => ({ url, at })),
  }, null, 2)}\n`;
}

async function lerEntradasUrls() {
  let raw;
  try {
    raw = JSON.parse(await fsp.readFile(URLS_FILE, 'utf8'));
  } catch {
    return { entradas: [], mudou: false, existe: false };
  }
  const { entradas, mudou } = normalizarEntradasUrls(raw);
  return { entradas, mudou, existe: true };
}

/**
 * As URLs que o servidor ja usou (as validas, dentro do TTL).
 *
 * O servidor nao tem playlist padrao: quem escolhe a playlist e' o usuario.
 * Mas, para reconstruir o indice do cache em disco quando o servidor sobe,
 * o servidor precisa saber quais URLs perguntar. Essa lista e' o "historico"
 * do servidor — e' ela que permite voltar a funcionar sem o provedor.
 *
 * @returns {Promise<string[]>} as URLs (a mais recente primeiro)
 */
export async function knownUrls() {
  const { entradas, mudou, existe } = await lerEntradasUrls();
  if (existe && mudou) {
    // Limpa entradas vencidas/invalidas (e migra o formato antigo) para nao
    // deixar credenciais velhas no disco. Reler dentro da fila evita
    // sobrescrever um rememberUrl que tenha rodado nesse meio-tempo.
    await emFilaEscrita(async () => {
      const atual = await lerEntradasUrls();
      if (!atual.existe || !atual.mudou) return;
      try {
        ensureDir(CACHE_DIR);
        await writeAtomic(URLS_FILE, serializarUrls(atual.entradas));
      } catch { /* leitura segue valendo */ }
    });
  }
  return entradas.map((e) => e.url);
}

/**
 * Registra uma URL usada (a playlist que o usuario pediu).
 *
 * @param {string} url URL da playlist
 * @returns {Promise<string[]>} a lista atualizada
 */
export async function rememberUrl(url) {
  const limpa = String(url || '').trim();
  if (!URL_RE.test(limpa)) return knownUrls();
  return emFilaEscrita(async () => {
    const { entradas } = await lerEntradasUrls();
    const agora = Date.now();
    const lista = [
      { url: limpa, at: agora },
      ...entradas.filter((e) => e.url !== limpa),
    ].slice(0, MAX_URLS);
    ensureDir(CACHE_DIR);
    await writeAtomic(URLS_FILE, serializarUrls(lista));
    return lista.map((e) => e.url);
  });
}

/**
 * Apaga o cache em disco de uma playlist ou de um EPG.
 *
 * O nome do arquivo e' o hash da URL: apagamos o dado e o meta. Para a
 * playlist, a URL tambem sai do `urls.json` — sem isso o servidor tentaria
 * reconstruir o indice apagado no proximo boot.
 *
 * @param {'playlist'|'epg'} kind
 * @param {string} url URL da playlist/EPG
 * @returns {Promise<boolean>} true se o dado existia
 */
export async function removeCache(kind, url) {
  if (!url) return false;
  return emFilaEscrita(async () => {
    const { data, meta } = pathsFor(kind, url);
    const existia = await fsp.access(data).then(() => true).catch(() => false);
    await fsp.rm(data, { force: true }).catch(() => {});
    await fsp.rm(meta, { force: true }).catch(() => {});
    if (kind === 'playlist') {
      // As capas pertencem a esta playlist: sem isto ficariam ate o TTL.
      await fsp.rm(coversPath(url), { force: true }).catch(() => {});
      const { entradas } = await lerEntradasUrls();
      const restantes = entradas.filter((e) => e.url !== String(url));
      if (restantes.length !== entradas.length) {
        ensureDir(CACHE_DIR);
        await writeAtomic(URLS_FILE, serializarUrls(restantes));
      }
    }
    return existia;
  });
}

/**
 * O que existe no cache em disco (para o /api/health).
 *
 * Nao expoe URL nenhuma: o cache e' identificado pelo hash, e a lista
 * completa (com as URLs) fica so no `urls.json`, que nao vai para a tela.
 *
 * @returns {Promise<object>} resumo sem credenciais
 */
export async function diskCacheStatus() {
  const out = { dir: CACHE_DIR, playlists: [], epgs: [] };
  const lista = async (dir, ext) => {
    let arquivos;
    try {
      arquivos = await fsp.readdir(dir);
    } catch {
      return [];
    }
    const saida = [];
    for (const nome of arquivos) {
      if (!nome.endsWith(ext)) continue;
      const chave = nome.replace(/\.(m3u|xml)$/, '');
      let meta = {};
      try {
        meta = JSON.parse(await fsp.readFile(path.join(dir, `${chave}.json`), 'utf8'));
      } catch { /* meta ausente: o item ainda conta */ }
      saida.push({
        savedAt: meta.savedAt || 0,
        bytes: meta.bytes || 0,
        total: meta.total || 0,
      });
    }
    return saida.sort((a, b) => b.savedAt - a.savedAt);
  };
  out.playlists = await lista(PLAYLIST_DIR, '.m3u');
  out.epgs = await lista(EPG_DIR, '.xml');
  return out;
}

/** Arquivo com as capas resolvidas de uma playlist. */
function coversPath(url) {
  return path.join(COVERS_DIR, `${fileKey(String(url))}.json`);
}

/**
 * Le as capas ja resolvidas para uma playlist (sobrevive ao restart).
 *
 * Sao poucas centenas de URLs de imagem (o id do cartão -> URL), entao o
 * arquivo e' pequeno. Entradas com mais de COVERS_TTL_MS sao descartadas:
 * capa de titulo muda com o tempo e ficar presa a uma velha e pior que
 * buscar de novo.
 *
 * @param {string} url URL da playlist
 * @returns {Promise<Record<string, string>>} id -> url da capa ({} se nao houver)
 */
export async function readCoversCache(url) {
  if (!url) return {};
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(coversPath(url), 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  if (Date.now() - Number(parsed.savedAt || 0) > COVERS_TTL_MS) return {};
  const covers = parsed.covers;
  if (!covers || typeof covers !== 'object') return {};
  const out = {};
  for (const [id, capa] of Object.entries(covers)) {
    // So URLs http(s): qualquer outra coisa e' descartada.
    if (/^https?:\/\//.test(String(capa))) out[String(id)] = String(capa);
  }
  return out;
}

/**
 * Acrescenta capas resolvidas ao cache em disco da playlist.
 *
 * Limitado a COVERS_MAX_ENTRIES: as mais recentes substituem as mais antigas.
 * Falhas de gravacao nao derrubam o fluxo (o cache em memoria continua valendo).
 *
 * @param {string} url URL da playlist
 * @param {Record<string, string>} novas id -> url da capa (so vindas do provedor)
 */
export async function saveCoversCache(url, novas) {
  if (!url || !novas) return;
  await emFilaEscrita(async () => {
    const atual = await readCoversCache(url);
    const mesclado = { ...atual, ...novas };
    const chaves = Object.keys(mesclado);
    for (const chave of chaves.slice(0, Math.max(0, chaves.length - COVERS_MAX_ENTRIES))) {
      delete mesclado[chave];
    }
    try {
      ensureDir(COVERS_DIR);
      await writeAtomic(coversPath(url), `${JSON.stringify({ savedAt: Date.now(), covers: mesclado })}\n`);
    } catch (err) {
      console.warn('[capas] nao foi possivel gravar o cache de capas:', err && err.message);
    }
  });
}
