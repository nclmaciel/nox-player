/**
 * Organizacao das categorias pela API do provedor (Xtream).
 *
 * A playlist M3U traz o `group-title` de cada entrada. No Xtream esse grupo
 * costuma repetir o nome da categoria, mas nao e garantido: o provedor
 * mistura canais, filmes e series no mesmo grupo, renomeia o grupo
 * ("Filmes | Netflix") e repete o mesmo show em varias categorias.
 *
 * A API do provedor expoe a taxonomia oficial, separada por tipo:
 *
 *   player_api.php?action=get_live_categories
 *   player_api.php?action=get_vod_categories
 *   player_api.php?action=get_series_categories
 *
 * Este modulo usa essa taxonomia para organizar as tres bibliotecas: cada
 * item da playlist e ligado a categoria oficial do SEU tipo (canal, filme ou
 * serie) e a navegacao passa a listar apenas as categorias que fazem
 * sentido para a aba ativa.
 *
 * A chave da categoria carrega o tipo ("live:12", "movie:44",
 * "series:7"): assim "Acao" de canais e "Acao" de filmes sao categorias
 * diferentes, sem colidir no indice.
 */
import { normalizeText } from './util.js';

/** Endpoint de categorias de cada tipo de conteudo. */
export const CATEGORY_ACTIONS = {
  live: 'get_live_categories',
  movie: 'get_vod_categories',
  series: 'get_series_categories',
};

/** Tipos de conteudo (a ordem das abas da biblioteca). */
export const CATEGORY_TYPES = ['live', 'movie', 'series'];

/**
 * Normaliza a resposta da API de categorias.
 *
 * O Xtream devolve `[{ category_id, category_name, parent_id }]`; alguns
 * provedores embrulham a lista em `{ categories: [...] }`.
 *
 * @param {unknown} raw resposta crua do provedor
 * @returns {Array<{ id: string, name: string, parent: string, order: number }>}
 */
export function normalizeCategoryList(raw) {
  const list = Array.isArray(raw) ? raw : (raw && raw.categories) || [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = item.category_id ?? item.id;
    const name = String(item.category_name ?? item.name ?? '').trim();
    // Sem id nao ha como montar a chave da categoria: o item e' inutil.
    if (id === undefined || id === null || String(id) === '') continue;
    if (!name) continue;
    out.push({
      id: String(id),
      name,
      parent: String(item.parent_id ?? 0),
      // A ordem do provedor e' a ordem em que ele lista as categorias: ela
      // e' preservada na navegacao.
      order: out.length,
    });
  }
  return out;
}

/**
 * Nota de quanto o nome de um grupo da playlist casa com uma categoria.
 * 100 = igual; 80 = o grupo comeca pelo nome; 70 = o nome comeca pelo grupo;
 * 50/40 = um contem o outro; 0 = nao casa.
 */
function matchScore(target, label) {
  if (!target || !label) return 0;
  if (label === target) return 100;
  if (target.startsWith(label)) return 80;
  if (label.startsWith(target)) return 70;
  if (label.length >= 3 && target.includes(label)) return 50;
  if (target.length >= 3 && label.includes(target)) return 40;
  return 0;
}

/**
 * Casa o nome de um grupo da playlist com a categoria oficial.
 *
 * A busca e' tolerante (o grupo da M3U vem decorado: "Filmes | Netflix"),
 * mas devolve sempre a melhor candidata — e nao a primeira que parece.
 *
 * @param {Array<{ id: string, name: string }>} cats categorias da API
 * @param {string} name nome do grupo (rotulo curto ou texto completo)
 * @param {number} [minScore=50] corte da aceitacao
 * @returns {object|null} a categoria que casa
 */
export function matchCategory(cats, name, minScore = 50) {
  const target = normalizeText(name);
  if (!target || !Array.isArray(cats) || !cats.length) return null;
  let best = null;
  let bestScore = 0;
  for (const cat of cats) {
    const label = normalizeText(cat && cat.name);
    if (!label) continue;
    const score = matchScore(target, label);
    if (score > bestScore) {
      bestScore = score;
      best = cat;
    }
  }
  return bestScore >= minScore ? best : null;
}

