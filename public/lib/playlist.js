/**
 * Parser e indice de playlists M3U.
 *
 * A playlist do provedor de teste tem ~316 mil canais (76 MB): parsear no
 * browser seria inviavel. Por isso o parse acontece no servidor, que mantem
 * um indice em memoria (canais + grupos + busca) e entrega paginas via API.
 */
import { hashId, normalizeText, shortGroupLabel, tick } from './util.js';
import { categoryKeyType } from './categories.js';

const ATTR_RE = /([a-zA-Z0-9_.-]+)\s*=\s*"([^"]*)"/g;

/** Tipo de midia deduzido pela extensao da URL. */
export function mediaKind(url) {
  const path = String(url).split('#')[0].split('?')[0].toLowerCase();
  if (path.endsWith('.m3u8') || path.endsWith('.m3u')) return 'hls';
  if (path.endsWith('.ts')) return 'mpegts';
  if (/\.(mp4|m4v|webm|mov|mkv|avi|mp3|m4a|aac)$/.test(path)) return 'direct';
  return 'unknown';
}

/** Tipo de midia que indica transmissao ao vivo. */
export function isLiveKind(kind) {
  return kind === 'mpegts' || kind === 'hls';
}

/* ------------------------------------------------------------------ */
/* tipo de conteudo (canal / filme / serie)                             */
/* ------------------------------------------------------------------ */

export const CONTENT_TYPES = ['live', 'movie', 'series'];

// Provedores Xtream (m3u_plus) marcam VOD no caminho: /movie/<user>/<pass>/<id>.mp4
// e /series/<user>/<pass>/<id>.mp4. Canais ao vivo ficam fora desses segmentos.
const PATH_MOVIE_RE = /\/(?:movie|movies)\//;
const PATH_SERIES_RE = /\/(?:series|serie)\//;

// Playlist "mal etiquetadas" colocam VOD em caminho comum: um padrao de
// episodio no nome (S01E143) classifica a entrada como serie.
const SERIES_EP_RE = /\bs\d{1,2}[\s._-]?e\d{1,3}\b/i;

/**
 * Tipo de conteudo de uma entrada.
 * @param {string} url URL do stream
 * @param {string} [name] nome do item (usado na heuristica de episodio)
 * @param {string} [kind] tipo tecnico ('hls'|'mpegts'|'direct'|'unknown')
 * @returns {'live'|'movie'|'series'}
 */
export function contentType(url, name = '', kind = mediaKind(url)) {
  const path = String(url).split('#')[0].split('?')[0].toLowerCase();
  if (PATH_MOVIE_RE.test(path)) return 'movie';
  if (PATH_SERIES_RE.test(path)) return 'series';
  // Sem marcacao no caminho: arquivos de VOD (MP4/MKV...) sao filme ou serie
  // (se o nome indica episodio); streams contidos em .ts/.m3u8 sao canais.
  if (kind === 'direct') {
    return SERIES_EP_RE.test(String(name)) ? 'series' : 'movie';
  }
  return 'live';
}

/** Resolve URL relativa contra a URL da playlist. */
function resolveUrl(raw, base) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  if (/^(data|rtsp|rtmp|rtsp|udp|rtp):/i.test(raw)) return raw;
  if (!base) return raw;
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

/** Le #EXTINF e devolve { attrs, name }. */
function parseExtInf(line) {
  const body = line.slice('#EXTINF:'.length);
  let inQuote = false;
  let comma = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ',' && !inQuote) {
      comma = i;
      break;
    }
  }
  const head = comma === -1 ? body : body.slice(0, comma);
  const name = comma === -1 ? '' : body.slice(comma + 1).trim();
  const space = head.indexOf(' ');
  const attrText = space === -1 ? '' : head.slice(space + 1);
  const attrs = {};
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(attrText)) !== null) {
    attrs[match[1].toLowerCase()] = match[2];
  }
  return { attrs, name };
}

function fallbackName(url) {
  try {
    const clean = url.split('#')[0].split('?')[0];
    const base = clean.slice(clean.lastIndexOf('/') + 1);
    return base || 'Sem nome';
  } catch {
    return 'Sem nome';
  }
}

