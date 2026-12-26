/**
 * Detalhes de VOD via API do provedor Xtream (player_api.php).
 *
 * A playlist M3U do Xtream vem sem sinopse/elenco/nota: so traz o essencial
 * (tvg-name, tvg-logo, group-title). Os metadados da pagina de detalhes
 * (capa grande, fundo do heroi, nota, elenco, temporadas) vem de
 *
 *   player_api.php?action=get_vod_info&vod_id=<id do filme/episodio>
 *   player_api.php?action=get_series_info&series_id=<id da serie>
 *
 * A partir do caminho do stream (/movie|series/<user>/<pass>/<id>.ext) a
 * base e as credenciais sao deduzidas — o servidor nunca as recebe fora da
 * playlist em si.
 */
import { normalizeText } from './util.js';

/** Marca o episodio no name: "Porchat S08E26" (mesmo padrao do playlist.js). */
const EP_TAIL_RE = /\bS\d{1,2}[\s._-]?E\d{1,3}\b/i;

/** Caminho de stream Xtream: /movie|series/<user>/<pass>/<id>.ext */
const STREAM_RE = /^(https?:\/\/[^/]+)\/(?:movie|movies|series|serie)\/([^/]+)\/([^/]+)\/([^?#]+)\b/i;

/**
 * Extrai base + credenciais de uma URL de stream Xtream.
 * @returns {{ base: string, user: string, pass: string, tipo: 'movie'|'series', vodId: string }|null}
 */
export function streamCreds(url) {
  const text = String(url || '').split('#')[0];
  const match = STREAM_RE.exec(text);
  if (!match) return null;
  const [, base, user, pass, file] = match;
  const vodId = file.replace(/\..{1,5}$/, '');
  if (!/^\d+$/.test(vodId)) return null;
  return { base: base + '/', user, pass, tipo: /\/movie/i.test(text) ? 'movie' : 'series', vodId };
}

/** Credenciais de uma URL de playlist Xtream (get.php?username=..&password=..). */
export function playlistCreds(url) {
  try {
    const parsed = new URL(String(url || ''));
    const user = parsed.searchParams.get('username');
    const pass = parsed.searchParams.get('password');
    if (!user || !pass) return null;
    return { base: `${parsed.protocol}//${parsed.host}/`, user, pass };
  } catch {
    return null;
  }
}

/** "Actor 1,  Actor 2 ,C" -> ['Actor 1', 'Actor 2', 'C'] (string vazia -> []). */
export function splitNames(value) {
  return String(value || '')
    .split(/[,;]+/)
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Imagem wide para o heroi: prioritiza a lista `backdrop_path` do provedor;
 * sem ela, converte o poster para w1280 (mesma base de CDN).
 */
export function wideImage(poster = '', backdrops = []) {
  const list = Array.isArray(backdrops) ? backdrops : [];
  const hd = list.find(Boolean);
  if (hd) return hd;
  const poster2 = String(poster || '').trim();
  return poster2 ? poster2.replace('w600_and_h900_bestv2', 'w1280_and_h720_bestv2') : '';
}

/**
 * Miniatura para o cartao do carrossel: o provedor entrega a imagem do
 * episodio no tamanho grande (o mesmo do cartaz) e o carrossel mostra
 * varias delas lado a lado.
 */
export function thumbImage(url = '') {
  const value = String(url || '').trim();
  if (!value) return '';
  // Qualquer tamanho do padrao ".../wNNN_and_hNNN_bestv2/..." vira o do
  // catalogo (~30 kB). O regex genérico (em vez da string exata) pega tambem
  // as URLs que o provedor serve em outros tamanhos.
  return value.replace(/\/w\d+_and_h\d+_bestv2\//, '/w300_and_h450_bestv2/');
}

/** Nota "7,5" | 7.5 | "7.5" -> numero 0..10; invalido -> null. */
export function normRating(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(10, value));
}

/**
 * Data de adicao: aceita unix em segundos (Xtream `added`/`last_modified`)
 * ou a string 'YYYY-MM-DD' -> 'dd/mm/aaaa'.
 */
export function formatAdded(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const text = String(raw).trim();
  if (/^\d{10,11}$/.test(text)) {
    return dateBr(new Date(Number(text) * 1000));
  }
  // Epoch 0 (ou contador sem data): nao e data nenhuma.
  if (/^\d+$/.test(text)) return '';
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? '' : dateBr(d);
}

/**
 * Data de lancamento: "2024-01-15 00:00:00" | "2024-01-15" | unix ->
 * "15/01/2024".
 *
 * O trecho da data e lido direto do texto (sem fuso): a hora que vem junto
 * nao pode empurrar a data para o dia anterior.
 */
export function formatDate(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const text = String(raw).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  return formatAdded(raw);
}

function dateBr(d) {
  const dia = String(d.getUTCDate()).padStart(2, '0');
  const mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dia}/${mes}/${d.getUTCFullYear()}`;
}

/**
 * Duracao curta: "01:33:52" | segundos (number/str) -> '1h 34m' | '5m' | ''.
 *
 * O formato pedido pela tela de detalhes e' '1h 50m': horas com dois digitos
 * de minuto e 'm' (sem 'min'). Sem hora, sai so' o minuto ('45m').
 */
export function formatDuration(raw) {
  if (!raw) return '';
  const text = String(raw).trim();
  let secs;
  const relogio = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (relogio) {
    secs = Number(relogio[1]) * 3600 + Number(relogio[2]) * 60 + (relogio[3] ? Number(relogio[3]) : 0);
  } else {
    secs = Number(text);
  }
  if (!Number.isFinite(secs) || secs <= 0) return '';
  let h = Math.floor(secs / 3600);
  let m = Math.round((secs % 3600) / 60);
  // O arredondamento dos minutos pode empurrar 60 para cima (59m50s -> 60m):
  // vira 1h a mais e zera o minuto, para nunca sair '1h 60m'.
  if (m === 60) {
    h += 1;
    m = 0;
  }
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

/** "45" | "45 min" (episode_run_time em minutos) -> '45m' | ''. */
export function formatMinutes(raw) {
  const n = Number(String(raw || '').replace(/[^\d]/g, ''));
  return n > 0 ? `${n}m` : '';
}

/** Nome do episodio sem a marca SxxEyy ("Porchat S08E26" -> "Porchat"). */
export function seriesBaseName(name) {
  const clean = String(name || '').trim();
  const match = EP_TAIL_RE.exec(clean);
  return match ? clean.slice(0, match.index).trim() : clean;
}

/**
 * Titulo do episodio: "S01E02 - O inicio" -> "O inicio".
 *
 * Quando o provedor so devolve o codigo ("S01E02"), sobra o "Episodio N" —
 * o numero sozinho vale mais na tela do que repetir o codigo.
 */
export function episodeTitle(raw, num) {
  const text = String(raw || '').trim();
  const limpo = text.replace(/^\s*s\d{1,2}\s*[.\-]?\s*e\d{1,3}\s*[-–—:.|]?\s*/i, '');
  return limpo || `Epis\u00f3dio ${num}`;
}

/**
 * Metadados de um episodio (bloco `info` da API Xtream).
 *
 * O provedor nao e uniforme: a capa pode vir em `movie_image`, `cover` ou
 * `cover_big` (e, em alguns paineis, no proprio episodio, fora do `info`).
 * A sinopse vem como `plot` e a data de estreia como `released`/`release_date`.
 */
function episodeMeta(ep) {
  const info = (ep && ep.info) || {};
  const capa = info.movie_image || info.cover || info.cover_big
    || (ep && ep.movie_image) || (ep && ep.cover) || '';
  return {
    plot: String(info.plot || info.description || '').trim(),
    capa: String(capa || '').trim(),
    duracao: formatDuration(info.duration || info.duration_secs),
    lancamento: formatDate(info.released || info.release_date || info.releasedate),
    nota: normRating(info.rating),
    bitrate: Number(info.bitrate) || 0,
    tmdb: String(info.tmdb_id || '').trim(),
    // O resto do que o provedor diz sobre o episodio: duracao em segundos,
    // tempo de exibicao e tracks de legenda.
    duracaoSegundos: Number(info.duration_secs) || 0,
    tempoExibicao: formatMinutes(info.episode_run_time),
    legendas: subtitleList((ep && ep.subtitles) || info.subtitles),
    temporada: String(info.season ?? (ep && ep.season) ?? '').trim(),
  };
}

/**
 * Tracks de legenda: o provedor manda uma lista (idioma + url).
 * O player usa so para exibir; o video continua sem legenda embutida.
 */
function subtitleList(raw) {
  const lista = Array.isArray(raw) ? raw : [];
  return lista.map((track) => ({
    id: String((track && track.id) ?? ''),
    idioma: String((track && (track.name || track.language || track.title)) || '').trim(),
    url: String((track && (track.url || track.file)) || '').trim(),
  }));
}

/** Lista de categorias do provedor -> "12, 34" (a ficha tecnica mostra). */
function categoryList(raw) {
  if (Array.isArray(raw)) return raw.map((c) => String(c)).filter(Boolean).join(', ');
  return raw ? String(raw) : '';
}

/**
 * Escolhe a capa de uma serie.
 *
 * A capa do provedor tem prioridade. Quando ele nao traz uma capa (ou nao
 * identifica a serie), o logo original da playlist fica como reserva.
 *
 * @param {object} channel item da playlist
 * @param {object|null} entry serie correspondente na API do provedor
 * @returns {{url: string, fromProvider: boolean}} capa escolhida
 */
export function chooseSeriesCover(channel, entry) {
  const provider = String((entry && (entry.cover || entry.movie_image)) || '').trim();
  if (provider) return { url: provider, fromProvider: true };
  const playlist = String((channel && channel.logo) || '').trim();
  return { url: playlist, fromProvider: false };
}

/**
 * Encontra a serie na lista `get_series` da categoria.
 *
 * O nome da m3u e por EPISODIO ("Porchat S08E26") e o da API e o da SERIE
 * inteira; casam depois de tirar o sufixo e tirar acento/caixa.
 */
export function matchSeries(episodeName, seriesList) {
  const base = normalizeText(seriesBaseName(episodeName));
  if (!base || !Array.isArray(seriesList)) return null;
  let best = null;
  let bestScore = 0;
  for (const entry of seriesList) {
    const nomes = [entry.name, entry.title].filter(Boolean).map((n) => normalizeText(String(n)));
    let score = 0;
    for (const nome of nomes) {
      if (nome === base) score = Math.max(score, 4);
      else if (nome.startsWith(base) || base.startsWith(nome)) score = Math.max(score, 3);
      else if (nome.includes(base) || base.includes(nome)) score = Math.max(score, 2);
    }
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return bestScore >= 3 ? best : null;
}

/** id/URL parcial do youtube -> URL completa; vazio -> ''. */
function youtube(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  const id = value.replace(/[^a-zA-Z0-9_-]/g, '');
  return id ? `https://www.youtube.com/watch?v=${id}` : '';
}

/* ------------------------------------------------------------------ */
/* normalizacao para o cliente                                          */
/* ------------------------------------------------------------------ */

/**
 * Filme (get_vod_info) -> objeto da pagina de detalhes.
 * Campos que o provedor nao tem saem vazios/ausentes: o cliente adapta.
 */
export function normalizeMovie(channel, info = {}, movieData = {}) {
  const poster = String(info.movie_image || info.cover_big || channel.logo || '');
  const fundos = (Array.isArray(info.backdrop_path) ? info.backdrop_path : []).filter(Boolean).map(String);
  return {
    id: channel.id,
    tipo: 'movie',
    titulo: String(info.name || info.title || channel.name || '').trim(),
    ano: String(info.year || info.release_date || info.releasedate || '').slice(0, 4),
    generos: splitNames(info.genre),
    nota: normRating(info.rating),
    duracao: formatDuration(info.duration || info.duration_secs),
    plot: String(info.plot || info.description || '').trim(),
    elenco: splitNames(info.cast || info.actors),
    diretor: String(info.director || '').trim(),
    pais: String(info.country || '').trim(),
    classificacao: String(info.age || info.mpaa_rating || '').trim(),
    capa: poster,
    fundo: wideImage(poster, fundos),
    fundos,
    trailer: youtube(info.youtube_trailer),
    lancamento: formatDate(info.releasedate || info.release_date),
    dataAdicionada: formatAdded(movieData.added || info.releasedate),
    // O resto do payload do provedor, que antes ficava no servidor.
    tituloOriginal: String(info.o_name || info.title || '').trim(),
    nota5: Number(info.rating_5based) || 0,
    tmdb: String(info.tmdb_id || '').trim(),
    kinopoisk: String(info.kinopoisk_url || '').trim(),
    votosKinopoisk: Number(info.rating_count_kinopoisk) || 0,
    categoria: String(movieData.category_id ?? '').trim(),
    categorias: categoryList(movieData.category_ids),
    formato: String(movieData.container_extension || '').toLowerCase(),
    bitrate: Number(info.bitrate) || 0,
    duracaoSegundos: Number(info.duration_secs) || 0,
    legendas: subtitleList(info.subtitles),
    direto: String(movieData.direct_source || '').trim(),
    customSid: String(movieData.custom_sid || '').trim(),
    streamId: String(movieData.stream_id ?? '').trim(),
    // URL de Reproducao: o provedor pode mandar um link direto (ou um id
    // proprio) em vez do caminho padrao series/movie/<user>/<pass>/<id>.
    streamUrl: String(movieData.direct_source || channel.url || ''),
  };
}

/**
 * Serie (lista get_series + get_series_info) -> detalhes + temporadas.
 *
 * A url de cada episodio e reconstruida igual a da m3u
 * (base/series/<user>/<pass>/<id>.<ext>) para o player/proxy servirem direto.
 * Quando o provedor manda `direct_source` (link direto) ou `custom_sid` (id
 * proprio do fluxo), eles valem mais que o caminho padrao.
 */
export function normalizeSeries(channel, entry = {}, info = {}, episodes = {}, creds, seasons = []) {
  const meta = { ...entry };
  for (const key of Object.keys(info || {})) {
    if (!meta[key] && info[key]) meta[key] = info[key];
  }
  const temporadas = [];
  const keys = Object.keys(episodes || {}).sort((a, b) => Number(a) - Number(b));
  for (const key of keys) {
    const rows = (episodes[key] || []).slice().sort((a, b) => Number(a.episode_num) - Number(b.episode_num));
    temporadas.push({
      temporada: key,
      episodios: rows.map((ep) => {
        const ext = ep.container_extension || 'mp4';
        const direto = String(ep.direct_source || '').trim();
        const customSid = String(ep.custom_sid || '').trim();
        const streamId = customSid || String(ep.id);
        const url = direto || `${creds.base}series/${creds.user}/${creds.pass}/${streamId}${ext ? '.' + ext : ''}`;
        const em = episodeMeta(ep);
        const num = Number(ep.episode_num) || 0;
        return {
          id: String(ep.id),
          num,
          titulo: episodeTitle((ep.info && ep.info.title) || ep.title, num),
          url,
          duracao: em.duracao,
          plot: em.plot,
          capa: thumbImage(em.capa),
          lancamento: em.lancamento,
          nota: em.nota,
          adicionado: formatAdded(ep.added),
          bitrate: em.bitrate,
          ext: String(ext).toLowerCase(),
          tmdb: em.tmdb,
          // O resto do que o provedor diz sobre o episodio.
          duracaoSegundos: em.duracaoSegundos,
          tempoExibicao: em.tempoExibicao,
          legendas: em.legendas,
          temporada: em.temporada || String(key),
          direto,
          customSid,
          atual: url === channel.url,
        };
      }),
    });
  }
  const poster = String(meta.cover || meta.movie_image || channel.logo || '');
  const fundos = (Array.isArray(meta.backdrop_path) ? meta.backdrop_path : []).filter(Boolean).map(String);
  return {
    id: channel.id,
    tipo: 'series',
    seriesId: String(entry.series_id || ''),
    titulo: String(meta.name || meta.title || channel.name || '').trim(),
    ano: String(meta.year || meta.release_date || meta.releaseDate || '').slice(0, 4),
    generos: splitNames(meta.genre),
    nota: normRating(meta.rating),
    duracao: formatMinutes((info && info.episode_run_time) || meta.episode_run_time),
    plot: String(meta.plot || '').trim(),
    elenco: splitNames(meta.cast || meta.actors),
    diretor: String(meta.director || '').trim(),
    pais: String(meta.country || '').trim(),
    classificacao: String(meta.age || meta.mpaa_rating || '').trim(),
    capa: poster,
    fundo: wideImage(poster, fundos),
    fundos,
    trailer: youtube(meta.youtube_trailer),
    lancamento: formatDate(meta.releaseDate || meta.release_date),
    dataAdicionada: formatAdded((info && info.last_modified) || meta.last_modified),
    // `last_watched`: quando o provedor diz que o episodio foi visto pela
    // ultima vez (timestamp unix).
    ultimoVisto: formatAdded(meta.last_watched),
    // O resto do payload do provedor, que antes ficava no servidor.
    tituloOriginal: String(meta.o_name || (meta.title !== meta.name ? meta.title : '') || '').trim(),
    nota5: Number(meta.rating_5based) || 0,
    categoria: String(meta.category_id ?? '').trim(),
    categorias: categoryList(meta.category_ids),
    ultimaModificacao: formatAdded(meta.last_modified),
    // Bloco `seasons` da API: uma entrada por temporada, com capa, data de
    // estreia, total de episodios e a nota da temporada.
    temporadaInfos: (Array.isArray(seasons) ? seasons : []).map((s) => ({
      temporada: String(s.season_number ?? ''),
      nome: String(s.name || '').trim(),
      resumo: String(s.overview || '').trim(),
      capa: thumbImage(s.cover || s.cover_big || ''),
      estreia: formatDate(s.air_date),
      total: Number(s.episode_count) || 0,
      nota: normRating(s.vote_average),
    })),
    episodioAtual: channel.url || '',
    streamUrl: channel.url || '',
    temporadas,
  };
}