/** Tipo de conteudo de uma chave de categoria ("live:12" -> "live"). */
export function categoryKeyType(key) {
  const prefix = String(key || '').split(':')[0];
  return CATEGORY_TYPES.includes(prefix) ? prefix : null;
}

/** De onde veio a categoria: da API do provedor ou do grupo da playlist. */
function sourceOf(list) {
  if (!list.length) return 'playlist';
  const daApi = list.filter((cat) => cat.source === 'xtream').length;
  if (daApi === list.length) return 'xtream';
  if (!daApi) return 'playlist';
  return 'mixed';
}

/**
 * Ordena as categorias: as da API mantem a ordem do provedor e a hierarquia
 * (a categoria-pai vem antes das filhas); as que vieram da playlist (sem
 * categoria oficial) ficam em ordem alfabetica no fim.
 */
function sortCategories(list) {
  const daApi = list.filter((cat) => cat.source === 'xtream');
  const daPlaylist = list.filter((cat) => cat.source !== 'xtream');
  daPlaylist.sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  // As categorias do provedor ficam na ordem em que ele as devolveu.
  daApi.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const byId = new Map(daApi.map((cat) => [cat.id, cat]));
  const roots = [];
  const children = new Map();
  for (const cat of daApi) {
    const parent = cat.parent && cat.parent !== '0' ? byId.get(cat.parent) : null;
    if (parent) {
      if (!children.has(parent.id)) children.set(parent.id, []);
      children.get(parent.id).push(cat);
    } else {
      roots.push(cat);
    }
  }

  const ordered = [];
  const visitados = new Set();
  const visit = (cat, depth) => {
    // Marca antes de descer: categoria em ciclo (pai apontando para si)
    // nao pode entrar de novo nem estourar a pilha.
    if (visitados.has(cat)) return;
    visitados.add(cat);
    cat.depth = depth;
    ordered.push(cat);
    for (const child of children.get(cat.id) || []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // Categoria em ciclo (pai apontando para si) nao pode sumir da lista.
  for (const cat of daApi) visit(cat, 0);
  return ordered.concat(daPlaylist);
}

/**
 * Organiza a playlist pelas categorias oficiais do provedor.
 *
 * Sem API (playlist que nao e Xtream, provedor fora do ar ou credenciais
 * ausentes) cada grupo da M3U vira uma categoria da aba correspondente: o
 * comportamento anterior, so que com as categorias separadas por tipo.
 *
 * @param {object} playlist indice devolvido por parseM3U
 * @param {object|null} apiCategories { live: [], movie: [], series: [] }
 * @returns {object} o mesmo playlist, com o indice de categorias pronto
 */
export function organizeCategories(playlist, apiCategories = null) {
  const groups = playlist.groups || [];
  const channels = playlist.channels || [];

  // grupo da M3U -> chave da categoria, por tipo de conteudo.
  const groupToKey = { live: new Map(), movie: new Map(), series: new Map() };
  // grupo da M3U -> rotulo oficial, por tipo (a lista mostra a categoria real).
  const groupLabels = { live: new Map(), movie: new Map(), series: new Map() };
  // Metadados de cada categoria, por chave.
  const metaByKey = new Map();

  for (const type of CATEGORY_TYPES) {
    const raw = (apiCategories && Array.isArray(apiCategories[type])) ? apiCategories[type] : [];
    // A ordem do provedor e' preservada (a hierarquia tambem depende dela).
    const cats = raw.map((cat, index) => ({
      id: String((cat && cat.id) ?? ''),
      name: String((cat && cat.name) ?? '').trim(),
      parent: String((cat && cat.parent) ?? '0'),
      order: Number.isFinite(cat && cat.order) ? cat.order : index,
    })).filter((cat) => cat.id && cat.name);
    for (const group of groups) {
      const count = (group.types && group.types[type]) || 0;
      if (!count) continue;
      // O rotulo curto ("Netflix") casa melhor que o grupo inteiro
      // ("Series | Netflix"), mas os dois sao tentados.
      const match = matchCategory(cats, group.label) || matchCategory(cats, group.key);
      if (match) {
        const key = `${type}:${match.id}`;
        groupToKey[type].set(group.key, key);
        groupLabels[type].set(group.key, match.name);
        if (!metaByKey.has(key)) {
          metaByKey.set(key, {
            key,
            id: match.id,
            label: match.name,
            parent: match.parent || '0',
            order: match.order ?? 0,
            type,
            source: 'xtream',
          });
        }
      } else {
        // Sem categoria oficial: o proprio grupo da playlist vira a categoria,
        // para nenhum item sumir da navegacao.
        const key = `${type}:m3u:${group.key}`;
        groupToKey[type].set(group.key, key);
        groupLabels[type].set(group.key, group.label);
        if (!metaByKey.has(key)) {
          metaByKey.set(key, {
            key,
            id: '',
            label: group.label,
            parent: '0',
            type,
            source: 'playlist',
          });
        }
      }
    }
  }

  // Indice por categoria: cada chave so guarda itens do seu tipo.
  const categoryIndex = new Map();
  for (let i = 0; i < channels.length; i += 1) {
    const channel = channels[i];
    const map = groupToKey[channel.type];
    const key = map ? map.get(channel.group) : null;
    if (!key) continue;
    // Guarda a categoria dona do item: filtrar por categoria bloqueada nas
    // rotas de favoritos/historicos fica O(1) por item.
    channel.categoryKey = key;
    let bucket = categoryIndex.get(key);
    if (!bucket) {
      bucket = [];
      categoryIndex.set(key, bucket);
    }
    bucket.push(i);
  }

  // Series: um cartao por show. O mesmo show aparece em varios grupos da
  // playlist; dentro da categoria oficial ele vira um cartao so.
  const baseByIndex = new Map();
  for (const [chave, index] of playlist.seriesByKey || new Map()) {
    // A chave e' "grupo|nome": o grupo pode ter '|' (ex.: "Series | Netflix"),
    // entao o separador procurado e' o ultimo.
    const sep = chave.lastIndexOf('|');
    baseByIndex.set(index, sep === -1 ? chave : chave.slice(sep + 1));
  }
  const seriesByCategory = new Map();
  const seenByCategory = new Map();
  for (const index of playlist.seriesAll || []) {
    const channel = channels[index];
    if (!channel) continue;
    const key = groupToKey.series.get(channel.group);
    if (!key) continue;
    let seen = seenByCategory.get(key);
    if (!seen) {
      seen = new Set();
      seenByCategory.set(key, seen);
    }
    const base = baseByIndex.get(index) || channel.search;
    if (seen.has(base)) continue;
    seen.add(base);
    let bucket = seriesByCategory.get(key);
    if (!bucket) {
      bucket = [];
      seriesByCategory.set(key, bucket);
    }
    bucket.push(index);
  }

  // Taxonomia por tipo, com os contadores reais.
  const categories = { live: [], movie: [], series: [] };
  for (const [key, meta] of metaByKey) {
    const items = categoryIndex.get(key) || [];
    const count = meta.type === 'series'
      ? (seriesByCategory.get(key) || []).length
      : items.length;
    categories[meta.type].push({ ...meta, count });
  }
  for (const type of CATEGORY_TYPES) {
    categories[type] = sortCategories(categories[type]);
  }

  playlist.categories = categories;
  playlist.categoryIndex = categoryIndex;
  playlist.seriesByCategory = seriesByCategory;
  playlist.categoryLabels = groupLabels;
  playlist.categoriesSource = {
    live: sourceOf(categories.live),
    movie: sourceOf(categories.movie),
    series: sourceOf(categories.series),
  };
  return playlist;
}