/**
 * Parseia a playlist inteira de forma assincrona, cedendo o event loop
 * periodicamente para o proxy de streams continuar respondendo.
 */
export async function parseM3U(text, sourceUrl = '', onProgress = null) {
  const channels = [];
  const groups = new Map();
  const groupIndex = new Map();
  // Indice por tipo de conteudo: "Ao vivo", "Filmes" e "Séries" buscam aqui.
  const typeIndex = { live: [], movie: [], series: [] };
  // Indice grupo+tipo: pagina direto sem varrer o grupo inteiro a cada
  // pedido da API (a aba "Séries" pode ter 282 mil itens num grupo só).
  const groupTypeIndex = new Map();
  // Id -> canal. Evita o `find()` linear em 316 mil itens e o `new Map()`
  // reconstruido a cada consulta de favoritos.
  const byId = new Map();

  // Aba "Series": uma carta por show, nao por episodio (a playlist vem com
  // ~282 mil episodios e o logo de um episodio vale como capa). Guardo os
  // INDICES do primeiro episodio visto de cada serie (grupo+nome sem SxxExx).
  const seriesByKey = new Map();
  const seriesAll = []; // indices das cartas, na ordem da playlist
  const seriesByGroup = new Map(); // group -> indices das cartas do grupo

  let pending = null;
  let extGroup = '';
  let lineCount = 0;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let line = text.slice(pos, nl);
    pos = nl + 1;
    lineCount += 1;

    if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
    if (!line) continue;

    if (line.charCodeAt(0) === 35) {
      if (line.startsWith('#EXTINF:')) {
        pending = parseExtInf(line);
      } else if (line.startsWith('#EXTGRP:')) {
        extGroup = line.slice('#EXTGRP:'.length).trim();
      }
      continue;
    }

    const rawUrl = line.trim();
    if (!rawUrl) continue;

    const info = pending || { attrs: {}, name: '' };
    const attrs = info.attrs;
    const name = (info.name || attrs['tvg-name'] || '').trim() || fallbackName(rawUrl);
    const group = (extGroup || attrs['group-title'] || 'Sem grupo').trim() || 'Sem grupo';
    const url = resolveUrl(rawUrl, sourceUrl);
    const kind = mediaKind(url);
    const type = contentType(url, name, kind);

    // Carta de serie: o primeiro episodio visto representa o show inteiro.
    if (type === 'series') {
      const base = normalizeText(String(name).replace(SERIES_EP_RE, '').replace(/[\s._-]+$/, ''));
      const chave = group + '|' + base;
      if (!seriesByKey.has(chave)) {
        const index = channels.length;
        seriesByKey.set(chave, index);
        seriesAll.push(index);
        const doGrupo = seriesByGroup.get(group);
        if (doGrupo) doGrupo.push(index);
        else seriesByGroup.set(group, [index]);
      }
    }

    // O id vem de um hash de 32 bits: com ~316 mil canais a probability de
    // colisao ja e de ~12 pares (parado dos aniversarios). Dois canais com o
    // mesmo id quebravam favoritos e a selecao na lista, entao o segundo
    // ganha um sufixo. O sufixo contem "-", que o hash (base36) nunca gera.
    let id = hashId(url);
    if (byId.has(id)) {
      let suffix = 2;
      while (byId.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }

    const channel = {
      id,
      name,
      group,
      groupLabel: shortGroupLabel(group),
      logo: attrs['tvg-logo'] || '',
      tvgId: attrs['tvg-id'] || '',
      url,
      kind,
      type,
      search: normalizeText(name),
    };
    channels.push(channel);
    byId.set(channel.id, channel);
    const index = channels.length - 1;

    let groupInfo = groups.get(group);
    if (!groupInfo) {
      groupInfo = {
        key: group,
        label: shortGroupLabel(group),
        count: 0,
        live: false,
        types: { live: 0, movie: 0, series: 0 },
        primary: null,
      };
      groups.set(group, groupInfo);
      groupIndex.set(group, []);
      groupTypeIndex.set(group, { live: [], movie: [], series: [] });
    }
    groupInfo.count += 1;
    groupInfo.types[type] += 1;
    if (type === 'live') groupInfo.live = true;
    groupIndex.get(group).push(index);
    groupTypeIndex.get(group)[type].push(index);
    typeIndex[type].push(index);

    pending = null;
    extGroup = '';

    if (lineCount % 25000 === 0) {
      if (onProgress) onProgress(lineCount, channels.length);
      await tick();
    }
  }

  // "Primary" = tipo que domina a categoria (usado pela UI ao filtrar por tipo).
  for (const groupInfo of groups.values()) {
    const { types } = groupInfo;
    groupInfo.primary = types.movie >= types.series && types.movie >= types.live
      ? 'movie'
      : types.series >= types.movie && types.series >= types.live ? 'series' : 'live';
  }

  const groupList = [...groups.values()].sort((a, b) => {
    if (a.primary !== b.primary) return a.primary === 'live' ? -1 : b.primary === 'live' ? 1 : 0;
    return a.label.localeCompare(b.label, 'pt-BR');
  });

  return {
    channels,
    groups: groupList,
    groupIndex,
    groupTypeIndex,
    typeIndex,
    byId,
    seriesByKey,
    seriesAll,
    seriesByGroup,
    liveIndex: typeIndex.live,
    typeCounts: {
      live: typeIndex.live.length,
      movie: typeIndex.movie.length,
      series: typeIndex.series.length,
    },
    total: channels.length,
    bytes: text.length,
    sourceUrl,
  };
}

/**
 * Reconstrói uma M3U a partir de uma lista de canais.
 *
 * O inverso do `parseM3U`: serve para gravar o cache em disco (e para
 * semeá-lo a partir de um indice ja pronto). Tudo o que o parser le — nome,
 * grupo, logo, tvg-id e URL — volta no mesmo formato, entao o indice
 * reconstruido e' equivalente ao original.
 *
 * As aspas e as quebras de linha sao removidas dos valores: o parser le os
 * atributos como `chave="valor"` e nao entende aspas escapadas.
 *
 * @param {object[]} canais canais com { name, group, logo, tvgId, url }
 * @returns {string} o texto da M3U
 */
export function m3uFromChannels(canais) {
  const linhas = [];
  for (const canal of canais || []) {
    const limpo = (valor) => String(valor ?? '').replace(/["\r\n]+/g, ' ').trim();
    const attrs = [];
    const tvgId = limpo(canal.tvgId);
    const logo = limpo(canal.logo);
    const grupo = limpo(canal.group);
    if (tvgId) attrs.push(`tvg-id="${tvgId}"`);
    if (logo) attrs.push(`tvg-logo="${logo}"`);
    attrs.push(`group-title="${grupo}"`);
    const nome = String(canal.name ?? '').replace(/[\r\n]+/g, ' ').trim();
    linhas.push(`#EXTINF:-1 ${attrs.join(' ')},${nome}`);
    linhas.push(String(canal.url ?? '').trim());
  }
  return linhas.length ? `${linhas.join('\n')}\n` : '';
}

/**
 * Indices (nao objetos) dos canais de um grupo/tipo.
 *
 * Devolve `null` quando o filtro e "todos os canais" — nesse caso o
 * chamador itera o array de canais direto, sem montar um array de 316 mil
 * indices a cada pedido.
 *
 * A chave pode ser uma **categoria oficial** (organizada pela API do
 * provedor: "live:12", "movie:44"); nesse caso a chave ja carrega o tipo e
 * o filtro de tipo e' redundante. Categorias que nao batem caem no indice
 * antigo de grupos (a playlist sem API do provedor).
 *
 * @param {object} playlist indice da playlist
 * @param {string} groupKey grupo ou '__all__'
 * @param {string|null} type 'live'|'movie'|'series'|null
 * @returns {number[]|null}
 */
export function indexPool(playlist, groupKey, type = null) {
  if (!playlist) return [];
  if (groupKey && groupKey !== '__all__') {
    if (playlist.categoryIndex) {
      const bucket = playlist.categoryIndex.get(groupKey);
      if (bucket) {
        const tipo = categoryKeyType(groupKey);
        if (!type || !tipo || tipo === type) return bucket;
        return [];
      }
    }
    if (type) {
      const byType = playlist.groupTypeIndex.get(groupKey);
      return byType ? byType[type] || [] : [];
    }
    return playlist.groupIndex.get(groupKey) || [];
  }
  if (type) return playlist.typeIndex[type] || [];
  return null;
}

/** Canais de um grupo (chave "__live__" = todos os canais ao vivo). */
export function channelsOfGroup(playlist, groupKey) {
  if (!playlist) return [];
  if (groupKey === '__live__') {
    return playlist.typeIndex.live.map((index) => playlist.channels[index]);
  }
  if (playlist.categoryIndex) {
    const bucket = playlist.categoryIndex.get(groupKey);
    if (bucket) return bucket.map((index) => playlist.channels[index]);
  }
  const indexes = playlist.groupIndex.get(groupKey);
  if (!indexes) return [];
  return indexes.map((index) => playlist.channels[index]);
}

/**
 * Pagina a busca sobre os CARTOES de serie (representantes deduplicados), na
 * mesma varredura unica do searchPage (sem array intermediario).
 *
 * @param {Set<number>|null} skip indices bloqueados (categorias bloqueadas)
 * @returns {{ total: number, items: object[] }}
 */
export function seriesSearchPage(playlist, pool, query, offset = 0, limit = 200, skip = null) {
  const needle = normalizeText(query);
  const channels = playlist.channels;
  const totalPool = pool ? pool.length : playlist.seriesAll.length;
  const items = [];
  let total = 0;

  for (let i = 0; i < totalPool; i += 1) {
    const index = pool ? pool[i] : playlist.seriesAll[i];
    const channel = channels[index];
    if (skip && skip.has(index)) continue;
    if (!channel.search.includes(needle)) continue;
    if (total >= offset && items.length < limit) items.push(channel);
    total += 1;
  }
  return { total, items };
}

/**
 * Pagina um pool de indices, pulando os itens bloqueados.
 *
 * O pool pode ser null ("todos os canais"): o varredura acontece sobre o
 * proprio array de canais, sem materializar uma lista de indices.
 *
 * Com `reverse`, a varredura comeca pelo fim do pool. O catalogo de Filmes e
 * Series usa isso para listar do mais recente (o fim da playlist, que vem na
 * ordem em que os titulos entraram) para o mais antigo.
 *
 * @param {object[]} channels canais da playlist
 * @param {number[]|null} pool indices ou null (todos)
 * @param {Set<number>|null} skip indices bloqueados (categorias bloqueadas)
 * @param {boolean} [reverse] varre do fim para o comeco
 * @returns {{ total: number, items: object[] }}
 */
export function slicePool(channels, pool, skip, offset = 0, limit = 200, reverse = false) {
  const totalPool = pool ? pool.length : channels.length;
  const items = [];
  let total = 0;

  for (let passo = 0; passo < totalPool; passo += 1) {
    const i = reverse ? totalPool - 1 - passo : passo;
    const index = pool ? pool[i] : i;
    if (skip && skip.has(index)) continue;
    if (total >= offset && items.length < limit) items.push(channels[index]);
    total += 1;
  }
  return { total, items };
}

/**
 * Busca por nome (sem acento, sem diferenciar maiuscula) que devolve so a
 * janela pedida.
 *
 * Antes a busca montava um array com *todos* os resultados (a aba "Séries"
 * pode ter 282 mil episodios e a busca "a" casa com boa parte deles): o
 * servidor alocava cientos de MB por tecla digitada. Agora conta e coleta
 * numa unica varredura, sem array intermediario.
 *
 * @param {Set<number>|null} skip indices bloqueados (categorias bloqueadas)
 * @returns {{ total: number, items: object[] }}
 */
export function searchPage(playlist, pool, query, offset = 0, limit = 200, skip = null) {
  const needle = normalizeText(query);
  const channels = playlist.channels;
  const totalPool = pool ? pool.length : channels.length;
  const items = [];
  let total = 0;

  for (let i = 0; i < totalPool; i += 1) {
    const indice = pool ? pool[i] : i;
    const channel = channels[indice];
    if (skip && skip.has(indice)) continue;
    if (!channel.search.includes(needle)) continue;
    if (total >= offset && items.length < limit) items.push(channel);
    total += 1;
  }
  return { total, items };
}
