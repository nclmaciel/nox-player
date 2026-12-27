import { api } from './api.js';
import { StreamPlayer } from './player.js';
import { seasonFromProgress } from './season.js';
import {
  PROGRESS_MIN,
  PROGRESS_FIM,
  PROGRESS_MAX,
  PROGRESS_INTERVAL,
  readProgress,
  mesmoTitulo,
  mergeProgressEntry,
  forgetEpisodeProgress,
  findProgressEntry,
  episodeProgressOf,
} from './progress.js';
import {
  cleanVodTitle,
  tituloExibido,
  chaveTitulo,
  anoDoTitulo,
  chaveBaseTitulo,
  dedupePorTitulo,
} from './titulo.js';
// Uma unica implementacao do hash djb2 no projeto (a anterior vivia aqui e ja
// existia igual em public/lib/util.js — tres copias da mesma formula).
import { hashId } from '../lib/util.js';
import { thumbImage } from '../lib/vod.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* ------------------------------------------------------------------ */
/* ultima linha de defesa: erro que escapou de todo o resto            */
/* ------------------------------------------------------------------ */
//
// Sem isto, uma excecao dentro de um callback de evento (ou uma promise
// rejeitada sem catch) desaparecia no console: a tela simplesmente parava de
// responder, sem o usuario saber o que tinha acontecido. Agora todo erro
// inesperado vira um aviso vermelho — o mesmo lugar dos outros erros.
window.addEventListener('error', (event) => {
  // Erro de rede de um <img> (capa que nao existe) nao e' falha do app: o
  // proprio elemento trata com o placeholder.
  if (event && event.target && event.target !== window && event.target.tagName === 'IMG') return;
  // O ResizeObserver avisa quando um callback muda o layout no mesmo quadro.
  // E' um aviso benigno do proprio navegador (e nao uma falha do app) e nao
  // pode virar toast de erro.
  if (/ResizeObserver loop/i.test(String(event.message || ''))) return;
  console.error('[erro inesperado]', event.error || event.message);
  toast('Algo deu errado no player. Se continuar, recarregue a pagina.', 'error');
});

window.addEventListener('unhandledrejection', (event) => {
  const motivo = event && event.reason ? (event.reason.message || String(event.reason)) : 'desconhecido';
  console.error('[promessa rejeitada]', event && event.reason);
  // Falha de rede do provedor ja tem tratamento proprio em cada fluxo: nao
  // duplicar o aviso para o usuario.
  if (/Failed to fetch|NetworkError|ERR_|abortado/i.test(motivo)) return;
  toast('Nao foi possivel concluir a ultima acao. Tente novamente.', 'error');
});

/* ------------------------------------------------------------------ */
/* escopo dos favoritos                                                */
/* ------------------------------------------------------------------ */
//
// Os ids de canal sao o hash da URL do stream: dois provedores diferentes
// nunca geram o mesmo id. Guardar os favoritos numa lista unica, porem,
// misturava as listas ao trocar de provedor (o contador mostrava itens que
// nao existiam mais na playlist atual). Cada playlist tem agora o seu
// proprio conjunto, identified por um hash da URL da playlist.

/** Hash curto da URL da playlist (escopo dos favoritos). */
function playlistScope(url) {
  return hashId(url || '');
}

function favoritesKey(scope) {
  return `iptv:favorites:${scope}`;
}

/** Chave do progresso de VOD ("Continue Assistindo") de uma playlist. */
function progressKey(scope) {
  return `iptv:progress:${scope}`;
}

/**
 * Chave do historico de titulos assistidos de uma playlist.
 *
 * Diferente do progresso, este historico guarda tambem os titulos que o
 * usuario terminou.
 */
function watchedKey(scope) {
  return `iptv:watched:${scope}`;
}

/** Chave do historico de canais vistos ("Visto Recentemente") de uma playlist. */
function recentKey(scope) {
  return `iptv:recent:${scope}`;
}

/**
 * Chave das categorias bloqueadas pela pagina de Configuracoes.
 *
 * As categorias sao do provedor (as chaves "live:12", "movie:44"... so fazem
 * sentido na playlist que as gerou): a preferencia acompanha a playlist, como
 * favoritos e historico.
 */
function blockedCategoriesKey(scope) {
  return `iptv:blockedCategories:${scope}`;
}

/**
 * Apaga do navegador tudo o que pertence a uma playlist removida: favoritos,
 * progresso, historicos, categorias bloqueadas, marca de recarga diaria e o
 * ultimo canal assistido. O cache do servidor e' limpo a parte (por URL).
 */
function limparCacheLocalPlaylist(url) {
  const scope = playlistScope(url);
  for (const chave of [
    favoritesKey(scope),
    progressKey(scope),
    watchedKey(scope),
    recentKey(scope),
    blockedCategoriesKey(scope),
    // Lista antiga de "ocultar categorias": nao vale mais.
    `iptv:hiddenCategories:${scope}`,
  ]) removeStored(chave);

  const mapa = readStored(STORE.playlistAtualizada, null);
  if (mapa && typeof mapa === 'object' && Object.hasOwn(mapa, scope)) {
    const copia = { ...mapa };
    delete copia[scope];
    writeStored(STORE.playlistAtualizada, copia);
  }
  removeStored(STORE.lastChannel);
}

/**
 * Migra os favoritos antigos (salvos sem escopo) para a playlist atual.
 * Sem isso, trocar de provedor "perdia" a lista de favoritos.
 */
function migrateLegacyFavorites(url) {
  const legacy = readStored(STORE.favorites, null);
  if (!Array.isArray(legacy)) return;
  if (!url) return; // ainda nao ha playlist: migra quando ela aparecer
  const key = favoritesKey(playlistScope(url));
  if (readStored(key, null) === null) writeStored(key, legacy);
  removeStored(STORE.favorites);
}

const STORE = {
  playlist: 'iptv:playlistUrl',
  epg: 'iptv:epgUrl',
  // Lista de playlists M3U guardadas no navegador (o card "Playlists" das
  // Configuracoes).
  // Cada entrada e { id, name, url, epgUrl? }.
  playlists: 'iptv:playlists',
  favorites: 'iptv:favorites', // legado (favoritos sem escopo de playlist)
  lastChannel: 'iptv:lastChannel',
  volume: 'iptv:volume',
  muted: 'iptv:muted',
  restore: 'iptv:restoreBehavior',
  // Ordem das categorias da aba Canais ("padrao", "az" ou "za").
  channelSort: 'iptv:channelSort',
  // Data da ultima carga FRESCA da playlist, por playlist (escopo curto).
  // Usada para recarregar uma vez por dia na abertura do app.
  playlistAtualizada: 'iptv:playlistAtualizada',
};

const PAGE_SIZE = 200;

/* "Visto Recentemente": quantos canais ficam guardados por playlist (ids, do
   mais recente para o mais antigo). */
const RECENT_MAX = 40;

/* Historico de titulos assistidos (inclui os terminados): quantos ficam
   guardados por playlist, do mais recente para o mais antigo. */
const WATCHED_MAX = 200;

/** Rotulos e textos por biblioteca (tipo de conteudo). */
const KINDS = {
  live: { label: 'Canais', total: 'canais', empty: 'Nenhum canal encontrado.', badge: 'AO VIVO' },
  movie: { label: 'Filmes', total: 'filmes', empty: 'Nenhum filme encontrado.', badge: 'FILME' },
  series: { label: 'Séries', total: 'episódios', empty: 'Nenhum episódio encontrado.', badge: 'SÉRIE' },
};

const timeFmt = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });

const els = {
  liveStatus: $('#live-status'),
  libTabs: $$('.lib-tab'),
  groups: $('#groups'),
  search: $('#search'),
  channels: $('#channels'),
  catalog: $('#catalog'),
  tabView: $('#view-channels'),
  stage: $('#stage'),
  stageBar: $('#stage-bar'),
  backCatalog: $('#back-catalog'),
  empty: $('#empty'),
  emptyText: $('#empty-texto'),
  video: $('#video'),
  videoWrap: $('.video-wrap'),
  overlay: $('#video-overlay'),
  overlayText: $('#overlay-text'),
  pausePlay: $('#video-pause-play'),
  playerControls: $('#player-controls'),
  ctlPlay: $('#ctl-play'),
  ctlTempo: $('#ctl-tempo'),
  ctlSeek: $('#ctl-seek'),
  ctlMute: $('#ctl-mute'),
  ctlVolume: $('#ctl-volume'),
  ctlFullscreen: $('#ctl-fullscreen'),
  nowLogo: $('#now-logo'),
  nowLiveDot: $('#now-live-dot'),
  nowTitle: $('#now-title'),
  nowGroup: $('#now-group'),
  nowStatus: $('#now-status'),
  listHeadTitle: $('#list-head-title'),
  epgNow: $('#epg-now'),
  epgList: $('#epg-list'),
  // tela inicial (a marca no alto da coluna e a validade da playlist no
  // rodape)
  home: $('#home'),
  homeColuna: $('#home-coluna'),
  homeConta: $('#home-conta'),
  homeVersao: $('#home-versao'),
  homeSecoes: $('#home-secoes'),
  homeFaixas: $('#home-faixas'),
  mainUi: $('#main-ui'),
  // cabecalho do app (presente na tela inicial, na biblioteca e na busca)
  topbar: $('#app-topbar'),
  topbarLupa: $('#topbar-lupa'),
  topbarNav: $('#topbar-nav'),
  topbarCenter: $('.topbar-center'),
  navPilula: $('#nav-pilula'),
  searchField: $('#search-field'),
  backHome: $('#back-home'),
  // o botao "Ajustes" da barra (a direita de "Series"): abre as Configuracoes
  topbarSettings: $('#topbar-settings'),
  // pagina de configuracoes
  mainLayout: $('#main-layout'),
  settingsPage: $('#page-settings'),
  // playlists (varios provedores M3U), dentro das Configuracoes
  playlistsList: $('#playlists-list'),
  playlistsAdd: $('#playlists-add'),
  playlistsForm: $('#playlists-form'),
  playlistsTipoM3u: $('#playlists-tipo-m3u'),
  playlistsTipoXtream: $('#playlists-tipo-xtream'),
  playlistsCampoUrl: $('#playlists-campo-url'),
  playlistsCamposXtream: $('#playlists-campos-xtream'),
  playlistsName: $('#playlists-name'),
  playlistsUrl: $('#playlists-url'),
  playlistsServidor: $('#playlists-servidor'),
  playlistsUsuario: $('#playlists-usuario'),
  playlistsSenha: $('#playlists-senha'),
  playlistsEpg: $('#playlists-epg'),
  playlistsCancel: $('#playlists-cancel'),

  // validade da playlist em uso (Configuracoes)
  // listas do app (configuracoes): "Visto Recentemente" e "Continue Assistindo"
  listasInfo: $('#listas-info'),
  limparCanais: $('#limpar-canais'),
  limparFilmes: $('#limpar-filmes'),
  limparSeries: $('#limpar-series'),
  // categorias bloqueadas (configuracoes)
  bloquearLive: $('#bloquear-live'),
  bloquearMovie: $('#bloquear-movie'),
  bloquearSeries: $('#bloquear-series'),
  bloqueadasLive: $('#bloqueadas-live'),
  bloqueadasMovie: $('#bloqueadas-movie'),
  bloqueadasSeries: $('#bloqueadas-series'),
  ordemCanais: $('#ordem-canais'),
  // dialogo "Gerenciar categorias"
  catsModal: $('#cats-modal'),
  catsTitulo: $('#cats-titulo'),
  catsDesc: $('#cats-desc'),
  catsList: $('#cats-list'),
  catsAll: $('#cats-all'),
  catsConfirm: $('#cats-confirm'),
  catsCancel: $('#cats-cancel'),
  // controle dos pais (PIN das categorias bloqueadas)
  parentalForm: $('#parental-form'),
  parentalInfo: $('#parental-info'),
  pinAtual: $('#pin-atual'),
  pinNovo: $('#pin-novo'),
  pinConfirma: $('#pin-confirma'),
  // dialogo do PIN
  pinModal: $('#pin-modal'),
  pinTitulo: $('#pin-titulo'),
  pinMensagem: $('#pin-mensagem'),
  pinInput: $('#pin-input'),
  pinError: $('#pin-error'),
  pinConfirm: $('#pin-confirm'),
  pinCancel: $('#pin-cancel'),
  // dialogo de confirmacao (acoes destrutivas, ex.: limpar historico)
  confirmModal: $('#confirm-modal'),
  confirmTitulo: $('#confirm-titulo'),
  confirmDesc: $('#confirm-desc'),
  confirmOk: $('#confirm-ok'),
  confirmCancel: $('#confirm-cancel'),
  // pagina de busca (canais, filmes e series: o campo de busca e' o da barra
  // do topo)
  searchPage: $('#page-search'),
  searchBody: $('#vod-results'),
  vodHint: $('#vod-hint'),
  vodEmpty: $('#vod-empty'),
  vodLoading: $('#vod-loading'),
  vodChannelsSection: $('#vod-channels-section'),
  vodMoviesSection: $('#vod-movies-section'),
  vodSeriesSection: $('#vod-series-section'),
  vodChannels: $('#vod-channels'),
  vodMovies: $('#vod-movies'),
  vodSeries: $('#vod-series'),
  vodChannelsCount: $('#vod-channels-count'),
  vodMoviesCount: $('#vod-movies-count'),
  vodSeriesCount: $('#vod-series-count'),

  // pagina de detalhes de VOD (filme/serie)
  vodDetail: $('#vod-detail'),
  vdBack: $('#vd-back'),
  vdBackdrop: $('#vd-backdrop'),
  vdWatch: $('#vd-watch'),
  vdTrailer: $('#vd-trailer'),
  vdFav: $('#vd-fav'),
  vdKicker: $('#vd-kicker'),
  vdTitle: $('#vd-title'),
  vdStars: $('#vd-stars'),
  vdDuration: $('#vd-duration'),
  vdPlot: $('#vd-plot'),
  vdCast: $('#vd-cast'),
  vdEpisodesSection: $('#vd-episodes-section'),
  vdSeasonPicker: $('#vd-season-picker'),
  vdSeasons: $('#vd-seasons'),
  vdEpisodes: $('#vd-episodes'),
  vdError: $('#vd-error'),
};

// Escopo corrente dos favoritos (a playlist carregada).
let favoritesScope = playlistScope(readStored(STORE.playlist, ''));
migrateLegacyFavorites(readStored(STORE.playlist, ''));

// Escopo corrente do progresso ("Continue Assistindo"): cada playlist tem a
// sua propria lista de filmes/series comecados e nao terminados.
let progressScope = playlistScope(readStored(STORE.playlist, ''));

// Escopo corrente do historico de titulos assistidos (inclui os terminados).
let watchedScope = playlistScope(readStored(STORE.playlist, ''));

// Escopo corrente do historico ("Visto Recentemente"): cada playlist tem a
// sua propria lista de canais vistos.
let recentScope = playlistScope(readStored(STORE.playlist, ''));

const state = {
  groups: [],
  // Categorias por tipo de conteudo, organizadas pela API do provedor
  // (Xtream): a aba "Canais" ve as de live, "Filmes" as de vod e "Series"
  // as de series — cada uma ja com a sua contagem.
  categories: { live: [], movie: [], series: [] },
  categoriesSource: { live: 'playlist', movie: 'playlist', series: 'playlist' },
  total: 0,
  typeCounts: { live: 0, movie: 0, series: 0 },
  // Quantas SERIES existem (um cartao por show, nao por episodio): e' o
  // tamanho do catalogo de Series (a contagem de `typeCounts.series` e' de
  // episodios).
  seriesTotal: 0,
  kind: 'live', // biblioteca ativa: canais ao vivo, filmes ou séries
  group: null, // categoria escolhida (null = nenhuma: a aba abre vazia)
  query: '',
  favorites: new Set(readStored(favoritesKey(favoritesScope), [])),
  favoriteKinds: new Map(), // id -> tipo ('live'|'movie'|'series')
  favoritesOnly: false,
  // Historico de canais vistos ("Visto Recentemente"): ids guardados por
  // playlist, do mais recente para o mais antigo.
  recent: readRecent(recentScope),
  recentOnly: false,
  // Progresso do VOD ("Continue Assistindo"): um titulo por entrada (filme
  // ou serie), comecados e nao terminados, guardados no navegador por
  // playlist.
  progress: readProgress(readStored(progressKey(progressScope), [])),
  // Historico de titulos assistidos (inclui os terminados): base das
  // recomendacoes da tela inicial.
  watched: readWatched(watchedScope),
  // IDs confirmados pelo servidor como seguros para os historicos: o
  // conteudo de categorias bloqueadas nao aparece neles.
  historySafe: { recent: new Set(), progress: new Set() },
  // Categoria bloqueada aberta com o PIN (ou null). Ao sair dela a chave e'
  // apagada e o PIN volta a ser exigido.
  categoriaDesbloqueada: null,
  continueOnly: false,
  vodDetail: { aberto: false, id: '', canal: null, dados: null, carregando: false, erro: '', temporada: '', daBusca: false },
  // Item que originou o playback de VOD (o cartao do catalogo): o "voltar"
  // do player devolve para a pagina de detalhes dele.
  vodContexto: null,
  // O detalhe veio de um resultado da pesquisa? Nesse caso, seu botao de
  // voltar devolve para a pagina de pesquisa (e nao para o catalogo).
  vodContextoDaBusca: false,
  current: null,
  currentId: null,
  offset: 0,
  totalMatches: 0,
  loading: false,
  epgLoaded: false,
  nowMap: new Map(),
};

/* ------------------------------------------------------------------ */
/* utilidades                                                          */
/* ------------------------------------------------------------------ */

function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = JSON.parse(raw);
    // Um "null" gravado antes nao vale como valor: volta ao padrao.
    return value === null || value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

let avisoStorageDado = false;

/**
 * Grava um valor no localStorage.
 *
 * Cota cheia ou modo privado nao podem passar em silencio: o usuario perde
 * favoritos/progresso sem entender por que. O aviso sai uma unica vez (a cada
 * gravacao repetiria o toast durante o playback).
 *
 * @returns {boolean} true quando gravou
 */
function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    if (!avisoStorageDado) {
      avisoStorageDado = true;
      console.warn('[storage] nao foi possivel gravar', key, error);
      try {
        toast('Não foi possível salvar no armazenamento local (cota cheia ou modo privado).', 'error');
      } catch { /* ainda no boot */ }
    }
    return false;
  }
}

/** Apaga a chave do storage ("Esquecer ..."): nao deixa "null" gravado. */
function removeStored(key) {
  try {
    localStorage.removeItem(key);
  } catch { /* modo privado */ }
}

/**
 * Categorias bloqueadas nas Configuracoes, por biblioteca.
 *
 * O storage guarda `{ live: [chaves], movie: [...], series: [...] }` no
 * escopo da playlist atual. Chaves de categorias que nao existem mais sao
 * ignoradas na leitura (o provedor pode mudar a taxonomia).
 *
 * @returns {{live: string[], movie: string[], series: string[]}}
 */
function readBlockedCategories() {
  const raw = readStored(blockedCategoriesKey(favoritesScope), {});
  const out = { live: [], movie: [], series: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const kind of Object.keys(KINDS)) {
    out[kind] = Array.isArray(raw[kind]) ? raw[kind].map(String) : [];
  }
  return out;
}

/**
 * Grava as categorias bloqueadas da playlist atual.
 *
 * @param {{live: string[], movie: string[], series: string[]}} mapa chaves bloqueadas por tipo
 */
function writeBlockedCategories(mapa) {
  const out = { live: [], movie: [], series: [] };
  for (const kind of Object.keys(KINDS)) {
    const chaves = Array.isArray(mapa[kind]) ? mapa[kind].map(String) : [];
    // So guarda chaves que a playlist ainda tem: sem isso, trocar de
    // provedor deixaria uma lista de chaves velhas crescendo no storage.
    const validas = new Set((state.categories[kind] || []).map((cat) => cat.key));
    out[kind] = chaves.filter((chave) => validas.has(chave));
  }
  writeStored(blockedCategoriesKey(favoritesScope), out);
}

/**
 * A categoria pede o PIN do controle dos pais?
 *
 * @param {string} kind biblioteca (live, movie, series)
 * @param {string} key chave da categoria
 * @returns {boolean}
 */
function categoriaBloqueada(kind, key) {
  if (!key) return false;
  return (readBlockedCategories()[kind] || []).includes(key);
}

/** Todas as chaves bloqueadas de todas as bibliotecas (favoritos/historicos). */
function chavesBloqueadasTodas() {
  const mapa = readBlockedCategories();
  return Object.keys(KINDS).flatMap((kind) => mapa[kind] || []);
}

/** Guarda no servidor que nenhuma categoria bloqueada esta liberada. */
function trancarCategoriaBloqueada() {
  state.categoriaDesbloqueada = null;
  api.setParentalPin('');
}

/** Ordem escolhida para as categorias da aba Canais. */
function channelSortOrder() {
  const valor = readStored(STORE.channelSort, 'padrao');
  return valor === 'az' || valor === 'za' ? valor : 'padrao';
}

/**
 * Categorias de uma biblioteca na ordem exibida no painel.
 *
 * Todas continuam visiveis: as bloqueadas aparecem com cadeado. Na aba
 * Canais a lista segue a classificacao escolhida (padrao do provedor, A-Z
 * ou Z-A); nas outras abas a ordem e' sempre a do provedor.
 *
 * @param {string} [kind] biblioteca (live, movie, series)
 * @returns {object[]} categorias na ordem do painel
 */
function visibleCategories(kind = state.kind) {
  const lista = [...(state.categories[kind] || [])];
  if (kind !== 'live') return lista;
  const ordem = channelSortOrder();
  if (ordem === 'padrao') return lista;
  const sinal = ordem === 'az' ? 1 : -1;
  return lista.sort((a, b) => sinal * a.label.localeCompare(b.label, 'pt-BR', { sensitivity: 'base' }));
}

/**
 * Troca o escopo dos favoritos quando a playlist muda.
 *
 * Cada playlist tem a sua propria lista: trocar de provedor nao mistura os
 * favoritos e o contador reflete os itens da playlist atual.
 */
function applyFavoritesScope(url) {
  migrateLegacyFavorites(url);
  const scope = playlistScope(url);
  if (scope === favoritesScope) {
    // Mesma playlist: os ids sao os mesmos, mas os tipos precisam ser
    // buscados de novo na reabertura do app — sem a busca o grupo
    // "Favoritos" ficaria com contagem zero.
    refreshFavoriteKinds();
    return;
  }
  favoritesScope = scope;
  state.favorites = new Set(readStored(favoritesKey(scope), []));
  refreshFavoriteStars();
  // Os tipos dos favoritos vem do servidor: sem isso o grupo "Favoritos"
  // apareceria com contagem zero.
  refreshFavoriteKinds();
}

/**
 * Estrela de favorito: o mesmo icone SVG em todo o app (lista de canais,
 * busca, catalogo, painel do canal e pagina de detalhes). Vazada no repouso,
 * preenchida quando o item esta favoritado — quem decide e a classe/atributo
 * do proprio botao (`.on`, `aria-pressed="true"`), no CSS.
 */
function starIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('star-icon');
  const path = document.createElementNS(ns, 'path');
  // O peso visual da estrela fica abaixo do centro do viewBox (duas pontas
  // embaixo contra uma em cima). O desenho sobe 0,9 unidade para a massa
  // visual ficar em y=12, centralizada opticamente no botao.
  path.setAttribute('d', 'M12 2.5l2.29 6.34 6.75.22-5.33 4.15 1.87 6.48L12 15.9l-5.58 3.79 1.87-6.48-5.33-4.15 6.75-.22z');
  svg.appendChild(path);
  return svg;
}

/** Repinta as estrelas dos itens visiveis e o contador de Configurações. */
function refreshFavoriteStars() {
  for (const row of els.channels.children) {
    const fav = row.querySelector('.fav');
    if (!fav) continue;
    const isFav = state.favorites.has(row.dataset.id);
    fav.classList.toggle('on', isFav);
  }
}

/**
 * Quantos favoritos existem de um tipo (contador do grupo "Favoritos").
 *
 * A contagem passa pelo conjunto de favoritos (a fonte da verdade): o mapa de
 * tipos e preenchido pelo servidor e pode sobrar com ids que a playlist nao
 * tem mais. Sem esse cuidado o painel anunciava "3 favoritos" e o filtro
 * mostrava a lista vazia — o contador e a lista precisam concordar.
 */
function countFavoritesOfKind(kind) {
  let total = 0;
  for (const id of state.favorites) {
    if (state.favoriteKinds.get(id) === kind) total += 1;
  }
  return total;
}

/**
 * Descobre o tipo de cada favorito.
 *
 * O storage guarda apenas os ids; o tipo (canal/filme/serie) vem do servidor.
 * O pedido acontece uma vez por troca de playlist — nao a cada repintada da
 * lista de categorias.
 */
async function refreshFavoriteKinds() {
  const escopo = favoritesScope;
  const ids = [...state.favorites];
  let resposta = null;
  if (ids.length) {
    try {
      resposta = await api.favorites(ids, chavesBloqueadasTodas());
    } catch { /* sem playlist no servidor: mantem o mapa anterior */ }
  }
  if (escopo !== favoritesScope) return;
  // Troca o mapa so no fim: limpar antes zerava o badge "Favoritos" durante
  // a rede (piscada de 0 a cada abertura). Os ids que nao vieram (de
  // categorias bloqueadas, itens que sairam da playlist) simplesmente nao
  // sao contados, porque a contagem passa por state.favorites.
  if (!resposta) {
    if (!ids.length) state.favoriteKinds = new Map();
  } else {
    const mapa = new Map();
    for (const item of resposta.items || []) mapa.set(item.id, item.type);
    state.favoriteKinds = mapa;
  }
  renderGroups();
}

/**
 * Favoritos de um tipo, com os dados (a categoria "Favoritos" da Biblioteca).
 *
 * @param {string} kind biblioteca ativa
 * @returns {Promise<Array>} itens do tipo, na ordem em que foram favoritados
 */
async function favoritosDoKind(kind) {
  const ids = [...state.favorites];
  if (!ids.length) return [];
  const response = await api.favorites(ids, chavesBloqueadasTodas());
  return (response.items || []).filter((item) => item.type === kind);
}

/* ------------------------------------------------------------------ */
/* continue assistindo (progresso do VOD)                              */
/* ------------------------------------------------------------------ */
//
// A categoria "Continue Assistindo" junta os filmes e series que o usuario
// comecou e nao terminou. O progresso fica no navegador (localStorage), com
// um registro por playlist: trocar de provedor nao mistura as listas.
//
// A lista e de TITULOS: um filme e uma entrada, uma serie e UMA entrada —
// comecar outro episodio atualiza a entrada da serie em vez de duplicar o
// cartao (ver progress.js, onde vive o registro).
//
// Regras:
//  - so entra na lista o que passou de PROGRESS_MIN segundos;
//  - perto do fim (menos de PROGRESS_FIM segundos) o item sai da lista;
//  - a lista guarda no maximo PROGRESS_MAX itens, do mais recente para o
//    mais antigo.

/** Grava a lista de progresso no storage da playlist atual. */
function saveProgress() {
  writeStored(progressKey(progressScope), state.progress.slice(0, PROGRESS_MAX));
}

/** Troca o escopo do progresso quando a playlist muda. */
function applyProgressScope(url) {
  const scope = playlistScope(url);
  if (scope === progressScope) return;
  progressScope = scope;
  state.progress = readProgress(readStored(progressKey(scope), []));
  // Os ids do novo escopo ainda nao foram validados pelo servidor.
  state.historySafe.progress.clear();
  refreshContinueCount();
}

/* ------------------------------------------------------------------ */
/* historico de titulos assistidos (base das recomendacoes)            */
/* ------------------------------------------------------------------ */
//
// O progresso acima esquece o titulo quando ele termina. As recomendacoes,
// porem, precisam saber TUDO o que o usuario ja assistiu (inclusive o que
// terminou) para escolher as categorias. Por isso este historico separado,
// tambem por playlist: um registro por titulo, do mais recente para o mais
// antigo, limitado a WATCHED_MAX.

/**
 * Le o historico de titulos assistidos do storage.
 *
 * @param {string} scope escopo da playlist
 * @returns {Array} registros { id, name, type, updatedAt }
 */
function readWatched(scope) {
  const raw = readStored(watchedKey(scope), []);
  if (!Array.isArray(raw)) return [];
  const lista = [];
  const vistos = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '');
    const name = String(item.name || '');
    const type = item.type === 'series' ? 'series' : item.type === 'movie' ? 'movie' : '';
    if (!id || !name || !type) continue;
    const chave = chaveTitulo(name);
    if (!chave || vistos.has(chave)) continue;
    vistos.add(chave);
    lista.push({ id, name, type, updatedAt: Number(item.updatedAt) || 0 });
  }
  return lista.slice(0, WATCHED_MAX);
}

/** Grava o historico de titulos assistidos da playlist atual. */
function saveWatched() {
  writeStored(watchedKey(watchedScope), state.watched.slice(0, WATCHED_MAX));
}

/** Troca o escopo do historico assistido quando a playlist muda. */
function applyWatchedScope(url) {
  const scope = playlistScope(url);
  if (scope === watchedScope) return;
  watchedScope = scope;
  state.watched = readWatched(scope);
}

/**
 * Guarda um titulo assistido (inclusive quando termina) e o move para o topo.
 *
 * Um titulo repetido nao duplica: a entrada antiga (de qualquer versao, com
 * ou sem acento/tag) e' trocada pela nova.
 *
 * @param {object} entry registro de progresso (ou com id/name/type)
 * @returns {boolean} true quando o historico mudou
 */
function recordWatched(entry) {
  if (!entry) return false;
  const type = entry.type === 'series' ? 'series' : entry.type === 'movie' ? 'movie' : '';
  const id = String(entry.id || '');
  const name = String(entry.name || '');
  const chave = chaveTitulo(name);
  if (!type || !id || !chave) return false;
  const primeiro = state.watched[0];
  // O caso mais comum e' o proprio titulo que esta tocando: ele ja esta no
  // topo e nao precisa ser reescrito a cada intervalo do progresso.
  if (primeiro && primeiro.id === id && chaveTitulo(primeiro.name) === chave) return false;
  const registro = { id, name, type, updatedAt: Date.now() };
  state.watched = [registro, ...state.watched.filter((item) => chaveTitulo(item.name) !== chave)];
  if (state.watched.length > WATCHED_MAX) state.watched.length = WATCHED_MAX;
  saveWatched();
  return true;
}

/**
 * Progresso guardado de uma URL (ou null se nao houver).
 *
 * Numa serie, cada episodio comecado tem a sua posicao: abrir de novo um
 * episodio que nao e o mais recente retoma do ponto dele.
 */
function findProgress(url) {
  return findProgressEntry(state.progress, url);
}

/** Quantos itens para continuar existem de um tipo (contador do painel). */
function countProgressOfKind(kind) {
  return state.progress.filter((item) => item.type === kind
    && state.historySafe.progress.has(item.id)).length;
}

/** Atualiza o contador da categoria sem repintar o painel inteiro. */
function refreshContinueCount() {
  const botao = els.groups.querySelector('button[data-key="__continue__"]');
  if (botao) {
    const count = botao.querySelector('.count');
    if (count) count.textContent = countProgressOfKind(state.kind).toLocaleString('pt-BR');
  }
  atualizarCabecalhoLista();
}

/** Atualiza so o contador do grupo "Favoritos" sem repintar o painel. */
function refreshFavoritesCount() {
  const botao = els.groups.querySelector('button[data-key="__fav__"]');
  if (botao) {
    const count = botao.querySelector('.count');
    if (count) count.textContent = countFavoritesOfKind(state.kind).toLocaleString('pt-BR');
  }
  atualizarCabecalhoLista();
}

/* ------------------------------------------------------------------ */
/* visto recentemente (historico de canais)                             */
/* ------------------------------------------------------------------ */
//
// O grupo "Visto Recentemente" (aba Canais) reune os canais que o usuario
// assistiu, do mais recente para o mais antigo.
//
// O historico fica no navegador (localStorage) e e por playlist: trocar de
// provedor nao mistura os historicos. O storage guarda so os ids — os dados
// do canal (nome, logo, categoria) saem do servidor, como nos favoritos.

/**
 * Le o historico de canais vistos do storage.
 *
 * @param {string} scope escopo da playlist
 * @returns {string[]} ids, do mais recente para o mais antigo
 */
function readRecent(scope) {
  const raw = readStored(recentKey(scope), []);
  if (!Array.isArray(raw)) return [];
  const lista = [];
  for (const item of raw) {
    const id = String(item || '');
    if (!id || lista.includes(id)) continue;
    lista.push(id);
  }
  return lista.slice(0, RECENT_MAX);
}

/** Troca o escopo do historico quando a playlist muda. */
function applyRecentScope(url) {
  const scope = playlistScope(url);
  if (scope === recentScope) return;
  recentScope = scope;
  state.recent = readRecent(scope);
  // Os ids do novo escopo ainda nao foram validados pelo servidor.
  state.historySafe.recent.clear();
  refreshRecentCount();
}

/**
 * Valida os ids guardados nos historicos contra o servidor.
 *
 * "Visto Recentemente" e "Continue Assistindo" escondem o conteudo das
 * categorias bloqueadas: o servidor recebe as chaves e so devolve os itens
 * que nao pertencem a nenhuma delas.
 *
 * Se a validacao nao consegue acontecer, os historicos ficam fechados (nada
 * e mostrado): e' melhor esconder um item normal do que revelar um bloqueado.
 *
 * Resultado em cache por 30s por playlist: revalidar em toda navegacao
 * gerava uma chamada extra por aba/aba historica sem ganho relevante (os ids
 * novos entram validados por add direto). As Configuracoes limpam o cache ao
 * mudar a lista de categorias bloqueadas.
 *
 * @returns {Promise<object|null>} os itens seguros devolvidos pelo servidor
 */
let historicoCache = { escopo: null, em: 0, resposta: null };
const HISTORICO_CACHE_MS = 30 * 1000;

/** Marca nos conjuntos de seguranca os ids confirmados pelo servidor. */
function marcarHistoricoSeguro(response) {
  state.historySafe.recent.clear();
  state.historySafe.progress.clear();
  const safeIds = new Set((response.items || []).map((item) => String(item.id)));
  for (const id of state.recent) {
    if (safeIds.has(id)) state.historySafe.recent.add(id);
  }
  for (const item of state.progress) {
    if (safeIds.has(item.id)) state.historySafe.progress.add(item.id);
  }
}

async function validarHistorico() {
  const escopo = favoritesScope;
  const agora = Date.now();
  if (historicoCache.escopo === escopo && agora - historicoCache.em < HISTORICO_CACHE_MS) {
    // O cache evita a ida a rede, mas nao a marca local: um apply*Scope pode
    // ter limpado os conjuntos desde a ultima validacao.
    marcarHistoricoSeguro(historicoCache.resposta);
    refreshRecentCount();
    refreshContinueCount();
    return historicoCache.resposta;
  }
  const ids = [...new Set([
    ...state.recent,
    ...state.progress.map((item) => item.id),
  ].filter(Boolean))];
  if (!ids.length) {
    state.historySafe.recent.clear();
    state.historySafe.progress.clear();
    refreshRecentCount();
    refreshContinueCount();
    const resposta = { ok: true, total: 0, items: [] };
    historicoCache = { escopo, em: agora, resposta };
    return resposta;
  }

  // Sem limpar os conjuntos antes da resposta: enquanto a rede responde os
  // contadores continuam mostrando o ultimo estado confirmado em vez de
  // piscar 0. O resultado so e' aplicado se a playlist nao mudou no meio.
  const response = await api.channelsByIds(ids, chavesBloqueadasTodas()).catch(() => null);
  if (escopo !== favoritesScope) return null;
  if (!response) {
    refreshRecentCount();
    refreshContinueCount();
    return null;
  }

  marcarHistoricoSeguro(response);
  refreshRecentCount();
  refreshContinueCount();
  historicoCache = { escopo, em: agora, resposta: response };
  return response;
}

/**
 * Registra um canal visto.
 *
 * O canal recem-assistido vai para o topo do historico; a lista e limitada a
 * RECENT_MAX itens.
 *
 * @param {object} channel canal selecionado
 */
function recordRecent(channel) {
  if (!channel || channel.type !== 'live' || !channel.id) return;
  const id = String(channel.id);
  const ids = state.recent.filter((item) => item !== id);
  ids.unshift(id);
  state.recent = ids.slice(0, RECENT_MAX);
  state.historySafe.recent.add(id);
  writeStored(recentKey(recentScope), state.recent);
  refreshRecentCount();
  // Na lista "Visto Recentemente", o canal recem-assistido sobe para o topo.
  if (state.recentOnly) {
    const row = els.channels.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (row) els.channels.prepend(row);
  }
}

/** Quantos canais vistos confirmados pelo servidor existem no historico. */
function countRecent() {
  return state.recent.filter((id) => state.historySafe.recent.has(id)).length;
}

/** Atualiza o contador do grupo sem repintar o painel inteiro. */
function refreshRecentCount() {
  const botao = els.groups.querySelector('button[data-key="__recent__"]');
  if (botao) {
    const count = botao.querySelector('.count');
    if (count) count.textContent = countRecent().toLocaleString('pt-BR');
  }
  atualizarCabecalhoLista();
}

/**
 * Guarda (ou atualiza) o progresso de um titulo e move para o topo.
 *
 * A unica lista e o titulo: outro episodio da mesma serie (ou outro filme
 * ja comecado) atualiza a entrada que existe, sem duplicar o cartao. O
 * cartao do catalogo so precisa de repintura quando a entrada e nova ou
 * quando o episodio que ela retoma mudou.
 */
function rememberProgress(entry) {
  if (!entry) return;
  const indice = state.progress.findIndex((item) => mesmoTitulo(item, entry));
  const anterior = indice >= 0 ? state.progress[indice] : null;
  const mesclado = mergeProgressEntry(anterior, entry);
  const repintar = !anterior || anterior.url !== mesclado.url;
  if (indice >= 0) state.progress.splice(indice, 1);
  state.progress.unshift(mesclado);
  if (state.progress.length > PROGRESS_MAX) state.progress.length = PROGRESS_MAX;
  // O item veio do catalogo normal e por isso ja e' seguro para o historico.
  state.historySafe.progress.add(mesclado.id);
  saveProgress();
  // O historico completo (que sobrevive ao fim do titulo) alimenta as
  // recomendacoes.
  const historicoMudou = recordWatched(mesclado);
  refreshContinueCount();
  // Entrada nova (ou episodio novo como o retomado): a categoria "Continue
  // Assistindo" (se estiver aberta) precisa mostrar o cartao certo.
  if (repintar) refreshContinueList();
  // As faixas da tela inicial sao refeitas quando o catalogo muda.
  if (repintar || historicoMudou) {
    homeFaixas.prontas = false;
    if (els.home && !els.home.hidden) {
      refrescarFaixasHome();
      carregarFaixasHome().catch(() => {});
    }
  }
}

/** Esquece o progresso de um stream (terminou ou recomecou do zero). */
function forgetProgress(url) {
  if (!url) return;
  const temStream = (item) => item.url === url
    || (item.episodios && Object.prototype.hasOwnProperty.call(item.episodios, url));
  const indice = state.progress.findIndex(temStream);
  if (indice < 0) return;
  const anterior = state.progress[indice];
  const atualizado = forgetEpisodeProgress(anterior, url);
  if (atualizado) state.progress[indice] = atualizado;
  else {
    state.progress.splice(indice, 1);
    state.historySafe.progress.delete(anterior.id);
  }
  saveProgress();
  refreshContinueCount();
  refreshContinueList();
  // O historico mudou: as faixas da tela inicial sao refeitas.
  homeFaixas.prontas = false;
  if (els.home && !els.home.hidden) {
    refrescarFaixasHome();
    carregarFaixasHome().catch(() => {});
  }
}

/** Repinta a lista "Continue Assistindo" (o conjunto de itens mudou). */
function refreshContinueList() {
  if (!state.continueOnly) return;
  loadChannels({ reset: true });
}

/** Segundos no formato mm:ss (ou h:mm:ss quando passa de uma hora). */
function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const horas = Math.floor(total / 3600);
  const minutos = Math.floor((total % 3600) / 60);
  const seg = total % 60;
  const dois = (n) => String(n).padStart(2, '0');
  return horas ? `${horas}:${dois(minutos)}:${dois(seg)}` : `${dois(minutos)}:${dois(seg)}`;
}

/** Porcentagem assistida de um item (0 a 100). */
function progressPercent(position, duration) {
  const total = Number(duration) || 0;
  const pos = Number(position) || 0;
  if (!(total > 0)) return 0;
  return Math.max(0, Math.min(100, (pos / total) * 100));
}

/**
 * Monta o registro de progresso a partir do canal em reproducao.
 *
 * Os campos card* existem para as series: o cartao do catalogo e o da serie
 * (nao o do episodio), entao o progresso guarda o id do cartao para a
 * categoria "Continue Assistindo" conseguir abrir a pagina de detalhes. O
 * seriesId (id da serie no provedor) identifica a serie em qualquer
 * categoria: a playlist repete o mesmo show em varias, cada uma com o seu
 * cartao.
 */
function progressEntryFor(channel, position, duration) {
  return {
    url: channel.url,
    id: String(channel.cardId || channel.id || ''),
    name: String(channel.cardName || channel.name || ''),
    logo: String(channel.cardLogo || channel.logo || ''),
    type: channel.type === 'series' ? 'series' : 'movie',
    seriesId: String(channel.seriesId || ''),
    epLabel: String(channel.epLabel || ''),
    epTemporada: String(channel.epTemporada || ''),
    epNum: Number(channel.epNum) || 0,
    position: Math.max(0, Math.round(Number(position) || 0)),
    duration: Math.max(0, Math.round(Number(duration) || 0)),
    updatedAt: Date.now(),
  };
}

/**
 * Acompanha a reproducao de VOD para guardar onde o usuario parou.
 *
 * O <video> e trocado a cada playback: os ouvintes sao presos no elemento
 * novo (via onVideoSwap) e cada um carrega o canal a que pertence, para que
 * trocar de item nao grave a posicao do filme anterior.
 *
 * @param {HTMLVideoElement} video elemento recem-criado pelo player
 * @param {object} channel canal que esta sendo carregado
 */
function bindProgressEvents(video, channel) {
  if (!video || !channel || !channel.url) return;
  if (channel.type !== 'movie' && channel.type !== 'series') return;

  // Ultima posicao conhecida: o evento "pause" pode chegar depois do reset do
  // elemento (currentTime ja zerado), entao o valor vem daqui.
  let ultimo = { position: 0, duration: 0 };
  let ultimaGravacao = 0;
  // Enquanto o salto da retomada nao termina, o navegador ainda reporta a
  // posicao antiga (0). Gravar esse valor apagaria o progresso salvo.
  let aguardandoSalto = false;
  let retomado = 0;

  const salvar = () => {
    const position = ultimo.position;
    const duration = ultimo.duration || (Number.isFinite(video.duration) ? video.duration : 0);
    if (!(position > 0)) return;
    // Perto do fim o item ja terminou: sai da lista. O historico completo,
    // porem, guarda o titulo (ele continua valendo como recomendacao).
    if (duration && duration - position < PROGRESS_FIM) {
      recordWatched(progressEntryFor(channel, position, duration));
      forgetProgress(channel.url);
      return;
    }
    // Pouco tempo assistido nao vale uma entrada (e apaga a antiga: o
    // usuario recomecou o item).
    if (position < PROGRESS_MIN) {
      forgetProgress(channel.url);
      return;
    }
    rememberProgress(progressEntryFor(channel, position, duration));
  };

  video.addEventListener('loadedmetadata', () => {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    ultimo = { position: 0, duration };
    const salvo = findProgress(channel.url);
    if (!salvo || salvo.position < PROGRESS_MIN) return;
    if (duration && duration - salvo.position < PROGRESS_FIM) return;
    try {
      aguardandoSalto = true;
      retomado = salvo.position;
      video.currentTime = salvo.position;
      ultimo.position = salvo.position;
      toast(`Retomando de ${formatClock(salvo.position)}.`);
    } catch { /* o stream ainda nao aceitou o salto */ }
  });

  video.addEventListener('seeked', () => {
    aguardandoSalto = false;
    if (Number.isFinite(video.currentTime)) ultimo.position = video.currentTime;
  });

  // Rede de seguranca: se o salto nao avisou que terminou, a reproducao
  // comecada mostra que a posicao ja vale.
  video.addEventListener('playing', () => {
    aguardandoSalto = false;
  });

  video.addEventListener('timeupdate', () => {
    const position = video.currentTime;
    if (!Number.isFinite(position)) return;
    // O salto da retomada ainda esta em andamento: a posicao reportada e a
    // antiga. Espera ele terminar para nao gravar (e apagar) o progresso.
    if (aguardandoSalto) {
      if (video.seeking || position < retomado) return;
      aguardandoSalto = false;
    }
    ultimo.position = position;
    if (Number.isFinite(video.duration)) ultimo.duration = video.duration;
    const agora = Date.now();
    if (agora - ultimaGravacao < PROGRESS_INTERVAL) return;
    ultimaGravacao = agora;
    salvar();
  });

  video.addEventListener('pause', () => {
    if (!video.ended) salvar();
  });

  video.addEventListener('ended', () => {
    // Terminou: sai do "Continue Assistindo", mas fica no historico completo.
    const position = ultimo.position || video.currentTime || 0;
    const duration = ultimo.duration || (Number.isFinite(video.duration) ? video.duration : 0);
    if (position >= PROGRESS_MIN || duration >= PROGRESS_MIN) {
      recordWatched(progressEntryFor(channel, position, duration));
    }
    forgetProgress(channel.url);
  });
}

// Avisos visuais apenas para ERROS. Os avisos de sucesso/informacao continuam
// sem layout na tela (a pedido), mas continuam saindo para o leitor de tela
// via o live region #live-status.
let toastErro = null;
let toastTimer = null;

/** Anuncia a mensagem no live region (leitor de tela). */
function announce(message) {
  const alvo = document.getElementById('live-status');
  if (alvo) alvo.textContent = String(message || '');
}

let toastSaidaTimer = null;

/** Esconde o aviso de erro depois da animacao de saida. */
function esconderToastErro() {
  if (!toastErro || toastErro.hidden) return;
  clearTimeout(toastSaidaTimer);
  toastErro.classList.add('saindo');
  toastSaidaTimer = setTimeout(() => {
    toastErro.hidden = true;
    toastErro.classList.remove('saindo');
  }, 180);
}

function toast(message, kind = 'info') {
  if (!message) return;
  announce(message);
  if (kind !== 'error') return; // sucesso/aviso: sem visual (preferencia do app)
  if (!toastErro) {
    toastErro = document.createElement('div');
    toastErro.className = 'toast-erro';
    toastErro.setAttribute('role', 'alert');
    document.body.appendChild(toastErro);
  }
  clearTimeout(toastTimer);
  clearTimeout(toastSaidaTimer);
  toastErro.classList.remove('saindo');
  toastErro.textContent = message;
  toastErro.hidden = false;
  // Recomeca a entrada mesmo quando um erro chega por cima de outro aviso.
  toastErro.style.animation = 'none';
  void toastErro.offsetWidth;
  toastErro.style.animation = '';
  toastTimer = setTimeout(esconderToastErro, 7000);
}

function setStatus(message, kind = 'info') {
  els.liveStatus.textContent = message || '';
  if (!message) return;
  if (kind === 'error') toast(message, 'error');
}

function initials(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 'TV';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function formatRange(start, stop) {
  if (!start) return '';
  const from = timeFmt.format(new Date(start));
  if (!stop) return from;
  return `${from} - ${timeFmt.format(new Date(stop))}`;
}

/* ------------------------------------------------------------------ */
/* player                                                              */
/* ------------------------------------------------------------------ */

/**
 * Mensagem de estado do player.
 *
 * A linha "Reconectando (1/3)..." e o circulo girando do overlay sairam: o
 * <video controls> ja mostra o proprio circulo de buffer, e dois circulos
 * na mesma area viravam ruido. O texto agora aparece so sobre o video.
 *
 * @param {string} [message] vazio esconde o overlay
 */
function statusPlayer(message = '') {
  els.overlay.classList.remove('carregando');
  els.overlayText.textContent = message;
  els.overlay.hidden = !message;
  atualizarIconePausa();
}

/**
 * Estado de carregando/reconectando do player: mostra os tres pontos
 * animados em vez da mensagem (o texto fica so' para leitor de tela).
 *
 * @param {string} [message] vazio esconde o overlay
 */
function statusPlayerCarregando(message = '') {
  els.overlay.classList.toggle('carregando', Boolean(message));
  els.overlayText.textContent = message;
  els.overlay.hidden = !message;
  atualizarIconePausa();
}

/** Verdadeiro quando o canal tocando e' um VOD (filme/serie). */
function ehCanalVod(canal) {
  return Boolean(canal && (canal.type === 'movie' || canal.type === 'series'));
}

// O player esta' em um canal ao vivo? Nos canais os controles nativos saem
// (nada de pausa nem tres pontos) e entram os controles proprios.
let playerAoVivo = false;

// Ultimo playback falhou? O icone central de play nao aparece atras do aviso.
let playerComErro = false;

/** Mostra/esconde o icone central de play conforme o VOD estar pausado. */
function atualizarIconePausa() {
  const botao = els.pausePlay;
  if (!botao) return;
  const video = els.video;
  const mostrar = !playerAoVivo
    && !playerComErro
    && Boolean(video)
    && video.paused
    && !video.ended
    && video.readyState >= 2
    && Boolean(els.overlay && els.overlay.hidden);
  // Em vez de `hidden` (some de uma vez), a classe `oculto` anima a saida:
  // o icone some com fade + escala (ver o CSS de .video-pause-play).
  botao.classList.toggle('oculto', !mostrar);
  botao.setAttribute('aria-hidden', String(!mostrar));
  botao.tabIndex = mostrar ? 0 : -1;
  // Pausado, a barra de controles fica sempre visivel junto com o icone.
  els.videoWrap?.classList.toggle('pausado', mostrar);
  if (els.ctlPlay && !playerAoVivo && video) {
    const pausado = video.paused || video.ended;
    els.ctlPlay.classList.toggle('pausado', pausado);
    const rotulo = pausado ? 'Reproduzir' : 'Pausar';
    els.ctlPlay.setAttribute('aria-label', rotulo);
    els.ctlPlay.title = rotulo;
  }
}

/** Atualiza o icone/rotulo de som conforme o estado do <video>. */
function atualizarIconeSom() {
  if (!els.ctlMute) return;
  const video = els.video;
  const mudo = !video || video.muted || video.volume === 0;
  els.ctlMute.classList.toggle('mudo', mudo);
  const rotulo = mudo ? 'Ativar som' : 'Silenciar';
  els.ctlMute.setAttribute('aria-label', rotulo);
  els.ctlMute.title = rotulo;
  if (els.ctlVolume && document.activeElement !== els.ctlVolume) {
    // Mudo mostra a barra em 0; o volume real fica guardado no <video>
    // (`volume` permanece intacto enquanto `muted` esta' ligado).
    els.ctlVolume.value = String(video && !mudo ? video.volume : 0);
    pintarRange(els.ctlVolume);
  }
}

/** Tempo atual e duracao no formato mm:ss / h:mm:ss. */
function pintarTempoVod(video) {
  if (!els.ctlTempo || !video) return;
  const duracao = Number.isFinite(video.duration) ? video.duration : 0;
  const posicao = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  els.ctlTempo.textContent = `${formatClock(posicao)} / ${formatClock(duracao)}`;
}

// O usuario esta' arrastando a barra de progresso? Enquanto sim, o
// timeupdate nao pode puxar o polegar de volta para a posicao antiga.
let arrastandoSeek = false;

/** Atualiza a parte preenchida de um slider (variavel --fill usada na trilha). */
function pintarRange(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 1;
  const valor = Number(input.value);
  const pct = max > min ? ((valor - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${pct}%`);
}

// Auto-ocultar da barra de controles durante a reproducao: ela aparece com
// qualquer movimento/clique do ponteiro e some 2,6s depois. Pausado, fica
// sempre visivel. As classes `controles-visiveis`/`controles-ocultos` no
// wrapper dirigem a visibilidade (e o cursor).
const CONTROLES_AUTO_HIDE_MS = 2600;
let controlesOcultosTimer = 0;

function mostrarControles(agendar = true) {
  const wrap = els.videoWrap;
  if (!wrap) return;
  wrap.classList.add('controles-visiveis');
  wrap.classList.remove('controles-ocultos');
  window.clearTimeout(controlesOcultosTimer);
  if (!agendar || arrastandoSeek) return;
  const video = els.video;
  if (!video || video.paused || video.ended) return;
  controlesOcultosTimer = window.setTimeout(ocultarControles, CONTROLES_AUTO_HIDE_MS);
}

function ocultarControles() {
  const wrap = els.videoWrap;
  if (!wrap) return;
  const video = els.video;
  // Pausado/terminado (ou arrastando a barra de progresso): a barra fica visivel.
  if ((video && (video.paused || video.ended)) || arrastandoSeek) return;
  wrap.classList.remove('controles-visiveis');
  wrap.classList.add('controles-ocultos');
}

/** Atualiza tempo, barra de progresso e botao de play do VOD. */
function atualizarControlesVod() {
  if (playerAoVivo) return;
  const video = els.video;
  if (!video) return;
  const duracao = Number.isFinite(video.duration) ? video.duration : 0;
  const posicao = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  pintarTempoVod(video);
  if (els.ctlSeek && !arrastandoSeek) {
    els.ctlSeek.value = String(duracao > 0 ? Math.round((posicao / duracao) * 1000) : 0);
    els.ctlSeek.disabled = !(duracao > 0);
    pintarRange(els.ctlSeek);
  }
  atualizarIconePausa();
}

/** Troca tela cheia no wrapper do player (mantem os controles visiveis). */
function alternarTelaCheiaPlayer() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
    return;
  }
  const alvo = els.videoWrap || els.video;
  alvo.requestFullscreen?.().catch(() => {});
}

/** Passo das setas cima/baixo no volume (mesmo incremento do slider). */
const PASSO_VOLUME_SETA = 0.05;
/** Quanto as setas esquerda/direita pulam no VOD, em segundos. */
const PULO_SETA_SEGUNDOS = 10;

/**
 * Sobe/desce o volume pelas setas cima/baixo.
 *
 * Seta para cima tira do mudo (preservando o volume guardado); seta para
 * baixo so' desce enquanto ha som. A barra de controles reaparece para o
 * usuario ver o novo nivel; o evento `volumechange` cuida do icone e de
 * salvar a preferencia.
 *
 * @param {number} direcao 1 sobe, -1 desce
 */
function ajustarVolumePelasSetas(direcao) {
  const video = els.video;
  if (!video) return;
  if (direcao > 0) {
    if (video.muted) {
      video.muted = false;
      if (video.volume === 0) video.volume = PASSO_VOLUME_SETA;
    } else {
      video.volume = Math.min(1, Math.round((video.volume + PASSO_VOLUME_SETA) * 100) / 100);
    }
  } else {
    if (video.muted || video.volume === 0) return;
    const volume = Math.max(0, Math.round((video.volume - PASSO_VOLUME_SETA) * 100) / 100);
    video.volume = volume;
    video.muted = volume === 0;
  }
  atualizarIconeSom();
  mostrarControles(true);
}

/**
 * Avanca/retrocede o VOD pelas setas esquerda/direita.
 *
 * Canais ao vivo nao tem linha do tempo para pular: nesse caso a funcao
 * devolve false para a tecla seguir o fluxo normal.
 *
 * @param {number} segundos positivo avanca, negativo retrocede
 * @returns {boolean} true quando o atalho tratou a tecla
 */
function pularVodPelasSetas(segundos) {
  if (playerAoVivo || !player.currentChannel) return false;
  const video = els.video;
  if (!video) return false;
  const duracao = Number.isFinite(video.duration) ? video.duration : 0;
  if (!(duracao > 0)) return false;
  const atual = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const destino = Math.max(0, Math.min(duracao, atual + segundos));
  if (destino !== atual) {
    try { video.currentTime = destino; } catch { return false; }
    atualizarControlesVod();
  }
  mostrarControles(true);
  return true;
}

/**
 * Liga o modo de controles do playback.
 *
 * Canais ao vivo: barra propria so' com som, volume e tela cheia (sem pausa
 * e sem tres pontos). VOD: a mesma barra ganha play/pausa, tempo e barra de
 * progresso. O `<video>` nunca usa os controles nativos, entao o menu de tres
 * pontos nao existe em nenhum dos dois modos e o icone central de pausa
 * aparece tambem em tela cheia.
 */
function aplicarControlesDoPlayback(video, canal) {
  const aoVivo = !ehCanalVod(canal);
  playerAoVivo = aoVivo;
  video.controls = false;
  if (els.playerControls) {
    els.playerControls.hidden = false;
    els.playerControls.classList.toggle('vod', !aoVivo);
  }
  video.addEventListener('volumechange', atualizarIconeSom);
  atualizarIconeSom();
  pintarRange(els.ctlVolume);
  pintarRange(els.ctlSeek);
  // A barra aparece durante o play e some sozinha apos alguns segundos sem
  // interacao; a cada troca de playback ela reaparece no estado visivel.
  video.addEventListener('play', () => mostrarControles(true));
  video.addEventListener('playing', () => mostrarControles(true));
  video.addEventListener('pause', () => mostrarControles(false));
  video.addEventListener('ended', () => mostrarControles(false));
  video.addEventListener('seeked', () => mostrarControles(true));
  mostrarControles(true);
  if (!aoVivo) {
    // O icone central e a barra acompanham play/pausa, tempo e carregamento.
    const eventos = ['play', 'playing', 'pause', 'ended', 'canplay', 'loadeddata',
      'loadedmetadata', 'durationchange', 'timeupdate', 'seeked', 'emptied', 'error'];
    for (const evento of eventos) video.addEventListener(evento, atualizarControlesVod);
    // Sem os controles nativos, clicar no video alterna play/pausa.
    video.addEventListener('click', () => {
      if (playerAoVivo) return;
      if (video.paused || video.ended) video.play().catch(() => {});
      else video.pause();
    });
    atualizarControlesVod();
    return;
  }
  atualizarIconePausa();
}

const player = new StreamPlayer(els.video, {
  onStatus: (message) => {
    statusPlayerCarregando(message);
  },
  onError: (message) => {
    playerComErro = true;
    statusPlayer(message);
    toast(message, 'error');
  },
  onVolume: (volume, muted) => {
    writeStored(STORE.volume, volume);
    writeStored(STORE.muted, muted);
  },
  onVideoSwap: (video) => {
    // O player troca o <video> a cada playback (estado limpo).
    els.video = video;
    const canal = pendingPlayback;
    playerComErro = false;
    // "Continue Assistindo": o elemento novo e quem passa a reportar a
    // posicao do VOD (o canal que entra ja foi deixado pelo playChannel).
    bindProgressEvents(video, canal);
    aplicarControlesDoPlayback(video, canal);
    pendingPlayback = null;
    // Tela cheia do navegador: o wrapper inteiro ocupa a tela para a barra
    // de controles e o icone central de pausa continuarem visiveis. O pedido
    // sai aqui, no mesmo gesto do clique (o elemento trocado e o novo — o
    // antigo saiu da tela).
    if (pendingFullscreen) {
      pendingFullscreen = false;
      const alvo = els.videoWrap || video;
      alvo.requestFullscreen?.().catch(() => {});
    }
  },
});

// Controles proprios do player (canais e VOD): som, volume e tela cheia.
els.ctlMute?.addEventListener('click', () => {
  const video = els.video;
  if (!video) return;
  if (video.muted || video.volume === 0) {
    video.muted = false;
    if (video.volume === 0) video.volume = 1;
  } else {
    video.muted = true;
  }
  atualizarIconeSom();
  // O clique no botao tira o foco do slider: garante a barra refletindo o
  // estado (0 quando mudo, o volume guardado quando o som volta).
  if (els.ctlVolume) {
    els.ctlVolume.value = String(video.muted || video.volume === 0 ? 0 : video.volume);
    pintarRange(els.ctlVolume);
  }
});
els.ctlVolume?.addEventListener('input', () => {
  const video = els.video;
  if (!video) return;
  const valor = Number(els.ctlVolume.value);
  if (!Number.isFinite(valor)) return;
  const volume = Math.max(0, Math.min(1, valor));
  video.volume = volume;
  video.muted = volume === 0;
  pintarRange(els.ctlVolume);
});
els.ctlFullscreen?.addEventListener('click', () => alternarTelaCheiaPlayer());
// Controles exclusivos do VOD: play/pausa e barra de progresso.
els.ctlPlay?.addEventListener('click', () => {
  const video = els.video;
  if (!video || playerAoVivo) return;
  if (video.paused || video.ended) video.play().catch(() => {});
  else video.pause();
});
// Clique no icone central: retoma o VOD pausado.
els.pausePlay?.addEventListener('click', () => {
  const video = els.video;
  if (!video || playerAoVivo) return;
  video.play().catch(() => { /* autoplay bloqueado */ });
});
els.ctlSeek?.addEventListener('input', () => {
  const video = els.video;
  if (!video || playerAoVivo) return;
  arrastandoSeek = true;
  const duracao = Number.isFinite(video.duration) ? video.duration : 0;
  if (!(duracao > 0)) return;
  const valor = Math.max(0, Math.min(1000, Number(els.ctlSeek.value) || 0));
  video.currentTime = (valor / 1000) * duracao;
  pintarRange(els.ctlSeek);
  pintarTempoVod(video);
});
const soltarSeek = () => {
  if (!arrastandoSeek) return;
  arrastandoSeek = false;
  atualizarControlesVod();
};
els.ctlSeek?.addEventListener('change', soltarSeek);
els.ctlSeek?.addEventListener('pointerup', soltarSeek);
els.ctlSeek?.addEventListener('keyup', soltarSeek);
els.ctlSeek?.addEventListener('blur', soltarSeek);

// Foco por teclado dentro da barra tambem a revela (o clique do mouse nao
// precisa: ele ja dispara o pointerdown acima).
els.playerControls?.addEventListener('focusin', () => mostrarControles(true));

// Qualquer movimento/clique no player reaparece a barra de controles; sair do
// wrapper esconde quase na hora (so fica visivel enquanto tocando).
els.videoWrap?.addEventListener('pointermove', () => mostrarControles(true));
els.videoWrap?.addEventListener('pointerdown', () => mostrarControles(true));
els.videoWrap?.addEventListener('pointerleave', () => {
  window.clearTimeout(controlesOcultosTimer);
  const video = els.video;
  if (video && !video.paused && !video.ended) {
    controlesOcultosTimer = window.setTimeout(ocultarControles, 700);
  }
});

/* ------------------------------------------------------------------ */
/* playlist                                                            */
/* ------------------------------------------------------------------ */

/** Poller de progresso: um por carregamento (o anterior e descartado). */
let playlistPoller = null;

/** Carga da playlist em andamento: uma nova carga invalida a anterior. */
let playlistGeneration = 0;

/**
 * Categorias por tipo, como o servidor devolveu.
 *
 * O servidor organiza as categorias pela API do provedor (Xtream) e
 * entrega uma lista por tipo de conteudo. Se a resposta vier sem
 * `categories` (servidor antigo), o app reconstrue a lista a partir dos
 * grupos da playlist — cada grupo vira uma categoria do tipo em que ele
 * tem itens.
 *
 * @param {object} data resumo da playlist
 * @returns {{live: object[], movie: object[], series: object[]}}
 */
function normalizeCategories(data) {
  const raw = data.categories || {};
  const out = { live: [], movie: [], series: [] };
  for (const kind of Object.keys(KINDS)) {
    const list = Array.isArray(raw[kind]) ? raw[kind] : [];
    out[kind] = list
      .map((cat) => ({
        key: String(cat.key || ''),
        label: String(cat.label || ''),
        count: Number(cat.count) || 0,
        depth: Number(cat.depth) || 0,
        source: cat.source || 'playlist',
      }))
      .filter((cat) => cat.key);
    if (out[kind].length) continue;
    // Sem lista por tipo: usa os grupos da playlist (o servidor organizou
    // os grupos por tipo tambem, mas sem a chave "tipo:...").
    const groups = Array.isArray(data.groups) ? data.groups : [];
    out[kind] = groups
      .filter((group) => group.types && group.types[kind])
      .map((group) => ({
        key: String(group.key || ''),
        label: String(group.label || group.key || ''),
        count: group.types[kind],
        depth: 0,
        source: 'playlist',
      }))
      .filter((cat) => cat.key);
  }
  return out;
}

/**
 * Estado da carga da playlist, usado pela tela inicial para mostrar o que
 * esta acontecendo: o arquivo tem ~76 MB e leva alguns segundos. Sem esse
 * feedback a tela inicial parece travada.
 */
let playlistLoading = false;
let playlistErro = '';

function stopPlaylistPoller() {
  if (playlistPoller) {
    clearInterval(playlistPoller);
    playlistPoller = null;
  }
}

/** Data local (ano/mes/dia) em que a playlist foi buscada do provedor. */
function playlistAtualizadaEm(url) {
  const mapa = readStored(STORE.playlistAtualizada, null);
  const valor = mapa && typeof mapa === 'object' ? mapa[playlistScope(url)] : 0;
  return typeof valor === 'number' ? valor : 0;
}

function marcarPlaylistAtualizada(url) {
  const mapa = readStored(STORE.playlistAtualizada, null);
  const copia = mapa && typeof mapa === 'object' ? { ...mapa } : {};
  copia[playlistScope(url)] = Date.now();
  writeStored(STORE.playlistAtualizada, copia);
}

/** True quando a playlist ainda nao foi buscada hoje (ou nunca foi). */
function precisaRecargaDiaria(url) {
  const ts = playlistAtualizadaEm(url);
  if (!ts) return true;
  const antes = new Date(ts);
  const hoje = new Date();
  return antes.getFullYear() !== hoje.getFullYear()
    || antes.getMonth() !== hoje.getMonth()
    || antes.getDate() !== hoje.getDate();
}

/**
 * Carrega a playlist do provedor.
 * @returns {Promise<boolean>} true quando deu certo (o app usa para
 * repetir a carga sozinha quando o provedor falha na hora de abrir).
 */
async function loadPlaylist(url, refresh = false) {
  if (!url) {
    toast('Informe a URL da playlist M3U.', 'error');
    return false;
  }
  // Uma nova carga invalida o resultado de qualquer carga anterior que
  // ainda esteja em voo (boot + clique em "Usar", por exemplo): a resposta
  // que chegar por ultimo ganha, mas nunca mistura estado de duas cargas.
  const generation = ++playlistGeneration;
  playlistLoading = true;
  playlistErro = '';
  setStatus('Conectando ao provedor de IPTV...', 'loading');

  // Um carregamento anterior ainda pode estar no ar: o poller antigo
  // continua rodando e atualiza a mensagem de status sozinho.
  stopPlaylistPoller();
  playlistPoller = setInterval(async () => {
    try {
      const status = await api.status(url);
      if (status && status.message && status.state !== 'ready') {
        setStatus(status.message, 'loading');
      }
    } catch { /* ignora falha de polling */ }
  }, 700);

  try {
    const data = await api.playlist(url, refresh);
    if (generation !== playlistGeneration) {
      // Chegou tarde: uma carga mais nova ja venceu. Descarta em silencio.
      return false;
    }
    stopPlaylistPoller();
    playlistLoading = false;
    state.groups = data.groups || [];
    state.categories = normalizeCategories(data);
    state.categoriesSource = data.categoriesSource || state.categoriesSource;
    state.total = data.total;
    state.typeCounts = data.typeCounts || state.typeCounts;
    state.seriesTotal = data.seriesTotal || 0;
    writeStored(STORE.playlist, url);
    // Uma carga fresca (do provedor, nao do cache) conta como a recarga do
    // dia: a proxima so acontece no dia seguinte ou pelo botao Recarregar.
    if (!data.cached && !data.stale) marcarPlaylistAtualizada(url);
    // Os favoritos pertencem a uma playlist: trocar de provedor troca a lista.
    applyFavoritesScope(url);
    // O mesmo vale para o progresso ("Continue Assistindo").
    applyProgressScope(url);
    // E para o historico completo de titulos assistidos (base das
    // recomendacoes).
    applyWatchedScope(url);
    // E para o historico de canais vistos ("Visto Recentemente").
    applyRecentScope(url);
    // O servidor confirma quais ids podem aparecer nos historicos: o
    // conteudo de categorias bloqueadas fica de fora.
    await validarHistorico();

    // Conserva o contexto do usuario (aba de biblioteca, favoritos, busca):
    // so recua a categoria quando ela nao existe na aba ativa.
    if (!KINDS[state.kind]) {
      state.kind = 'live';
      syncKindTabs();
    }
    const groupAtivo = visibleCategories(state.kind).find((c) => c.key === state.group);
    if (state.group && !groupAtivo) {
      state.group = null;
    }
    // A aba ativa abre no historico do usuario ("Visto Recentemente" em
    // Canais, "Continue Assistindo" em Filmes/Series) quando existe algo
    // para mostrar; sem historico, no primeiro grupo que a API devolve.
    if (!state.group && !state.continueOnly && !state.recentOnly) {
      const abertura = estadoInicialDaAba(state.kind);
      state.group = abertura.group;
      state.continueOnly = abertura.continueOnly;
      state.recentOnly = abertura.recentOnly;
    }

    renderGroups();
    setStatus('Playlist carregada', data.stale ? 'error' : 'ok');

    await loadChannels({ reset: true });
    await restoreLastChannel();
    // A tela inicial e um catalogo: a playlist nova pode trazer favoritos e
    // canais vistos que ainda nao estavam la.
    renderHome();
    // A validade exibida no alto da coluna precisa ser refeita.
    updateAccountInfo({ force: true });
    // A playlist terminou: a splash fecha (o EPG desce depois, fora dela).
    esconderSplash();
    return true;
  } catch (error) {
    stopPlaylistPoller();
    if (generation !== playlistGeneration) {
      // Carga substituida por outra: ignora o erro da antiga em silencio.
      return false;
    }
    playlistLoading = false;
    playlistErro = error.message;
    // O erro aparece na propria tela de carregamento (os pontos param) por
    // alguns instantes e ela se fecha sozinha. Sem toast por cima: o aviso
    // ja' esta na tela.
    els.liveStatus.textContent = error.message;
    mostrarErroSplash(error.message);
    // A URL nao e salva em caso de falha (so em caso de sucesso): a
    // proxima abertura do app tenta a carga de novo.
    return false;
  }
}

/** Tag usada por navegacao explicita para pular o auto-restore do ultimo canal. */
let skipNextRestore = false;

/**
 * Restaura o ultimo canal assistido: seleciona apenas (titulo, lista, EPG),
 * sem abrir a stream. Abrir automaticamente gastaria uma conexao do provedor
 * (que limita conexoes simultaneas) antes de qualquer intencao do usuario.
 */
async function restoreLastChannel() {
  if (skipNextRestore) {
    skipNextRestore = false;
    return;
  }
  if (readStored(STORE.restore, 'select') === 'off') return;
  const lastId = readStored(STORE.lastChannel, null);
  if (!lastId) return;
  try {
    // Conteudo de categorias bloqueadas fica oculto: o ultimo canal delas
    // nao e' restaurado enquanto a categoria estiver bloqueada.
    const data = await api.channels({
      id: lastId,
      exclude: chavesBloqueadasTodas().join(','),
    });
    if (data.items && data.items.length) {
      const channel = data.items[0];
      // Garante que o contexto (aba + categorias) corresponda ao item.
      if (KINDS[channel.type]) {
        state.kind = channel.type;
        // A aba abre no historico do usuario ("Visto Recentemente" em
        // Canais, "Continue Assistindo" em Filmes/Series) — que e' onde o
        // item restaurado esta.
        const abertura = estadoInicialDaAba(channel.type);
        state.group = abertura.group;
        state.continueOnly = abertura.continueOnly;
        state.recentOnly = abertura.recentOnly;
        syncKindTabs();
        renderGroups();
        await loadChannels({ reset: true });
      }
      selectChannel(channel);
      statusPlayer('Último canal assistido — clique para assistir.');
    }
  } catch { /* ignora */ }
}

/** Ao trocar de playlist por acao explicita, zera o contexto da lista. */
function beginFreshLoad() {
  trancarCategoriaBloqueada();
  state.kind = 'live';
  state.group = null;
  state.favoritesOnly = false;
  state.continueOnly = false;
  state.recentOnly = false;
  state.query = '';
  els.search.value = '';
  syncKindTabs();
}

/* ------------------------------------------------------------------ */
/* biblioteca (canais / filmes / series)                                */
/* ------------------------------------------------------------------ */

/**
 * Sincroniza a barra do topo com o estado.
 *
 * A pilula branca marca a secao em cena: "Inicio" na tela inicial (e na
 * pagina de busca, que e' a busca global e nao pertence a uma aba da
 * biblioteca) e a aba da biblioteca quando ela esta aberta.
 */
function syncKindTabs() {
  const view = currentView();
  els.backHome.classList.toggle('active', view === 'home' || view === 'search');
  // "Ajustes" acende (com a pilula) enquanto as Configuracoes estao em cena.
  if (els.topbarSettings) {
    const atConfig = view === 'settings';
    els.topbarSettings.classList.toggle('active', atConfig);
    if (atConfig) els.topbarSettings.setAttribute('aria-current', 'page');
    else els.topbarSettings.removeAttribute('aria-current');
  }
  for (const button of els.libTabs) {
    const active = view === 'main' && button.dataset.kind === state.kind;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  }
  updateSearchPlaceholder();
  moverPilulaNav();
}

// Alvo sob o cursor enquanto o ponteiro passeia pela barra (um item da
// navegacao ou a lupa; null quando o cursor esta fora). A pilula desliza ate
// ele e volta ao ativo ao sair.
let pilulaNoHover = null;
// A pilula esta com o alvo atual (item da navegacao ou a lupa/seta): troca a
// classe `pilula-hover` sem piscar entre um alvo e outro.
let pilulaAlvoAtual = null;

/** Marca qual alvo esta com a pilula e ajusta o destaque do item ativo. */
function marcarAlvoPilula(alvo) {
  const nav = els.topbarNav;
  if (pilulaAlvoAtual !== alvo) {
    if (pilulaAlvoAtual) pilulaAlvoAtual.classList.remove('pilula-hover');
    pilulaAlvoAtual = alvo || null;
    if (pilulaAlvoAtual) pilulaAlvoAtual.classList.add('pilula-hover');
  }
  if (!nav) return;
  const ativo = nav.querySelector('.nav-item.active');
  // `em-hover` clareia o texto do ativo (e deixa a pilula mais responsiva)
  // enquanto ela esta em outro alvo: hover, lupa ou seta da busca.
  nav.classList.toggle('em-hover', Boolean(pilulaAlvoAtual && pilulaAlvoAtual !== ativo));
}

/**
 * Leva a pilula ate o alvo sob o cursor (ou de volta ao ativo, com null).
 *
 * O alvo apontado recebe `pilula-hover` (texto escuro, como o ativo) e o nav
 * recebe `em-hover`; o CSS clareia o texto do ativo enquanto o cursor esta em
 * outro alvo. Na lupa a pilula vira um circulo do tamanho dela. O movimento em
 * si e' o mesmo de moverPilulaNav.
 */
function seguirPilulaNoHover(alvo) {
  const nav = els.topbarNav;
  if (!nav) return;
  const valido = alvo && (alvo === els.topbarLupa || nav.contains(alvo));
  const novo = valido ? alvo : null;
  if (novo === pilulaNoHover) return;
  pilulaNoHover = novo;
  moverPilulaNav();
}

/**
 * A pilula do item ativo "rola" de um item para o outro.
 *
 * A pilula e' um elemento solto sobre a navegacao: o JS mede onde esta o
 * item ativo e desloca a pilula ate la (`transform` + `width`, com
 * transicao). Como a transicao e' do `transform`, o movimento e' continuo —
 * a pilula nao salta de um item para o outro.
 *
 * Alvos, em ordem: durante a busca a pilula fica com a lupa/seta, como uma aba
 * selecionada; ao fechar a busca ela vai direto para o item ativo. Sem busca
 * aberta, segue o item sob o cursor (`pilulaNoHover`) ou o item ativo.
 */
function moverPilulaNav() {
  const pilula = els.navPilula;
  const nav = els.topbarNav;
  if (!pilula || !nav) return;
  const buscando = els.topbar.classList.contains('buscando');
  const alvo = buscando
    ? els.topbarLupa
    : (pilulaNoHover || nav.querySelector('.nav-item.active'));
  if (!alvo) {
    marcarAlvoPilula(null);
    pilula.classList.remove('visivel');
    return;
  }
  const navRect = nav.getBoundingClientRect();
  let left;
  let top;
  let largura;
  if (alvo === els.topbarLupa) {
    // A lupa fica fora do nav (a esquerda) e nao se move quando a busca
    // abre: a pilula simplesmente vai ate ela.
    const lupaRect = els.topbarLupa.getBoundingClientRect();
    left = lupaRect.left;
    top = lupaRect.top;
    largura = lupaRect.width;
    marcarAlvoPilula(els.topbarLupa);
  } else {
    const itemRect = alvo.getBoundingClientRect();
    left = itemRect.left;
    top = itemRect.top;
    largura = itemRect.width;
    marcarAlvoPilula(alvo);
  }
  // A lupa fica fora do nav (a esquerda): o x fica negativo e o y compensa
  // qualquer diferenca vertical entre os dois grupos.
  const x = left - navRect.left;
  const y = top - navRect.top;
  if (!largura) return;
  // A primeira vez a pilula nasce no lugar (sem deslizar a partir do nada).
  if (!pilula.classList.contains('visivel')) {
    pilula.style.transition = 'none';
    pilula.style.width = `${largura}px`;
    pilula.style.transform = `translate(${x}px, ${y}px)`;
    pilula.classList.add('visivel');
    // Libera a transicao para os proximos movimentos (no proximo quadro a
    // pilula ja esta no lugar, entao o movimento seguinte desliza).
    setTimeout(() => { pilula.style.transition = ''; }, 0);
    return;
  }
  pilula.style.width = `${largura}px`;
  pilula.style.transform = `translate(${x}px, ${y}px)`;
}

/* ------------------------------------------------------------------ */
/* um unico "a janela mudou de tamanho", com throlling                */
/* ------------------------------------------------------------------ */
//
// Havia DOIS listeners de `resize` soltos, e nenhum com throttle. Arrastar a
// borda da janela dispara dezenas de eventos por segundo, e cada um forcava
// leitura de layout (`getComputedStyle` + `clientWidth` em cada container) —
// reflow a cada pixel, com a tela engasgando junto. Agora todos entram numa
// lista unica, executada UMA vez por quadro de animacao.
const ouvintesResize = new Set();
let resizeNoQuadro = false;

function agendarResize() {
  if (resizeNoQuadro) return;
  resizeNoQuadro = true;
  const rodar = () => {
    resizeNoQuadro = false;
    for (const fn of ouvintesResize) {
      try {
        fn();
      } catch (err) {
        console.error('[resize]', err);
      }
    }
  };
  // Sem rAF (ambiente de teste), roda na proxima tarefa — o efeito e o mesmo.
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(rodar);
  else setTimeout(rodar, 16);
}

/** Registra uma funcao para quando a janela mudar de tamanho. */
function aoRedimensionar(fn) {
  ouvintesResize.add(fn);
  // Devolve o "desregistrar": quem cria o listener tambem sabe descarta-lo.
  return () => ouvintesResize.delete(fn);
}

window.addEventListener('resize', agendarResize);

// A pilula acompanha a largura da janela (a posicao dos itens muda).
aoRedimensionar(() => {
  // A barra de busca tambem e' medida em pixels: ela precisa se reajustar
  // quando a janela muda de tamanho (e a pilula acompanha a lupa que recua).
  if (els.topbar.classList.contains('buscando')) medirBarraBusca();
  moverPilulaNav();
  // Os cartoes das faixas da tela inicial encolhem com a altura da janela
  // (para as faixas caberem sem rolagem).
  ajustarTamanhoFaixasHome();
});

/**
 * O que o campo de busca procura.
 *
 * A busca e' global: o campo mora na pagina de pesquisa e procura canais,
 * filmes e series, qualquer que seja a aba em cena. Na biblioteca o campo
 * fica recolhido — ele so reaparece preenchido quando o detalhe de um
 * resultado mantem a aba filtrada pelo termo.
 */
function updateSearchPlaceholder() {
  if (!els.searchPage.hidden) {
    els.search.placeholder = 'Buscar canais, filmes e séries…';
    return;
  }
  const escopo = { live: 'canais', movie: 'filmes', series: 'séries' }[state.kind] || 'conteúdo';
  els.search.placeholder = state.query ? `Buscar em todos os ${escopo}` : 'Buscar';
}

/** O usuario entrou na aba Canais: o canal deve comecar a tocar. */
let liveAutoplayPending = false;
/**
 * O autoplay da aba Canais fica bloqueado.
 *
 * Quando o usuario escolhe um canal na pagina de pesquisa, o autoplay nao
 * pode trocar o canal escolhido: o bloqueio vale ate a proxima lista da aba.
 */
let autoplayBloqueado = false;

/**
 * Primeira categoria de uma biblioteca (a que a aba abre por padrao).
 *
 * @param {string} [kind] biblioteca (live, movie, series)
 * @returns {object|null} a categoria ou null quando a biblioteca nao tem nenhuma
 */
function primeiraCategoria(kind = state.kind) {
  const lista = visibleCategories(kind);
  return lista.length ? lista[0] : null;
}

/**
 * Onde a aba abre: o historico do usuario ou o primeiro grupo da API.
 *
 * - Canais abre em "Visto Recentemente" (os canais que ele assistiu).
 * - Filmes e Series abrem em "Continue Assistindo" (o progresso guardado).
 *
 * O historico so vale quando existe algo para mostrar. Sem ele, a aba abre
 * no primeiro grupo que a API devolve — a lista ja aparece preenchida, como
 * no provedor.
 *
 * @param {string} [kind] biblioteca (live, movie, series)
 * @returns {{group: string|null, continueOnly: boolean, recentOnly: boolean}}
 */
function estadoInicialDaAba(kind = state.kind) {
  const continueOnly = isVodKind(kind) && countProgressOfKind(kind) > 0;
  const recentOnly = kind === 'live' && countRecent() > 0;
  const group = continueOnly || recentOnly ? null : (primeiraCategoria(kind)?.key || null);
  return { group, continueOnly, recentOnly };
}

/**
 * Abre a aba no seu ponto de partida.
 *
 * Toda entrada na aba recomeca pelo historico do usuario (quando existe) ou
 * pelo primeiro grupo da API. Em Canais o primeiro canal da lista comeca a
 * tocar: entrar na aba e intencao de assistir.
 *
 * @param {string} kind biblioteca (live, movie, series)
 */
function abrirAba(kind) {
  if (state.kind !== kind) return;
  trancarCategoriaBloqueada();
  const abertura = estadoInicialDaAba(kind);
  state.group = abertura.group;
  state.favoritesOnly = false;
  state.continueOnly = abertura.continueOnly;
  state.recentOnly = abertura.recentOnly;
  // Entrar na aba Canais e intencao de assistir: o canal comeca a tocar.
  if (kind === 'live') liveAutoplayPending = true;
  // Escolher um grupo fecha a pagina de detalhes (o catalogo volta a ser a
  // tela principal).
  fecharDetalhesAoEscolherCategoria();
  renderGroups();
  // Reabrir a aba recomeca a navegacao pelo topo do painel de categorias.
  if (els.groups) els.groups.scrollTop = 0;
  loadChannels({ reset: true });
}

/**
 * Troca a aba da biblioteca (Canais, Filmes, Series).
 *
 * A aba abre no historico do usuario ("Visto Recentemente" em Canais,
 * "Continue Assistindo" em Filmes/Series) quando existe algo para mostrar;
 * sem historico, no primeiro grupo que a API devolve.
 */
function setKind(kind) {
  if (!KINDS[kind]) return;
  // Trocar de aba sai da categoria bloqueada que porventura estava aberta.
  trancarCategoriaBloqueada();
  // Entrar na aba Canais e intencao de assistir: o canal comeca a tocar.
  if (kind === 'live') liveAutoplayPending = true;
  if (state.kind === kind) {
    // Ja estamos nesta aba: reabre no ponto de partida (o historico do
    // usuario, quando existe, ou o primeiro grupo da API).
    abrirAba(kind);
    return;
  }
  state.kind = kind;
  // A aba abre no historico do usuario ("Visto Recentemente" em Canais,
  // "Continue Assistindo" em Filmes/Series) quando existe algo para mostrar;
  // sem historico, no primeiro grupo que a API devolve.
  const abertura = estadoInicialDaAba(kind);
  state.group = abertura.group;
  state.favoritesOnly = false;
  state.continueOnly = abertura.continueOnly;
  state.recentOnly = abertura.recentOnly;
  state.vodContexto = null;
  state.vodContextoDaBusca = false;
  syncKindTabs();
  renderGroups();
  applyKindLayout();
  // Trocar de aba recomeca a navegacao pelo topo do painel de categorias
  // (a aba abre no historico/primeiro grupo, que fica no alto da lista).
  if (els.groups) els.groups.scrollTop = 0;
  loadChannels({ reset: true });
}

/* ------------------------------------------------------------------ */
/* autoplay ao entrar na aba "Canais"                                   */
/* ------------------------------------------------------------------ */

/**
 * Comeca a reproducao do primeiro canal da lista da aba Canais.
 *
 * A aba abre na primeira categoria do provedor; o primeiro canal dela e o
 * que comeca a tocar. Entrar na aba e uma intencao explicita do usuario,
 * entao o navegador libera o play com audio (o clique na aba conta como
 * gesto).
 */
async function startLivePlayback() {
  if (state.kind !== 'live') return;
  // O primeiro canal da lista (a primeira categoria) assume.
  const row = els.channels.querySelector('.channel');
  if (!row) return;
  let channel = null;
  try {
    const data = await api.channels({ id: row.dataset.id });
    channel = (data.items && data.items[0]) || null;
  } catch { /* lista indisponivel */ }
  // O usuario pode ter trocado de aba durante a consulta.
  if (!channel || state.kind !== 'live') return;
  // Ja tocando este mesmo canal: nao reinicia a stream.
  if (player.currentChannel && state.current && state.current.id === channel.id) return;
  playChannel(channel);
}

/**
 * Consome o pedido de autoplay assim que a lista de canais aparece.
 * Sem lista na tela, o pedido fica pendente ate a proxima carga.
 */
function maybeStartLivePlayback() {
  if (state.kind !== 'live') return;
  // Sem interacao do usuario na sessao, o navegador nem libera o autoplay
  // (e o provedor nao deve receber conexao so por abrir o app).
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  if (!els.channels.children.length) return;
  // So com a biblioteca visivel: se o usuario saiu para a tela inicial ou
  // para as configuracoes enquanto a playlist carregava, o autoplay espera.
  if (els.mainUi.hidden || els.mainLayout.hidden) return;
  // O canal escolhido pelo usuario (na pagina de pesquisa) tem prioridade:
  // o autoplay nao troca o canal que ele acabou de escolher.
  if (autoplayBloqueado) {
    autoplayBloqueado = false;
    return;
  }
  // Entrou na aba Canais: comeca a tocar. Depois de escolher uma categoria,
  // tambem: se nada estiver tocando, o primeiro canal da lista assume.
  const entrando = liveAutoplayPending;
  if (!entrando && player.currentChannel) return;
  liveAutoplayPending = false;
  // Entrando na aba: o primeiro canal da primeira categoria assume.
  // Escolhendo uma categoria: tambem o primeiro canal da lista.
  startLivePlayback();
}

/* ------------------------------------------------------------------ */
/* catalogo de VOD (filmes / series)                                   */
/* ------------------------------------------------------------------ */

/** A aba ativa e de VOD (filmes ou series)? */
function isVodKind(kind = state.kind) {
  return kind === 'movie' || kind === 'series';
}

/**
 * Aplica o layout da aba ativa.
 *
 * Em Filmes/Series o conteudo e um catalogo de capas: o player (stage) e a
 * lista de linhas saem da tela. Ao escolher um item, o player volta em tela
 * cheia (classe "playing") e o botao "← Catalogo" devolve a navegacao.
 */
function applyKindLayout() {
  closeVodDetail();
  const vod = isVodKind();
  els.mainLayout.classList.toggle('vod', vod);
  // O icone do vazio muda conforme a aba: claquete em Filmes, pilha de
  // episodios com play em Series.
  if (els.empty) els.empty.dataset.kind = state.kind;
  // Saindo do player em tela cheia: encerra o stream. Sem isso o video
  // continuaria consumindo a conexao do provedor com a tela trocada.
  if (els.mainLayout.classList.contains('playing')) stopPlayback('Playback parado.');
  // Saindo da aba Canais para um catalogo de VOD: a transmissao ao vivo
  // tambem para (o catalogo ocupa a tela e o provedor limita conexoes
  // simultaneas).
  if (isVodKind() && player.currentChannel) stopPlayback('Playback parado.');
  els.mainLayout.classList.remove('playing');
  els.stageBar.hidden = true;
  els.channels.hidden = vod;
  els.catalog.hidden = !vod;
  // A grade do catalogo ganha largura junto com a aba: recalcula as colunas
  // (no maximo 10 cartoes por linha).
  syncVodColumns(els.catalog, VOD_MIN_CARD);
  // No proximo quadro a area ja tem a largura definitiva: uma aba em segundo
  // plano so calcula o layout quando volta para a frente.
  requestAnimationFrame(() => syncVodColumns(els.catalog, VOD_MIN_CARD));
}

/** Entra no modo player de VOD (o catalogo cede lugar ao video). */
function enterVodPlayer() {
  if (!isVodKind()) return;
  els.mainLayout.classList.add('playing');
  els.stageBar.hidden = false;
  // O botao de voltar devolve para a pagina de detalhes do item (quando o
  // playback veio de la) ou para o catalogo.
  const temDetalhes = Boolean(state.vodContexto);
  els.backCatalog.textContent = temDetalhes ? '← Detalhes' : '← Catálogo';
  els.backCatalog.title = temDetalhes ? 'Voltar para a página de detalhes' : 'Voltar ao catálogo';
}

/**
 * Volta do player de VOD para a pagina de detalhes do item.
 *
 * O destino padrao do "voltar" e a pagina de informacoes do filme/serie
 * (de la o usuario escolhe outro episodio ou volta ao catalogo). Sem
 * contexto, volta ao catalogo.
 */
function voltarParaDetalhes() {
  const contexto = state.vodContexto;
  leaveVodPlayer();
  if (!contexto) {
    toast('De volta ao catálogo.');
    return;
  }
  // Ja esta na pagina de detalhes: nao abre de novo.
  if (state.vodDetail.aberto && state.vodDetail.id === contexto.id) return;
  openVodDetail(contexto, state.vodContextoDaBusca);
}

/** Volta do player de VOD para o catalogo (encerra a reproducao). */
function leaveVodPlayer() {
  if (!els.mainLayout.classList.contains('playing')) return;
  els.mainLayout.classList.remove('playing');
  els.stageBar.hidden = true;
  stopPlayback('Playback parado.');
}

/**
 * O palco so mostra conteudo quando ha algo selecionado.
 *
 * Sem escolha, a coluna do player fica realmente vazia (sem o video, sem o
 * aviso "Nenhum canal selecionado" e sem o painel de Programacao).
 */
function updateStageState() {
  els.stage.classList.toggle('vazia', !state.current);
}

/* ------------------------------------------------------------------ */
/* grade do catalogo: no maximo 10 cartoes por linha                    */
/* ------------------------------------------------------------------ */

/** Teto de cartoes por linha no catalogo de filmes/series. */
const VOD_MAX_COLS = 10;
/**
 * Largura minima de um cartao no catalogo (abaixo disso a linha aperta).
 *
 * 180 px e o piso que deixa a capa legivel no PC (mouse e teclado, nao TV):
 * em 1920 px cabem 8 colunas (~189 px por cartao), em 1366 px cabem 5 — e o
 * teto de 10 so aparece em telas muito largas (2560 px+), onde a coluna
 * realmente da para dividir. Com o piso antigo de 132 px, 1920 px entregava
 * 10 colunas de ~149 px: cobria a tela de capas, mas o titulo (duas linhas)
 * e o poster ficavam pequenos.
 */
const VOD_MIN_CARD = 180;
/** Espacamento entre cartoes (o mesmo do CSS). */
const VOD_GAP = 14;

/**
 * Publica quantos cartoes cabem por linha no catalogo.
 *
 * O teto e 10 cartoes por linha; em telas estreitas o numero de colunas cai
 * para a capa continuar legivel. Como as colunas dividem a largura em partes
 * iguais, todas as linhas ficam do mesmo tamanho (so a ultima fica
 * incompleta) — nada "pula" de linha no meio da grade.
 *
 * @param {HTMLElement} container grade que recebe o valor
 * @param {number} minCard largura minima de um cartao (0 = sem minimo)
 * @param {number} maxCols teto de cartoes por linha
 */
function syncVodColumns(container, minCard, maxCols = VOD_MAX_COLS) {
  if (!container) return;
  const styles = getComputedStyle(container);
  const width = container.clientWidth
    - (parseFloat(styles.paddingLeft) || 0)
    - (parseFloat(styles.paddingRight) || 0);
  // Container escondido (display:none): a largura e 0 e nao da para calcular.
  // O ResizeObserver chama de novo quando ele aparece na tela.
  if (!(width > 0)) return;
  const cols = Math.max(1, Math.min(
    maxCols,
    Math.floor((width + VOD_GAP) / (minCard + VOD_GAP)),
  ));
  const value = String(cols);
  if (container.style.getPropertyValue('--vod-cols') === value) return;
  container.style.setProperty('--vod-cols', value);
}

/**
 * Recalcula as colunas quando a area do catalogo muda de tamanho: janela
 * redimensionada, aba trocada, pagina de busca aberta.
 */
function watchVodColumns() {
  syncVodColumns(els.catalog, VOD_MIN_CARD);
  // A pagina de pesquisa nao usa colunas: os resultados ficam em uma FAIXA
  // horizontal (uma linha so, com barra de deslizamento).
  // A previa dos canais, ao contrario, se ajusta a largura da janela.
  reajustarPrevia();
  ajustarGradeBusca();
}

// Observadores guardos no modulo: sem esta referencia, ninguem pode chamar
// `disconnect()` — e o ResizeObserver ficaria observando containers para
// sempre, mesmo que a arvore de elementos que ele observa fosse trocada.
let vodColumnObserver = null;
let pararVodColumnWatcher = null;

function startVodColumnWatcher() {
  if (pararVodColumnWatcher) return; // ja' esta observando
  watchVodColumns();
  // Redimensionar a janela e voltar para a aba tambem mudam a largura da
  // area do catalogo. Os dois entram na lista unica (com throttle), em vez de
  // um segundo listener solto de `resize`.
  const sairDoResize = aoRedimensionar(watchVodColumns);
  const sairDaVisibilidade = () => {
    if (!document.hidden) watchVodColumns();
  };
  document.addEventListener('visibilitychange', sairDaVisibilidade);

  let desconectarObserver = () => {};
  if (typeof ResizeObserver !== 'undefined') {
    // O callback so' agenda para o proximo quadro: alterar layout dentro do
    // proprio callback faz o navegador disparar "ResizeObserver loop".
    let observerNoQuadro = false;
    const agendarWatch = () => {
      if (observerNoQuadro) return;
      observerNoQuadro = true;
      const rodar = () => {
        observerNoQuadro = false;
        watchVodColumns();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(rodar);
      else setTimeout(rodar, 16);
    };
    vodColumnObserver = new ResizeObserver(agendarWatch);
    vodColumnObserver.observe(els.catalog);
    vodColumnObserver.observe(els.vodMovies);
    vodColumnObserver.observe(els.vodSeries);
    // A faixa dos canais da previa tambem muda de largura (ela e' a que se
    // ajusta a quantidade de cartoes).
    vodColumnObserver.observe(els.vodChannels);
    desconectarObserver = () => {
      if (vodColumnObserver) vodColumnObserver.disconnect();
      vodColumnObserver = null;
    };
  }

  pararVodColumnWatcher = () => {
    sairDoResize();
    document.removeEventListener('visibilitychange', sairDaVisibilidade);
    desconectarObserver();
    pararVodColumnWatcher = null;
  };
}

/* ------------------------------------------------------------------ */
/* telas (inicial / biblioteca / configuracoes)                         */
/* ------------------------------------------------------------------ */

let previousView = 'main';
// Canal que estava em cena quando a busca abriu: voltar para a biblioteca
// retoma a reproducao de onde parou (a busca para o stream para liberar a
// conexao do provedor).
let retomarAoVoltar = null;

/**
 * Encerra o playback e libera a conexao com o provedor.
 *
 * Sem isso, voltar para a tela inicial deixava o stream MPEG-TS/HLS rodando
 * em segundo plano (o <video> some da tela, mas continua consumindo dados e
 * ocupando uma das poucas conexoes simultaneas do provedor) — a proxima
 * transmissao entao sofria com "conexao recusada".
 */
function stopPlayback(message = 'Playback parado.') {
  if (!player.currentChannel) return;
  player.stop();
  statusPlayer(message);
}

// Ordem das telas na barra do topo (esquerda -> direita). Serve para a tela
// nova entrar deslizando do lado certo, como a pilula que desliza entre os
// itens da navegacao.
const ORDEM_DAS_TELAS = { home: 0, main: 1, settings: 2 };

/** Direcao do deslizamento na troca de telas: 'direita' (avancando) ou
 *  'esquerda' (voltando); '' quando a tela nao mudou. */
function direcaoDaTroca(de, para) {
  if (!de || de === para) return '';
  // A busca desliza NO SENTIDO CONTRARIO ao resto da navegacao (pedido do
  // usuario): entrar nela desliza para a DIREITA - o conteudo se move para a
  // direita, ou seja, entra pela esquerda (`.tela-entra-esquerda`, que vem de
  // translateX(-26px) e assenta em 0). Sair dela (para a inicial) desliza para
  // a ESQUERDA - o conteudo se move para a esquerda, entrando pela direita
  // (`.tela-entra-direita`).
  if (para === 'search') return 'esquerda';
  if (de === 'search') return 'direita';
  return (ORDEM_DAS_TELAS[para] ?? 0) >= (ORDEM_DAS_TELAS[de] ?? 0) ? 'direita' : 'esquerda';
}

/** Marca a tela que acabou de entrar com a animacao de deslizamento. */
function animarTrocaDeTela(direcao) {
  const alvos = [els.home, els.mainLayout, els.settingsPage, els.searchPage];
  for (const el of alvos) {
    if (!el) continue;
    el.classList.remove('tela-entra-direita', 'tela-entra-esquerda');
  }
  if (!direcao) return;
  let alvo = null;
  if (!els.home.hidden) alvo = els.home;
  else if (!els.searchPage.hidden) alvo = els.searchPage;
  else if (!els.settingsPage.hidden) alvo = els.settingsPage;
  else if (!els.mainLayout.hidden) alvo = els.mainLayout;
  if (!alvo) return;
  alvo.classList.add(direcao === 'direita' ? 'tela-entra-direita' : 'tela-entra-esquerda');
}

/** Exibe uma das telas: 'home' (inicial), 'main' (biblioteca), 'settings', 'search'. */
function showView(view) {
  const viewAnterior = currentView();
  const atHome = view === 'home';
  const atSettings = view === 'settings';
  const atSearch = view === 'search';
  // Sair da biblioteca (e, principalmente, de uma categoria bloqueada
  // desbloqueada) tranca tudo de novo: o PIN nao acompanha a navegacao.
  if (view !== 'main') {
    const estavaBloqueada = Boolean(state.categoriaDesbloqueada);
    trancarCategoriaBloqueada();
    if (estavaBloqueada) {
      els.channels.innerHTML = '';
      els.catalog.innerHTML = '';
    }
  }
  const wasSearch = !els.searchPage.hidden;
  els.home.hidden = !atHome;
  els.mainUi.hidden = atHome || atSearch;
  els.mainLayout.hidden = atSettings;
  els.settingsPage.hidden = !atSettings;
  els.searchPage.hidden = !atSearch;
  // A busca da pagina de busca e' do contexto dela: ao sair, o campo volta a
  // ser o filtro da biblioteca (que e' o que state.query guarda).
  if (wasSearch && !atSearch) els.search.value = state.query;
  // O campo de busca mora na barra do topo, mas recolhido: ele abre quando o
  // usuario pede a busca (lupa ou "/") e fica aberto na pagina de busca, onde
  // e' o que o usuario esta usando.
  if (atSearch) expandirBusca(false);
  else if (wasSearch || atHome || atSettings) recolherBusca();
  // A barra do topo e' o cabecalho do app: ela fica na tela inicial, na
  // biblioteca e na pagina de busca (la ela e' o proprio campo de busca).
  // A navegacao (Inicio / Canais / Filmes / Series / Ajustes) e' a
  // mesma em todas as telas: nas Configuracoes (sem biblioteca em cena) elas
  // continuam visiveis e levam de volta a biblioteca quando o usuario escolhe.
  // O botao da lupa troca de icone com o estado da busca (lupa fechada,
  // seta de "voltar" com o campo aberto): quem cuida disso e' o proprio
  // campo, em expandirBusca/recolherBusca.
  syncKindTabs();
  // A tela inicial, a de Configuracoes e a de busca escondem o player: o
  // stream ficaria rodando em segundo plano, gastando a conexao do provedor.
  if (atHome || atSettings || atSearch) {
    // Lembra o que estava no ar so quando a causa for a busca (pedido do
    // usuario: voltar deve retomar). Home/configuracoes param mesmo.
    retomarAoVoltar = atSearch && player.currentChannel ? player.currentChannel : null;
    stopPlayback();
    // A grade/catalogo saiu de cena: capas agendadas ou em retentativa nao
    // precisam continuar consumindo conexoes do provedor.
    cancelarCoversVod();
  }
  // Voltando da tela inicial/de busca: o player de VOD em tela cheia cede
  // lugar de novo ao catalogo (o catalogo e o estado padrao das abas VOD).
  if (view === 'main') {
    els.mainLayout.classList.remove('playing');
    els.stageBar.hidden = true;
    applyKindLayout();
    // Voltando da busca para a biblioteca: retoma o que estava tocando.
    if (viewAnterior === 'search' && retomarAoVoltar) {
      const alvo = retomarAoVoltar;
      retomarAoVoltar = null;
      statusPlayer('');
      playChannel(alvo);
    } else if (!player.currentChannel && els.overlayText.textContent === 'Playback parado.') {
      // Nao ha o que retomar: sai o aviso de que o playback parou, para o
      // player nao parecer quebrado.
      statusPlayer('');
    }
  }
  // A tela inicial e um catalogo: montar as secoes sempre que ela entra em
  // cena (o progresso e os favoritos podem ter mudado).
  if (atHome) renderHome();
  if (atSettings) {
    renderSettings();
    // As playlists moram dentro das Configuracoes: a lista e' redesenhada a
    // cada entrada (o que foi salvo/removido aparece atualizado).
    renderPlaylists();
  }
  // Depois de todas as telas ajustadas: a que entrou desliza na direcao da
  // topbar (da direita quando avanca na navegacao, da esquerda quando volta).
  animarTrocaDeTela(direcaoDaTroca(viewAnterior, view));
  // Voltando para a biblioteca numa categoria bloqueada, o PIN e' exigido de
  // novo; e se as categorias bloqueadas mudaram, a lista e' refeita. O
  // microtask deixa os chamadores que trocam a categoria/aba logo depois de
  // showView('main') definirem o estado antes de recarregar.
  if (view === 'main' && viewAnterior !== 'main') {
    queueMicrotask(() => {
      if (currentView() !== 'main') return;
      if (state.loading) return;
      const bloqueada = categoriaBloqueada(state.kind, state.group);
      const precisa = recarregarBiblioteca || (bloqueada && state.categoriaDesbloqueada !== state.group);
      if (!precisa) return;
      recarregarBiblioteca = false;
      els.channels.innerHTML = '';
      els.catalog.innerHTML = '';
      loadChannels({ reset: true });
    });
  }
}

function currentView() {
  if (!els.settingsPage.hidden) return 'settings';
  if (!els.searchPage.hidden) return 'search';
  if (!els.mainUi.hidden) return 'main';
  return 'home';
}

/* ------------------------------------------------------------------ */
/* tela inicial: marca + validade                                       */
/* ------------------------------------------------------------------ */
//
// A tela inicial nao tem destaque nem cartoes: a logo "nox" abre a coluna e,
// no rodape, fica a validade da playlist. Sem playlist carregada, a tela
// mostra o aviso com o caminho para as Configuracoes. O que nao e catalogo
// (playlists e ajustes) mora atras do botao "Ajustes" da barra.

/** A tela inicial ja pediu a playlist (evita dois downloads). */
let homePediuPlaylist = false;

/**
 * Prepara a tela inicial.
 *
 * A URL guardada no navegador ja e a escolha do usuario: a tela pede a
 * playlist ao servidor (que ja a tem em cache) em vez de exigir mais um
 * clique. A propria carga chama renderHome() no fim.
 */
function renderHome() {
  if (els.home.hidden) return;
  renderAccountInfo();
  // A versao do app (canto inferior esquerdo) — some com a tela inicial e
  // volta quando ela entra de novo.
  renderVersao();

  if (state.groups.length) {
    els.homeSecoes.replaceChildren();
    // As faixas (Filmes adicionados, Series adicionadas).
    // O carregamento vem primeiro: ele limpa o cache da playlist anterior
    // antes do desenho, entao a tela nao mostra um instante as faixas do
    // provedor que ficou para tras.
    carregarFaixasHome();
    renderFaixasHome();
    return;
  }

  // Sem playlist em memoria a tela mostra o aviso (ou o carregamento) — a
  // marca e a validade continuam no lugar.
  const stored = readStored(STORE.playlist, '');
  if (!stored) {
    els.homeSecoes.replaceChildren(vaziaHome());
    els.homeFaixas.replaceChildren();
    return;
  }
  els.homeSecoes.replaceChildren(carregandoHome());
  if (homePediuPlaylist) return;
  homePediuPlaylist = true;
  loadPlaylist(stored).then((ok) => {
    homePediuPlaylist = false;
    if (ok) return; // a propria carga chama renderHome() no fim
    els.homeSecoes.replaceChildren(vaziaHome('Não foi possível carregar a playlist. Tente de novo em Configurações.'));
  }).catch(() => { homePediuPlaylist = false; });
}

/* ------------------------------------------------------------------ */
/* tela inicial: as faixas horizontais                                  */
/* ------------------------------------------------------------------ */
//
// A tela inicial tem duas faixas, cada uma com 10 cartoes:
//
//   Filmes adicionados   - o fim do catalogo de filmes do provedor;
//   Series adicionadas   — o fim do catalogo de series do provedor.
//
// Os cartoes sao os mesmos do catalogo de Filmes/Series (capa + nome): o
// clique abre a pagina de detalhes do titulo.

/** Quantos cartoes cada faixa mostra no maximo (sem setas, sem barra e sem degradê). */
const HOME_FAIXA_ITENS = 10;

/**
 * Largura minima do cartao das faixas da home.
 *
 * A regra pedida e' nao encolher o cartao: quando a tela e' estreita (ou a
 * altura apertada), a faixa mostra MENOS cartoes em vez de deixar os 10 com
 * tamanho ilegivel. O valor fica acima do minimo antigo (72px) para o poster
 * continuar legivel.
 */
const HOME_CARTAO_MIN = 150;

/**
 * Fator de largura do cartao destaque (o primeiro da faixa).
 *
 * O cartao normal e' 2:3 (altura = largura * 3/2). O destaque e' 16:9 com a
 * MESMA altura, logo a largura e' (3/2) / (9/16) = 8/3 vezes a do normal. Assim
 * os dois ficam alinhados embaixo e o destaque e' horizontal de verdade.
 */
const HOME_DESTAQUE_FATOR = 8 / 3;

/** Cache das artes dos destaques ja buscados (id -> { fundo, capa }). */
const fundosHome = new Map();
/** Requisicoes de backdrop em voo (id -> Promise): evita repetir a mesma
 *  consulta quando a home e' redesenhada antes de a primeira responder. */
const fundosHomeEmAlta = new Map();

/** Numero usado para dar um id unico ao trilho de cada faixa. */
let homeFaixaNumero = 0;

/** Quantos cartoes (incluindo o destaque) a faixa da home mostra agora. */
let homeCartoesVisiveis = HOME_FAIXA_ITENS;

/**
 * O que as faixas precisam do servidor (guardado por playlist).
 *
 * As duas faixas vem do catalogo do provedor. Tudo fica guardado para a
 * tela nao pedir de novo a cada visita.
 */
let homeFaixas = {
  url: '',
  carregando: false,
  prontas: false,
  filmes: [],
  series: [],
};

/** Geracao do carregamento: uma resposta antiga nao escreve por cima da nova. */
let homeFaixasGeracao = 0;

/**
 * Registro dos titulos ja desenhados numa lista.
 *
 * A chave e' o titulo sem ano (sem acento, pontuacao e tags). O registro
 * guarda os anos que apareceram para cada titulo: quando a mesma obra
 * homonima aparece com anos diferentes ("Herois de Guerra (2006)" e "Herois
 * de Guerra (2019)"), o ano volta no titulo dos cartoes — sem ele, seriam
 * dois cartoes com o mesmo nome.
 *
 * @returns {object} registro com marca/limpa
 */
function criarRegistroTitulos() {
  const porBase = new Map(); // base -> { anos: Set, cartoes: [] }
  return {
    /**
     * Marca um cartao desenhado.
     *
     * @param {string} base titulo sem ano
     * @param {string} ano ano do titulo (ou '')
     * @param {string} nome titulo original (para remontar o rotulo)
     * @param {HTMLElement} label elemento com o texto do cartao
     */
    marca(base, ano, nome, label) {
      if (!base || !label) return;
      let entrada = porBase.get(base);
      if (!entrada) {
        entrada = { anos: new Set(), cartoes: [] };
        porBase.set(base, entrada);
      }
      if (ano) entrada.anos.add(ano);
      entrada.cartoes.push({ nome, ano, label });
      // Obras homonimas de anos diferentes: o ano volta no titulo.
      if (entrada.anos.size > 1) {
        for (const item of entrada.cartoes) {
          if (!item.ano) continue;
          item.label.textContent = `${tituloExibido(item.nome)} (${item.ano})`;
        }
      }
    },
    /** Esquece tudo (nova busca / novo catalogo). */
    limpa() {
      porBase.clear();
    },
  };
}

/**
 * Adicionados recentemente: o inicio do catalogo, separado por tipo.
 *
 * A playlist do provedor vem na ordem em que os titulos entraram (do mais
 * antigo para o mais recente). O servidor pagina o catalogo de Filmes/Series
 * do mais recente para o mais antigo, entao a primeira pagina ja' e' a faixa
 * de adicionados.
 *
 * @returns {Promise<{filmes: Array, series: Array}>} as duas faixas
 */
async function itensAdicionados() {
  const tipos = ['movie', 'series'];
  const caudas = await Promise.all(tipos.map(async (type) => {
    // Uma pagina um pouco maior que a faixa: o dedupe de versoes
    // (dublado/legendado, HD/4K) descarta alguns cartoes.
    const pagina = await api.channels({
      group: '__all__',
      type,
      offset: 0,
      limit: 24,
      exclude: (readBlockedCategories()[type] || []).join(','),
    }).catch(() => null);
    // O conteudo das categorias bloqueadas fica fora da tela inicial.
    return dedupePorTitulo((pagina && pagina.items) || []).slice(0, HOME_FAIXA_ITENS);
  }));
  return { filmes: caudas[0], series: caudas[1] };
}



/**
 * Busca (uma vez por playlist) o que as faixas precisam do servidor.
 */
async function carregarFaixasHome() {
  const url = readStored(STORE.playlist, '');
  if (!url || !state.groups.length) {
    homeFaixas = {
      url: '',
      carregando: false,
      prontas: false,
      filmes: [],
      series: [],
    };
    return;
  }
  if (homeFaixas.url === url && (homeFaixas.prontas || homeFaixas.carregando)) return;
  const geracao = ++homeFaixasGeracao;
  homeFaixas = {
    url,
    carregando: true,
    prontas: false,
    filmes: [],
    series: [],
  };
  // So o catalogo do provedor alimenta as faixas da home. A retomada de onde
  // parou continua existindo na aba Filmes/Series ("Continue Assistindo"),
  // mas nao ocupa mais espaco na tela inicial.
  const adicionados = await itensAdicionados().catch(() => ({ filmes: [], series: [] }));
  if (geracao !== homeFaixasGeracao) return;
  homeFaixas.carregando = false;
  homeFaixas.prontas = true;
  homeFaixas.filmes = adicionados.filmes;
  homeFaixas.series = adicionados.series;
  if (!els.home.hidden) renderFaixasHome();
}

/**
 * Aplica a capa horizontal (backdrop) da API ao cartao destaque de uma faixa.
 *
 * O backdrop vem de `/api/vod/info` (campo `fundo`) e nao existe na lista da
 * home, entao e' buscado sob demanda e guardado em cache (`fundosHome`) - sem o
 * cache, a consulta do provedor se repetiria a cada redesenho. Enquanto a
 * resposta nao chega, o cartao segue com o poster normal (logo/placeholder).
 *
 * @param {HTMLElement} card cartao destaque (ja com a classe de largura)
 * @param {object} item canal da home (movie/series)
 */
/**
 * Busca o backdrop (capa horizontal) de um titulo, repetindo em caso de falha.
 *
 * Na abertura da home as consultas de capas e a do destaque dividem as
 * conexoes do provedor; uma delas pode esbarrar no limite e devolver erro. Sem
 * repeticao, o destaque ficaria sem arte para sempre (a primeira falha nao
 * tenta de novo). O resultado bom fica no cache (`fundosHome`).
 *
 * @param {string} id canal do titulo
 * @param {number} [tentativa] controle interno da repeticao
 * @returns {Promise<{fundo: string, capa: string}>} as urls ('' quando falha)
 */
function buscarFundoHome(id, tentativa = 0) {
  const repetir = () => (tentativa >= 2
    ? { fundo: '', capa: '' }
    : new Promise((resolve) => setTimeout(resolve, 1200 * (tentativa + 1)))
      .then(() => buscarFundoHome(id, tentativa + 1)));
  return api.vodInfo(id).then((resposta) => {
    const detalhe = (resposta && resposta.detail) || {};
    const fundo = String(detalhe.fundo || '').trim();
    const capa = String(detalhe.capa || '').trim();
    if (fundo || capa) {
      const valor = { fundo, capa };
      fundosHome.set(id, valor);
      return valor;
    }
    return repetir();
  }).catch(() => repetir());
}

function aplicarFundoDestaque(card, item) {
  const poster = card && card.querySelector('.vod-poster');
  if (!poster || !item || !item.id) return;
  const id = item.id;
  const aplicar = ({ fundo, capa }) => {
    // Cadeia de imagens do destaque: backdrop horizontal -> capa (poster) ->
    // logo da M3U. Alguma pode voltar fora do ar (502 e comum em cadastros
    // velhos); a primeira que carregar vence, entao o cartao nunca fica vazio.
    const opcoes = [fundo, capa, item.logo ? thumbImage(item.logo) : ''].filter(Boolean);
    const colocar = (url) => {
      let img = poster.querySelector('img');
      if (!img) {
        img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.loading = 'eager';
        observarCapaVod(img, poster);
        poster.appendChild(img);
      }
      if (img.getAttribute('src') !== url) img.src = url;
    };
    // Valida cada url com um Image() antes de usar: se o proprio <img> falhasse,
    // o `error` removeria a imagem e o destaque ficaria sem nada.
    const tentar = (indice) => {
      if (indice >= opcoes.length) return; // nada carregou: segue o placeholder
      const teste = new Image();
      teste.referrerPolicy = 'no-referrer';
      teste.onload = () => colocar(opcoes[indice]);
      teste.onerror = () => tentar(indice + 1);
      teste.src = opcoes[indice];
    };
    tentar(0);
  };
  const guardado = fundosHome.get(id);
  if (guardado) { aplicar(guardado); return; }
  // Sem checar `isConnected`: no caminho com cache o `aplicar` roda de forma
  // sincrona, enquanto o cartao ainda esta no fragmento (ainda nao conectado).
  // Aplicar a um cartao substituido depois e' inofensivo (ele sai de cena).
  if (!fundosHomeEmAlta.has(id)) fundosHomeEmAlta.set(id, buscarFundoHome(id));
  fundosHomeEmAlta.get(id).then((valor) => {
    fundosHomeEmAlta.delete(id);
    aplicar(valor);
  });
}

/**
 * Uma faixa horizontal: o titulo e o trilho de cartoes.
 *
 * @param {string} titulo nome da faixa
 * @param {Array} itens itens do catalogo
 * @param {string} tipo aba que o "Ver tudo" abre ('movie'|'series')
 * @param {boolean} [mostrarVerTudo] mostra o "Ver tudo"? (padrao: sim)
 * @returns {HTMLElement} a secao da faixa
 */
function faixaHome(titulo, itens, tipo, mostrarVerTudo = true) {
  const secao = document.createElement('section');
  secao.className = 'home-faixa';
  const cabecalho = document.createElement('div');
  cabecalho.className = 'home-faixa-head';
  const nome = document.createElement('h2');
  nome.className = 'home-faixa-titulo';
  nome.textContent = titulo;
  cabecalho.appendChild(nome);
  // "Ver tudo": a porta de entrada da faixa para o catalogo inteiro do
  // tipo (a mesma aba que o clique num cartao abre os detalhes).
  if (mostrarVerTudo) {
    const verTudo = document.createElement('button');
    verTudo.type = 'button';
    verTudo.className = 'home-faixa-mais';
    verTudo.textContent = 'Ver tudo';
    verTudo.setAttribute('aria-label', `Ver tudo: ${titulo}`);
    verTudo.addEventListener('click', () => abrirCatalogo(tipo));
    cabecalho.appendChild(verTudo);
  }
  const trilho = document.createElement('div');
  trilho.className = 'home-faixa-trilho vod-grid';
  trilho.id = `home-faixa-trilho-${++homeFaixaNumero}`;
  for (const item of itens) {
    trilho.appendChild(buildVodCard(item, abrirDaHome));
  }
  // O primeiro cartao da faixa e' o destaque: horizontal (16:9), com a capa
  // horizontal (backdrop) que a API fornece. A largura e' so' CSS; a quantidade
  // dos cartoes normais ja' desconta o espaco do destaque.
  const destaque = trilho.firstElementChild;
  if (destaque && itens.length) {
    destaque.classList.add('vod-card--destaque');
    aplicarFundoDestaque(destaque, itens[0]);
  }

  // Sem setas, sem barra de rolagem e sem degradê: a faixa mostra os cartoes
  // que cabem na largura (a quantidade acompanha a tela; o tamanho vem do JS).
  secao.append(cabecalho, trilho);
  return secao;
}

/**
 * Abre a aba de catalogo (Filmes/Series) do item indicado.
 *
 * `setKind` ja reabre o ponto de partida quando ja estamos na aba (como
 * clicar na aba no topo), em vez de manter os filtros que estavam ativos;
 * numa aba diferente, troca para ela.
 */
function abrirCatalogo(tipo) {
  showView('main');
  setKind(tipo);
}

/**
 * Distribui cartoes numa faixa para preencher a largura disponivel.
 *
 * O numero de cartoes e' o maior que ainda respeita o piso de largura; a
 * largura de cada cartao e' calculada para os cartoes + espacos ocuparem a
 * faixa inteira, sem sobra no fim. Quando ha destaque, ele conta como
 * `HOME_DESTAQUE_FATOR` larguras de um cartao normal (16:9 na mesma altura),
 * entao o destaque nunca precisa ser esticado para preencher a linha.
 *
 * @param {number} largura largura util do trilho
 * @param {number} gap espaco entre cartoes
 * @param {object} [opcoes]
 * @param {boolean} [opcoes.destaque] o primeiro cartao e' destaque 16:9?
 * @param {number} [opcoes.maxCartoes] teto de cartoes na faixa
 * @param {number} [opcoes.minLargura] piso de largura do cartao normal
 * @param {number} [opcoes.maxLargura] teto de largura (altura disponivel)
 * @returns {{ quantidade: number, largura: number }}
 */
function distribuirCartoesFaixa(largura, gap, {
  destaque = false,
  maxCartoes = HOME_FAIXA_ITENS,
  minLargura = HOME_CARTAO_MIN,
  maxLargura = Infinity,
} = {}) {
  const fator = destaque ? HOME_DESTAQUE_FATOR : 1;
  const maximo = Math.max(1, Math.floor(maxCartoes));
  const teto = Math.max(minLargura, maxLargura);
  const espaco = Math.max(0, gap);
  let escolha = { quantidade: 1, largura: Math.min(minLargura, teto) };
  for (let n = 1; n <= maximo; n += 1) {
    // n cartoes = 1 destaque (se houver) + (n - 1) normais. Ficamos com a
    // maior quantidade que ainda respeita o piso; o teto de altura so limita
    // a largura final (quando a janela e' baixa, as faixas rolam na vertical).
    const larguraCartao = (largura - espaco * (n - 1)) / (fator + (n - 1));
    if (!(larguraCartao >= minLargura)) break;
    escolha = {
      quantidade: n,
      largura: Math.min(larguraCartao, teto),
    };
  }
  return escolha;
}

/**
 * Mede o espaco que as faixas gastam alem dos cartoes e o teto de largura
 * que a altura da janela permite (para as faixas caberem sem rolagem).
 *
 * @param {number} quantas quantas faixas vao aparecer
 * @returns {{ larguraTrilho: number, colGap: number, maxLargura: number }}
 */
function limitesFaixaHome(quantas) {
  // A altura da home nao depende do tamanho dos cartoes (ela e' a area que
  // sobrou da janela), entao o calculo nao se realimenta.
  const altura = (els.home && els.home.clientHeight) || window.innerHeight;
  const estilo = els.home ? getComputedStyle(els.home) : null;
  const paddingVertical = estilo
    ? (Number.parseFloat(estilo.paddingTop) || 0) + (Number.parseFloat(estilo.paddingBottom) || 0)
    : 32;
  // O rodape (validade da playlist) nao e' faixa: ele nao pode entrar na
  // conta dos cartoes.
  const rodape = (els.homeConta && !els.homeConta.hidden ? els.homeConta.offsetHeight : 0) + 18;
  const disponivel = Math.max(220, altura - paddingVertical - rodape);
  const entre = Number.parseFloat(getComputedStyle(els.homeFaixas).rowGap) || 0;

  // Mede o que cada faixa gasta alem do cartao: titulo, espacamento ate o
  // trilho, respiro inferior e barra horizontal. O gasto NAO e' igual em
  // todas: as faixas com poucos itens nao rolam e nao mostram barra. Por isso
  // o gasto e' somado faixa a faixa.
  let gasto = 0;
  for (const faixa of els.homeFaixas.querySelectorAll('.home-faixa')) {
    const titulo = faixa.querySelector('.home-faixa-titulo');
    const trilho = faixa.querySelector('.home-faixa-trilho');
    gasto += titulo ? titulo.getBoundingClientRect().height : 19;
    gasto += Number.parseFloat(getComputedStyle(faixa).rowGap) || 0;
    gasto += trilho
      ? (Number.parseFloat(getComputedStyle(trilho).paddingBottom) || 0)
        + Math.max(0, trilho.offsetHeight - trilho.clientHeight)
      : 2;
  }
  const alturaCartao = (disponivel
    - entre * Math.max(0, quantas - 1)
    - gasto) / Math.max(1, quantas);
  const larguraTrilho = (els.homeFaixas && els.homeFaixas.clientWidth) || window.innerWidth;
  const medida = els.homeFaixas && els.homeFaixas.querySelector('.home-faixa-trilho');
  const colGap = medida
    ? (Number.parseFloat(getComputedStyle(medida).columnGap) || 14)
    : 14;
  const alturaBaseada = Math.max(80, (alturaCartao * 2) / 3);
  return { larguraTrilho, colGap, maxLargura: Math.max(HOME_CARTAO_MIN, alturaBaseada) };
}

/**
 * Calcula o layout das faixas da home: largura dos cartoes (e do destaque,
 * sempre 16:9 na mesma altura) e quantos cartoes cabem preenchendo a linha.
 *
 * @param {number} quantas quantas faixas vao aparecer
 * @returns {{ quantidade: number, cartao: number, destaqueLargura: number, destaqueAltura: number }}
 */
function layoutFaixasHome(quantas) {
  const { larguraTrilho, colGap, maxLargura } = limitesFaixaHome(quantas);
  const escolha = distribuirCartoesFaixa(larguraTrilho, colGap, {
    destaque: true,
    maxCartoes: HOME_FAIXA_ITENS,
    minLargura: HOME_CARTAO_MIN,
    maxLargura,
  });
  return {
    quantidade: escolha.quantidade,
    cartao: escolha.largura,
    destaqueLargura: escolha.largura * HOME_DESTAQUE_FATOR,
    destaqueAltura: escolha.largura * 1.5,
  };
}

/**
 * Ajusta a quantidade de cartoes das faixas da home.
 *
 * O primeiro cartao (destaque) fica sempre visivel, e os cartoes normais
 * seguintes sao escondidos a partir da quantidade calculada em
 * `layoutFaixasHome` (que ja preenche a linha sem esticar o destaque).
 */
function ajustarQuantidadeCartoesHome() {
  if (!els.homeFaixas) return;
  const normais = Math.max(0, homeCartoesVisiveis - 1);
  for (const faixa of els.homeFaixas.querySelectorAll('.home-faixa')) {
    const trilho = faixa.querySelector('.home-faixa-trilho');
    if (!trilho) continue;
    const cartoes = trilho.children;
    for (let i = 0; i < cartoes.length; i += 1) {
      cartoes[i].hidden = i === 0 ? false : i - 1 >= normais;
    }
  }
}

/** Desenha as faixas da tela inicial (com o que ja esta em cache). */
function renderFaixasHome() {
  if (!els.homeFaixas) return;
  const fragment = document.createDocumentFragment();
  if (homeFaixas.filmes.length) {
    fragment.appendChild(faixaHome('Filmes adicionados', homeFaixas.filmes, 'movie'));
  }
  if (homeFaixas.series.length) {
    fragment.appendChild(faixaHome('Séries adicionadas', homeFaixas.series, 'series'));
  }
  els.homeFaixas.replaceChildren(fragment);
  // O cartao encolhe conforme o numero de faixas: assim elas cabem na
  // janela e a tela inicial nao precisa rolar.
  ajustarTamanhoFaixasHome();
  // As capas das series vem do provedor (o logo da playlist repete cartazes
  // errados entre series diferentes).
  agendarCoversVod(els.homeFaixas);
}

/** Repinta as faixas (o historico mudou e os Recomendados mudam junto). */
function refrescarFaixasHome() {
  if (!els.home || els.home.hidden) return;
  renderFaixasHome();
}

/**
 * Ajusta o tamanho do cartao das faixas sem redesenhar elas.
 *
 * Usado quando a janela muda de tamanho: o cartao encolhe (ou cresce) para as
 * faixas continuarem cabendo na tela inicial.
 */
function ajustarTamanhoFaixasHome() {
  if (!els.homeFaixas || !els.home || els.home.hidden) return;
  const quantas = els.homeFaixas.children.length;
  if (!quantas) return;
  // O espaco que uma faixa gasta alem do cartao depende da largura aplicada
  // (a barra horizontal so' aparece quando a faixa rola). Por isso mede,
  // aplica e mede de novo ate' estabilizar — no maximo quatro voltas. Cada
  // leitura de layout no proprio laco forca o navegador a recalcular, entao
  // o resultado nao depende de um quadro de animacao (que nao roda em aba
  // escondida).
  let layout = null;
  for (let volta = 0; volta < 4; volta += 1) {
    layout = layoutFaixasHome(quantas);
    const largura = `${layout.cartao.toFixed(2)}px`;
    const larguraDestaque = `${layout.destaqueLargura.toFixed(2)}px`;
    const alturaDestaque = `${layout.destaqueAltura.toFixed(2)}px`;
    const igual = els.homeFaixas.style.getPropertyValue('--home-cartao') === largura
      && els.homeFaixas.style.getPropertyValue('--home-destaque-largura') === larguraDestaque
      && els.homeFaixas.style.getPropertyValue('--home-destaque-altura') === alturaDestaque;
    if (igual) break;
    els.homeFaixas.style.setProperty('--home-cartao', largura);
    els.homeFaixas.style.setProperty('--home-destaque-largura', larguraDestaque);
    els.homeFaixas.style.setProperty('--home-destaque-altura', alturaDestaque);
  }
  if (layout) homeCartoesVisiveis = layout.quantidade;
  // Depois do tamanho: a quantidade de cartoes visiveis acompanha a tela.
  ajustarQuantidadeCartoesHome();
}

/**
 * Abre o item de uma faixa da tela inicial.
 *
 * O clique leva para a pagina de detalhes do titulo (como no catalogo): a
 * tela inicial e' a porta de entrada; o playback comeca no "Assista agora".
 */
function abrirDaHome(channel) {
  const tipo = channel.type === 'series' ? 'series' : 'movie';
  showView('main');
  if (state.kind !== tipo) setKind(tipo);
  else loadChannels({ reset: true });
  openVodDetail(channel);
}

/** Aviso de tela vazia (sem playlist): o caminho e o botao "Ajustes". */
function vaziaHome(erro = '') {
  const bloco = document.createElement('div');
  bloco.className = 'home-vazia-total';
  const forte = document.createElement('strong');
  forte.textContent = erro ? 'Não foi possível carregar a playlist' : 'Nenhuma playlist carregada';
  const texto = document.createElement('span');
  texto.textContent = erro || 'Adicione uma playlist para começar a assistir.';
  bloco.append(forte, texto);

  // Atalho direto: as playlists moram nas Configuracoes (o botao "Ajustes" da
  // barra); aqui o botao ja abre o formulario de adicionar.
  const botao = document.createElement('button');
  botao.type = 'button';
  botao.className = 'btn primary home-vazia-add';
  botao.textContent = 'Adicionar playlist';
  botao.addEventListener('click', () => {
    openPlaylistsView();
    abrirFormularioPlaylist();
  });
  bloco.appendChild(botao);
  return bloco;
}

/**
 * Carga da tela inicial: faixas de esqueletos (titulo + cartoes), no
 * formato do conteudo que vai chegar. O texto fica num sr-only para o
 * leitor de tela; os placeholders sao aria-hidden.
 */
function carregandoHome() {
  const wrap = document.createElement('div');
  wrap.className = 'home-skeleton';
  wrap.setAttribute('role', 'status');
  const sr = document.createElement('span');
  sr.className = 'sr-only';
  sr.textContent = 'Carregando a playlist…';
  wrap.appendChild(sr);
  for (let faixa = 0; faixa < 2; faixa += 1) {
    const secao = document.createElement('div');
    secao.className = 'home-faixa';
    secao.setAttribute('aria-hidden', 'true');
    const titulo = document.createElement('div');
    titulo.className = 'skeleton skeleton-title';
    const trilho = document.createElement('div');
    trilho.className = 'skeleton-trilho';
    for (let i = 0; i < 10; i += 1) {
      const poster = document.createElement('div');
      poster.className = 'skeleton skeleton-poster';
      trilho.appendChild(poster);
    }
    secao.append(titulo, trilho);
    wrap.appendChild(secao);
  }
  return wrap;
}

/* skeletons reutilizaveis (catalogo e busca): mesmos placeholders da home,
   no formato do conteudo que vai chegar. */

/** Cria um cartao fantasma (2:3) ou uma linha fantasma de canal. */
function skeletonItem(tipo) {
  const el = document.createElement('div');
  el.className = tipo === 'row' ? 'skeleton skeleton-row' : 'skeleton skeleton-card';
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/** Preenche o container com `quantidade` placeholders (substituindo o conteudo). */
function mostrarSkeletons(container, tipo, quantidade) {
  if (!container) return;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < quantidade; i += 1) frag.appendChild(skeletonItem(tipo));
  container.replaceChildren(frag);
}

/** Remove os placeholders de um container, se houver. */
function removerSkeletons(container) {
  if (!container) return;
  container.querySelectorAll('.skeleton').forEach((el) => el.remove());
}

/* ------------------------------------------------------------------ */
/* validade da playlist (rodape da tela inicial)                       */
/* ------------------------------------------------------------------ */

/** Dados da conta do provedor (validade, estado, conexoes). */
let accountInfo = null;
/** Momento da ultima consulta: a validade nao muda a cada minuto. */
let accountFetchedAt = 0;
const ACCOUNT_REFRESH = 5 * 60 * 1000;

/**
 * Ultimo resultado da consulta de validade por URL de playlist.
 *
 * A lista das Configuracoes mostra a data de expiracao no lugar do endereco do
 * servidor. A consulta e' feita sob demanda (quando Configuracoes esta em
 * cena), uma vez por playlist, e reaproveitada por alguns minutos.
 */
const playlistContas = new Map(); // url -> { ok, expiresAt, at }
const playlistContasPromessas = new Map(); // url -> Promise (consulta em voo)
let validadesTimer = null;

/** Texto da linha de validade de um item da lista de playlists. */
function textoValidadeConta(estado) {
  // Enquanto a consulta nao responde, a linha fica vazia (sem texto de espera).
  if (!estado) return '';
  // Falha ao consultar: a linha some em vez de mostrar um aviso.
  if (!estado.ok) return '';
  const expira = estado.expiresAt ? new Date(estado.expiresAt) : null;
  if (expira && !Number.isNaN(expira.getTime())) {
    return expira.toLocaleDateString('pt-BR');
  }
  return 'Ilimitado';
}

/** Aplica o estado da validade numa linha da lista (oculta quando falhou). */
function aplicarValidadeNaLinha(linha, estado) {
  const texto = textoValidadeConta(estado);
  linha.textContent = texto;
  linha.hidden = !texto;
}

/** Repinta as linhas de validade ja' desenhadas para uma playlist. */
function atualizarValidadeNasLinhas(url) {
  if (!els.playlistsList) return;
  const estado = playlistContas.get(url);
  if (!estado) return;
  for (const linha of els.playlistsList.querySelectorAll('.pl-validade')) {
    if (linha.dataset.url === url) aplicarValidadeNaLinha(linha, estado);
  }
}

/**
 * Consulta a validade de uma playlist no servidor (player_api user_info),
 * guarda o resultado e atualiza a lista. Consultas simultaneas da mesma URL
 * reaproveitam a mesma promessa.
 */
function carregarContaPlaylist(url) {
  const salvo = playlistContas.get(url);
  if (salvo && Date.now() - salvo.at < ACCOUNT_REFRESH) return Promise.resolve(salvo);
  const pendente = playlistContasPromessas.get(url);
  if (pendente) return pendente;
  const promessa = api.account(url)
    .then((dados) => ({
      ok: Boolean(dados && dados.ok),
      expiresAt: (dados && dados.expiresAt) || null,
      at: Date.now(),
    }))
    .catch((err) => {
      // Provedor sem credenciais Xtream (M3U comum) nao tem validade a
      // mostrar: e' "sem data", nao uma falha passageira.
      const semCredenciais = /credenciais/i.test((err && err.message) || '');
      return { ok: semCredenciais, expiresAt: null, at: Date.now() };
    })
    .then((estado) => {
      playlistContas.set(url, estado);
      playlistContasPromessas.delete(url);
      atualizarValidadeNasLinhas(url);
      return estado;
    });
  playlistContasPromessas.set(url, promessa);
  return promessa;
}

/** Desenha a linha de validade do item (usa o cache ou mostra carregando). */
function preencherValidadePlaylist(linha, url) {
  linha.dataset.url = url;
  aplicarValidadeNaLinha(linha, playlistContas.get(url));
}

/**
 * Agenda a consulta das validades visiveis. Espera um instante para nao
 * disparar pedidos quando a lista e' apenas redesenhada de passagem (durante
 * a carga de uma playlist, por exemplo) e so' consulta com Configuracoes em
 * cena.
 */
function agendarCargaValidadesPlaylists(atraso = 250) {
  if (validadesTimer) clearTimeout(validadesTimer);
  validadesTimer = setTimeout(() => {
    validadesTimer = null;
    if (!els.settingsPage || els.settingsPage.hidden) return;
    // Enquanto uma playlist carrega, espera terminar: a consulta de validade
    // nao pode virar mais uma conexao em rajada no provedor.
    if (playlistLoading) {
      agendarCargaValidadesPlaylists(1000);
      return;
    }
    for (const entrada of readPlaylists()) {
      const salvo = playlistContas.get(entrada.url);
      if (salvo && Date.now() - salvo.at < ACCOUNT_REFRESH) continue;
      carregarContaPlaylist(entrada.url).catch(() => {});
    }
  }, atraso);
}

/**
 * Busca a validade da playlist e escreve no alto da tela inicial.
 *
 * O servidor consulta `user_info` do provedor (Xtream), que traz a data de
 * expiracao da assinatura. Quando o provedor nao informa expiracao, o aviso
 * diz que a playlist nao tem data de vencimento.
 */
async function updateAccountInfo({ force = false } = {}) {
  if (!els.homeConta) return;
  if (!force && accountFetchedAt && Date.now() - accountFetchedAt < ACCOUNT_REFRESH) {
    renderAccountInfo();
    return;
  }
  accountFetchedAt = Date.now();
  const urlAtiva = readStored(STORE.playlist, '');
  try {
    accountInfo = await api.account(urlAtiva);
  } catch (err) {
    // A validade da conta e' informacao secundaria (nao bloqueia nada): falha
    // nao vai para a tela, mas fica registrada para diagnosticar.
    console.warn('[conta] nao foi possivel consultar a validade:', err && err.message);
    accountInfo = null;
  }
  // A mesma consulta alimenta a linha de validade da playlist nas Configuracoes.
  if (urlAtiva && accountInfo && accountInfo.ok) {
    playlistContas.set(urlAtiva, {
      ok: true,
      expiresAt: accountInfo.expiresAt || null,
      at: Date.now(),
    });
    atualizarValidadeNasLinhas(urlAtiva);
  }
  renderAccountInfo();
}

/**
 * Mostra a versao do app no canto inferior esquerdo da tela inicial.
 *
 * O numero vem do processo principal (window.__noxVersao), porque so' ele sabe
 * a versao real do executavel. Na versao web (Vercel) essa variavel nao existe
 * e o texto simplesmente nao aparece — nao ha build para reportar.
 */
function renderVersao() {
  if (!els.homeVersao) return;
  const versao = window.__noxVersao;
  if (!versao) {
    els.homeVersao.hidden = true;
    return;
  }
  // A tela mostra o "v" junto do numero (v1.2.9), como na tag e na release.
  els.homeVersao.textContent = `v${String(versao).replace(/^v/i, '')}`;
  els.homeVersao.hidden = false;
}

/**
 * Escreve a validade da playlist no rodape da tela inicial.
 *
 * Ficou so' a DATA: o rotulo ("Validade"/"Expirada") e a contagem de dias
 * foram caindo um a um, porque cada um repetia o que o outro ja' dizia e a
 * linha do rodape e' a parte mais discreta da tela.
 */
function renderAccountInfo() {
  const alvos = [els.homeConta].filter(Boolean);
  if (!alvos.length) return;
  for (const alvo of alvos) {
    alvo.replaceChildren();
    alvo.hidden = !(accountInfo && accountInfo.ok);
  }
  // A linha de validade ocupa o rodape da coluna: os cartoes das faixas
  // encolhem para ela caber (a tela inicial nao rola).
  ajustarTamanhoFaixasHome();
  if (!accountInfo || !accountInfo.ok) return;

  const expira = accountInfo.expiresAt ? new Date(accountInfo.expiresAt) : null;
  let texto = 'Ilimitado';
  if (expira && !Number.isNaN(expira.getTime())) {
    texto = expira.toLocaleDateString('pt-BR');
  }
  for (const alvo of alvos) {
    const span = document.createElement('span');
    span.textContent = texto;
    alvo.append(span);
  }
  // A linha de validade acabou de ocupar o rodape: o espaco da coluna mudou,
  // entao os cartoes sao recalculados agora (a leitura de layout no calculo
  // ja' aplica a nova altura).
  ajustarTamanhoFaixasHome();
}

/** Entra na biblioteca pelo tipo de conteudo; carrega a playlist salva se puder. */
function enterApp(kind) {
  // O clique na aba e uma intencao explicita (nao um recarregamento da
  // pagina): por isso nao restaura o "ultimo canal" aqui.
  skipNextRestore = true;
  // A barra do topo e compartilhada com as paginas (Configuracoes, onde
  // ficam as playlists, e a propria tela inicial): escolher uma aba sempre
  // leva para a biblioteca.
  if (currentView() !== 'main') showView('main');
  // setKind() ja sabe o que fazer quando a aba e a mesma (Canais abre na
  // primeira categoria, com o primeiro canal tocando; Filmes/Series voltam
  // a reproduzir) e quando e outra (troca de aba).
  if (KINDS[kind]) setKind(kind);
  // A playlist guardada so e carregada quando o usuario entra numa
  // biblioteca: a tela inicial e um catalogo e nao promete a carga. Sem isto
  // a aba abre vazia (so "Favoritos" e "Visto Recentemente") depois que o
  // servidor reinicia e a playlist em memoria se perde.
  if (!state.groups.length) {
    const stored = readStored(STORE.playlist, '');
    if (stored) loadPlaylist(stored);
  }
}

function openSettingsView() {
  // Recorda a tela de origem para o "Fechar"/Esc retornarem a ela.
  const here = currentView();
  if (here !== 'settings') previousView = here;
  showView('settings');
}

/* ---------------- botao "Ajustes" da barra (Configuracoes) ---------------- */

// Abre as Configuracoes; um segundo clique (com elas em cena) volta para a
// tela de onde o usuario veio, como o Esc.
els.topbarSettings.addEventListener('click', () => {
  if (currentView() === 'settings') {
    showView(previousView === 'settings' ? 'main' : previousView);
    return;
  }
  openSettingsView();
});

els.backHome.addEventListener('click', () => {
  showView('home');
});

// A pilula acompanha o cursor: passar sobre um item da navegacao (ou sobre a
// lupa, onde ela vira um circulo) leva a pilula branca ate ele; sair da barra
// devolve para o item ativo.
if (els.topbarCenter) {
  els.topbarCenter.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const alvo = event.target.closest ? event.target.closest('.nav-item, .topbar-lupa') : null;
    if (alvo) seguirPilulaNoHover(alvo);
  });
  els.topbarCenter.addEventListener('pointerleave', () => {
    seguirPilulaNoHover(null);
  });
}

els.topbarLupa.addEventListener('click', () => {
  // Com o campo aberto o botao virou a seta de "voltar": na pagina de busca
  // ela volta para a tela anterior; na biblioteca, ela recolhe o campo.
  if (!els.searchPage.hidden) {
    showView(previousView === 'main' ? 'main' : 'home');
    return;
  }
  // Com o campo aberto, o clique fecha a busca.
  if (els.topbar.classList.contains('buscando')) {
    recolherBusca();
    els.search.blur();
    return;
  }
  abrirBuscaTopo();
});

/* ------------------------------------------------------------------ */
/* pagina de pesquisa (canais, filmes e series)                         */
/* ------------------------------------------------------------------ */

/**
 * Quantos resultados a busca desenha de cada tipo antes do "Ver todos".
 *
 * A busca antiga desenhava TUDO: um termo de uma letra ("a") virava ~25 mil
 * cartoes, 130 mil nos do DOM e uma faixa de ~2,9 milhoes de pixels. Agora
 * cada tipo abre com um punhado de cartoes (o bastante para reconhecer o
 * resultado) e o resto fica atras do botao "Ver todos", que carrega em lotes.
 */
const BUSCA_MAX = { channels: 30, movies: 40, series: 40 };
/**
 * Quantos itens cada clique em "Ver todos"/"Carregar mais" acrescenta.
 *
 * O lote e' pequeno de proposito: a faixa continua deslizavel na horizontal,
 * mas o DOM e a memoria nao estouram com milhares de cartoes de uma vez.
 */
const BUSCA_LOTE = 100;
/** Maior pagina aceita pela API numa requisicao da busca. */
const BUSCA_PAGINA = 100;
/**
 * Menor termo aceito na busca.
 *
 * Uma letra so casa com meio catalogo (milhares de resultados) e nao ajuda a
 * escolher nada: com duas letras a lista ja' fica util.
 */
const BUSCA_MIN = 2;
/** Dica padrao do campo de busca (sem termo). */
const BUSCA_DICA = 'Digite o nome de um canal, filme ou série para buscar na playlist.';
/** Dica quando o termo ainda e' curto demais para buscar. */
const BUSCA_DICA_CURTA = 'Digite pelo menos 2 caracteres para buscar na playlist.';
/**
 * Quantos itens cada tipo mostra quando o campo de busca esta vazio.
 *
 * Sem termo nao ha busca: a pagina mostra so um pedaco do catalogo (uma
 * previa) — ate 9 canais, 10 filmes e 10 series. Os canais sao os unicos que
 * se ajustam a largura (ver `canaisDaPrevia`): o logo fica do lado esquerdo,
 * entao o cartao precisa de largura para o nome caber — a quantidade que cabe
 * na linha depende da janela (e o app redesenha a faixa quando ela muda).
 */
const BUSCA_PREVIA = { channels: 9, movies: 10, series: 10 };
/** Largura de um cartao de canal da previa (o nome em duas linhas). */
const PREVIA_CANAL_LARGURA = 190;
/** Espaco entre os cartoes da faixa de canais (o mesmo do CSS). */
const PREVIA_CANAL_GAP = 10;

/**
 * Quantos canais a previa mostra (campo de busca vazio).
 *
 * A faixa dos canais nao pode ter barra de deslizamento: os cartoes tem que
 * caber na linha inteira. Como o logo fica do lado esquerdo, cada cartao
 * precisa de ~190 px para o nome caber em duas linhas — entao a quantidade
 * depende da largura da janela (no maximo, os 9 da previa).
 *
 * @returns {number} quantidade de canais que cabem
 */
function canaisDaPrevia() {
  const largura = els.vodChannels.clientWidth || (window.innerWidth - 90);
  const cabem = Math.floor((largura + PREVIA_CANAL_GAP) / (PREVIA_CANAL_LARGURA + PREVIA_CANAL_GAP));
  return Math.max(1, Math.min(BUSCA_PREVIA.channels, cabem));
}

/**
 * Desenha a previa dos canais: so os cartoes que cabem na linha.
 *
 * A faixa enche a linha toda e nunca ganha barra: entao a quantidade de
 * cartoes depende da largura da janela. Os canais ja carregados ficam
 * guardados (`buscaEstado.channels.itens`) — se a janela crescer, a faixa
 * e' redesenhada com mais cartoes, sem pedir de novo ao servidor.
 */
function renderPreviaCanais() {
  const st = buscaEstado.channels;
  const itens = st.itens || [];
  // O `--n` e' a quantidade de cartoes desenhados: a linha divide a largura
  // em partes iguais (sem sobra no fim).
  const n = Math.min(canaisDaPrevia(), itens.length);
  st.exibir = n;
  els.vodChannels.style.setProperty('--n', n);
  renderSearchChannels(itens.slice(0, n), false);
}

/**
 * Redesenha a previa dos canais quando a janela muda de tamanho.
 *
 * A faixa enche a linha toda e nunca ganha barra: entao a quantidade de
 * cartoes depende da largura. Os canais ja carregados sao reaproveitados
 * (nenhuma requisicao nova).
 */
function reajustarPrevia() {
  if (els.searchPage.hidden) return;
  const st = buscaEstado.channels;
  if (!st.previa || !st.itens || !st.itens.length) return;
  const n = Math.min(canaisDaPrevia(), st.itens.length);
  // A quantidade nao mudou: os cartoes ja se ajustam sozinhos (eles dividem
  // a largura em partes iguais), entao nao ha nada para redesenhar.
  if (n === st.exibir) return;
  renderPreviaCanais();
}

/**
 * Layout dos cartoes de filmes/series da pesquisa.
 *
 * Segue o mesmo criterio das faixas da home: a quantidade de cartoes e a
 * largura de cada um sao calculadas para preencher a linha, com o piso de
 * `HOME_CARTAO_MIN` e um teto vindo da altura disponivel da pagina. Assim a
 * pesquisa usa cartoes do mesmo porte da home em vez de 10 colunas fixas.
 *
 * @returns {{ quantidade: number, largura: number } | null}
 */
function layoutGradeBusca() {
  if (!els.searchPage || els.searchPage.hidden || !els.searchBody) return null;
  const grids = [els.vodMovies, els.vodSeries].filter(
    (grid) => grid && grid.closest('.vod-section') && !grid.closest('.vod-section').hidden,
  );
  if (!grids.length) return null;
  const largura = els.searchBody.clientWidth || grids[0].clientWidth;
  if (!(largura > 0)) return null;
  const gap = Number.parseFloat(getComputedStyle(grids[0]).columnGap) || 14;

  const estBody = getComputedStyle(els.searchBody);
  const secoes = [...els.searchBody.children].filter(
    (el) => el.classList && el.classList.contains('vod-section') && !el.hidden,
  );
  let gasto = (Number.parseFloat(estBody.paddingTop) || 0)
    + (Number.parseFloat(estBody.paddingBottom) || 0);
  gasto += (Number.parseFloat(estBody.rowGap) || 0) * Math.max(0, secoes.length - 1);
  for (const secao of secoes) {
    const grid = grids.find((item) => item.closest('.vod-section') === secao);
    if (!grid) {
      // Canais (ou outra secao sem cartoes 2:3): ocupa a altura medida.
      gasto += secao.offsetHeight;
      continue;
    }
    const head = secao.querySelector('.vod-section-head');
    gasto += head ? head.offsetHeight : 0;
    gasto += Number.parseFloat(getComputedStyle(secao).rowGap) || 0;
    const estGrid = getComputedStyle(grid);
    gasto += (Number.parseFloat(estGrid.paddingTop) || 0)
      + (Number.parseFloat(estGrid.paddingBottom) || 0);
  }

  const alturaPagina = els.searchBody.clientHeight || window.innerHeight;
  const disponivel = Math.max(160, alturaPagina - gasto);
  const alturaCartao = disponivel / grids.length;
  const maxLargura = Math.max(HOME_CARTAO_MIN, (alturaCartao * 2) / 3);
  return distribuirCartoesFaixa(largura, gap, {
    destaque: false,
    maxCartoes: HOME_FAIXA_ITENS,
    minLargura: HOME_CARTAO_MIN,
    maxLargura,
  });
}

/**
 * Aplica o layout calculado aos grids de filmes/series da pesquisa.
 *
 * Na previa (campo vazio) os cartoes que nao cabem na linha ficam escondidos,
 * como na home. Com um termo de busca a faixa continua deslizavel: a largura
 * dos cartoes e' a mesma, e o restante dos resultados fica na rolagem.
 */
function ajustarGradeBusca() {
  if (!els.searchPage || els.searchPage.hidden) return;
  const layout = layoutGradeBusca();
  if (!layout) return;
  const largura = `${layout.largura.toFixed(2)}px`;
  for (const grid of [els.vodMovies, els.vodSeries]) {
    if (!grid) continue;
    grid.style.setProperty('--busca-cartao', largura);
    const previa = grid.classList.contains('previa');
    let indice = 0;
    for (const filho of grid.children) {
      const cartao = filho.classList
        && (filho.classList.contains('vod-card') || filho.classList.contains('skeleton-card'));
      if (!cartao) continue;
      filho.hidden = previa ? indice >= layout.quantidade : false;
      indice += 1;
    }
  }
}

/** Titulos ja desenhados no catalogo quando a aba mostra uma busca. */
const catalogoBuscaVistos = criarRegistroTitulos();

/**
 * Cria o cartao de um resultado da busca (capa + titulo).
 *
 * @param {object} item item da API
 * @param {boolean} semLogo sem logo no cartao (series: a capa chega depois,
 *   resolvida pelo servidor — o logo da playlist vem trocado)
 * @param {boolean} placeholder a capa e' um placeholder (mesma imagem em
 *   varios cartoes)
 * @returns {HTMLElement} o cartao
 */
function criarCartaoBusca(item, semLogo, placeholder) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'vod-card';
  card.dataset.id = item.id;
  card.dataset.type = item.type || 'movie';
  card.title = tituloExibido(item.name);
  if (state.favorites.has(item.id)) card.classList.add('is-fav');

  const poster = document.createElement('span');
  poster.className = 'vod-poster';
  poster.appendChild(criarPontosCarregando());
  // Sem capa: enquanto ela nao chega, o CSS mostra os tres pontos de
  // carregamento no lugar do poster. A imagem direta da M3U e' a reserva:
  // so' e' pedida depois que o cartao entra na tela (ver
  // `ajustarCapaDoCartaoBusca`).
  const logo = semLogo ? '' : item.logo;
  if (logo && !placeholder) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    // Sem o Referer: alguns hosts de imagem recusam o hotlink.
    img.referrerPolicy = 'no-referrer';
    observarCapaVod(img, poster);
    poster.appendChild(img);
  } else {
    // Series e capas repetidas esperam a capa do provedor: o cartao fica
    // ocioso (sem pontos animados) ate' a imagem ser pedida de verdade.
    marcarCapaOciosa(poster);
  }

  // Favorito: a estrela no canto da capa, igual ao catalogo e as faixas da
  // tela inicial. O cartao e um <button>; a estrela e' um <span> clicavel
  // para nao aninhar botoes.
  const favorita = state.favorites.has(item.id);
  const estrela = document.createElement('span');
  estrela.className = favorita ? 'vod-fav on' : 'vod-fav';
  estrela.dataset.id = item.id;
  estrela.appendChild(starIcon());
  estrela.title = favorita ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
  estrela.setAttribute('role', 'button');
  estrela.tabIndex = 0;
  estrela.setAttribute('aria-pressed', String(favorita));
  estrela.setAttribute('aria-label', `${favorita ? 'Remover' : 'Adicionar'} ${card.title} ${favorita ? 'dos' : 'aos'} favoritos`);
  const favoritar = (event) => {
    // A estrela nao abre os detalhes: o clique e' dela.
    event.stopPropagation();
    event.preventDefault();
    toggleFavorite(item.id, card.dataset.type);
    if (event.detail > 0) estrela.blur();
  };
  estrela.addEventListener('click', favoritar);
  estrela.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    favoritar(event);
  });
  poster.appendChild(estrela);

  const label = document.createElement('span');
  label.className = 'vod-title';
  label.textContent = tituloExibido(item.name);

  card.append(poster, label);
  card.addEventListener('click', () => {
    // Abre a pagina de detalhes do titulo (como no catalogo): o playback
    // so comeca quando o usuario escolhe "Assista agora" na pagina.
    abrirDetalheDaBusca(item);
  });
  return card;
}

/**
 * Ajusta o estado inicial da capa de um cartao da busca depois que ele entra
 * na tela.
 *
 * O cartao so' mostra os pontos de carregamento quando a imagem e' pedida de
 * verdade (cartao visivel). Fora da tela — inclusive fora do recorte da faixa
 * horizontal — ele fica ocioso, como no catalogo e na tela inicial.
 *
 * @param {HTMLElement} card cartao ja' inserido no DOM
 * @param {string} fonte URL da capa direta (vazia quando so' a API resolve)
 */
function ajustarCapaDoCartaoBusca(card, fonte) {
  const poster = card.querySelector('.vod-poster');
  if (!poster) return;
  const img = poster.querySelector('img');
  if (!img || !fonte) {
    marcarCapaOciosa(poster);
    return;
  }
  const visivel = capaEstaVisivel(card);
  img.loading = visivel ? 'eager' : 'lazy';
  if (visivel) marcarCapaCarregando(poster);
  else marcarCapaOciosa(poster);
  if (img.getAttribute('src') !== fonte) img.src = fonte;
}

/**
 * Desenha os cartoes (poster + titulo) de uma pagina de resultados.
 *
 * A pagina de pesquisa mostra TODOS os resultados que o servidor devolve: as
 * paginas seguintes vao entrando sozinhas (ver `carregarBusca`).
 *
 * Nao ha deduplicacao aqui: quando o usuario pesquisa, todas as variantes
 * aparecem (dublado, legendado, 4K...), cada uma com o seu nome. O que o app
 * faz e' deixar o nome legivel (sem o ano) e, quando a mesma obra aparece com
 * anos diferentes, mostrar o ano no titulo para nao ficar dois cartoes
 * iguais.
 *
 * @param {HTMLElement} container onde os cartoes sao inseridos
 * @param {Array} items itens vindos da API
 * @param {boolean} semLogo sem logo no cartao (series: a capa chega depois,
 *   resolvida pelo servidor — o logo da playlist vem trocado)
 * @param {object} vistos registro dos titulos ja desenhados (para separar
 *   obras homonimas de anos diferentes)
 * @param {boolean} acrescentar soma ao container (em vez de substituir)
 * @returns {HTMLElement[]} os cartoes novos
 */
function renderVodCards(container, items, semLogo = false, vistos = null, acrescentar = false) {
  if (!acrescentar) {
    container.innerHTML = '';
    if (vistos) vistos.limpa();
  }
  const seen = vistos || criarRegistroTitulos();

  // Alguns provedores reutilizam a mesma imagem em obras diferentes. Quando a
  // mesma capa aparece em 3+ cartoes ela e um placeholder: nesse caso o poster
  // vira um bloco com as iniciais do titulo (evita dezenas de capas iguais).
  const logoCount = new Map();
  for (const item of items) {
    if (!item.logo) continue;
    logoCount.set(item.logo, (logoCount.get(item.logo) || 0) + 1);
  }

  const novos = [];
  for (const item of items) {
    const logo = semLogo ? '' : item.logo;
    const placeholder = logo && logoCount.get(logo) >= 3;
    const card = criarCartaoBusca(item, semLogo, placeholder);
    card.style.setProperty('--busca-i', String(Math.min(novos.length, 10)));
    container.appendChild(card);
    ajustarCapaDoCartaoBusca(card, logo && !placeholder ? thumbImage(logo) : '');
    // Obras homonimas de anos diferentes: o ano volta no titulo.
    const nome = cleanVodTitle(item.name) || item.name;
    seen.marca(chaveBaseTitulo(nome), anoDoTitulo(nome), nome, card.querySelector('.vod-title'));
    novos.push(card);
  }

  return novos;
}

let vodSearchGeneration = 0;
/** O texto da busca que desenhou os resultados da pagina de busca. */
let buscaVodTerm = '';

/**
 * Estado da busca da pagina de pesquisa.
 *
 * Cada tipo (canais, filmes, series) tem a sua "paginacao" propria: o app
 * pede uma pagina por vez e desenha ate chegar ao alvo (`alvo`). O alvo
 * comeca no punhado de `BUSCA_MAX` e cresce de `BUSCA_LOTE` em `BUSCA_LOTE`
 * quando o usuario pede "Ver todos". `vistos` guarda os titulos ja desenhados
 * (o mesmo filme/serie aparece varias vezes na playlist) e `total` e' o que o
 * servidor diz existir.
 */
const buscaEstado = {
  channels: { offset: 0, total: 0, done: false, loading: false, previa: false, alvo: 0, mostrados: 0, expandido: false, itens: null, exibir: 0, erro: null, precisaLimpar: false, vistos: criarRegistroTitulos() },
  movies: { offset: 0, total: 0, done: false, loading: false, previa: false, alvo: 0, mostrados: 0, expandido: false, itens: null, exibir: 0, erro: null, precisaLimpar: false, vistos: criarRegistroTitulos() },
  series: { offset: 0, total: 0, done: false, loading: false, previa: false, alvo: 0, mostrados: 0, expandido: false, itens: null, exibir: 0, erro: null, precisaLimpar: false, vistos: criarRegistroTitulos() },
};

/** Os tipos da busca: a chave do estado e o tipo que a API espera. */
const TIPOS_BUSCA = [
  ['channels', 'live'],
  ['movies', 'movie'],
  ['series', 'series'],
];

/** Onde cada tipo mostra o total de resultados (no titulo da secao). */
const CONTAGEM_BUSCA = {
  channels: els.vodChannelsCount,
  movies: els.vodMoviesCount,
  series: els.vodSeriesCount,
};

/**
 * Desenha os canais de uma pagina de resultados da pagina de busca.
 *
 * O card e' a linha da lista de canais (logo + nome + categoria), mas em
 * grade: a busca mostra varios canais de uma vez, lado a lado.
 *
 * @param {Array} items canais vindos da API
 * @param {boolean} acrescentar soma ao container (em vez de substituir)
 * @returns {number} quantos canais foram desenhados
 */
function renderSearchChannels(items, acrescentar = false) {
  if (!acrescentar) els.vodChannels.innerHTML = '';
  const fragment = document.createDocumentFragment();
  let indice = 0;
  for (const channel of items) {
    const li = buildSearchChannelCard(channel);
    li.style.setProperty('--busca-i', String(Math.min(indice, 10)));
    fragment.appendChild(li);
    indice += 1;
  }
  els.vodChannels.appendChild(fragment);
  return items.length;
}

/**
 * Card de um canal na pagina de busca.
 *
 * Clicar no canal leva de volta para a biblioteca, na aba "Canais", e o
 * canal comeca a tocar (e' o que o usuario pediu ao escolher o resultado).
 *
 * @param {object} channel canal vindo da API
 * @returns {HTMLElement} o card pronto
 */
function buildSearchChannelCard(channel) {
  const li = document.createElement('li');
  li.className = 'channel search-channel';
  li.dataset.id = channel.id;
  li.dataset.type = channel.type;
  li.title = channel.name;
  li.tabIndex = 0;
  li.setAttribute('role', 'option');

  const logo = document.createElement('div');
  logo.className = 'logo';
  logo.textContent = initials(channel.name);
  if (channel.logo) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = channel.logo;
    img.addEventListener('error', () => img.remove());
    logo.appendChild(img);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const nome = document.createElement('span');
  nome.className = 'name';
  nome.textContent = channel.name;
  const sub = document.createElement('span');
  sub.className = 'sub';
  // O rotulo vem da categoria oficial (organizada pela API do provedor);
  // sem ela, cai no grupo da playlist.
  sub.textContent = channel.categoryLabel || channel.groupLabel || 'Canal';
  meta.append(nome, sub);

  const fav = document.createElement('button');
  fav.type = 'button';
  const favorito = state.favorites.has(channel.id);
  fav.className = favorito ? 'fav on' : 'fav';
  fav.appendChild(starIcon());
  fav.title = favorito ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
  fav.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleFavorite(channel.id, channel.type);
  });

  li.append(logo, meta, fav);
  li.addEventListener('click', () => abrirCanalDaBusca(channel));
  li.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      abrirCanalDaBusca(channel);
    }
  });
  return li;
}

/**
 * Categoria da lista onde um item da busca mora.
 *
 * Cada item traz o grupo da M3U (`group`), o rotulo do grupo (`groupLabel`)
 * e o rotulo da categoria oficial (`categoryLabel`). As categorias do app
 * usam chaves com prefixo do tipo ("live:12", "movie:m3u:Grupo"), entao a
 * busca tenta primeiro o rotulo oficial (que e' exatamente o `label` da
 * categoria) e depois a chave derivada do grupo.
 *
 * @param {string} kind 'live' | 'movie' | 'series'
 * @param {object} item item vindo da busca
 * @returns {object|null} a categoria correspondente
 */
function categoriaDoItem(kind, item) {
  if (!item) return null;
  const categorias = state.categories[kind] || [];
  if (!categorias.length) return null;
  const rotulo = String(item.categoryLabel || item.groupLabel || '').trim();
  if (rotulo) {
    const porRotulo = categorias.find((cat) => cat.label === rotulo);
    if (porRotulo) return porRotulo;
  }
  const grupo = String(item.group || '').trim();
  if (grupo) {
    const porChave = categorias.find((cat) => cat.key === `${kind}:m3u:${grupo}`
      || cat.key === grupo
      || cat.key.endsWith(`:m3u:${grupo}`));
    if (porChave) return porChave;
  }
  const rotuloGrupo = String(item.groupLabel || '').trim();
  if (rotuloGrupo) {
    const porGrupo = categorias.find((cat) => cat.label === rotuloGrupo);
    if (porGrupo) return porGrupo;
  }
  return null;
}

/**
 * Seleciona a categoria do item escolhido na busca.
 *
 * @param {string} kind 'live' | 'movie' | 'series'
 * @param {object} item item vindo da busca
 * @returns {boolean} true quando a categoria foi encontrada e selecionada
 */
function selecionarCategoriaDoItem(kind, item) {
  const categoria = categoriaDoItem(kind, item);
  if (!categoria) return false;
  state.group = categoria.key;
  state.favoritesOnly = false;
  state.continueOnly = false;
  state.recentOnly = false;
  return true;
}

/**
 * Deixa a categoria selecionada visivel na lista lateral (rolando o painel
 * ate' ela, se estiver fora da area visivel).
 */
function revelarCategoriaSelecionada() {
  const lista = els.groups;
  if (!lista) return;
  const selecionada = lista.querySelector('button[aria-selected="true"]');
  if (!selecionada) return;
  const item = selecionada.getBoundingClientRect();
  const caixa = lista.getBoundingClientRect();
  if (!item.height || !caixa.height) return;
  const margem = 6;
  if (item.top < caixa.top + margem) {
    lista.scrollTop -= (caixa.top + margem) - item.top;
  } else if (item.bottom > caixa.bottom - margem) {
    lista.scrollTop += item.bottom - (caixa.bottom - margem);
  }
}

/**
 * Toca um canal encontrado na pagina de busca.
 *
 * A busca e' global (o mesmo campo em qualquer aba): o canal escolhido leva
 * de volta para a biblioteca, na aba "Canais", abrindo na categoria dele, e
 * comeca a tocar. O autoplay da aba fica desligado: quem escolheu o canal
 * foi o usuario.
 *
 * @param {object} channel canal escolhido na pagina de busca
 */
function abrirCanalDaBusca(channel) {
  if (!channel) return;
  // O canal e' ao vivo: a aba "Canais" e' a casa dele (a pagina de detalhes
  // e' de VOD).
  state.kind = 'live';
  state.vodContexto = null;
  state.vodContextoDaBusca = false;
  state.favoritesOnly = false;
  state.continueOnly = false;
  state.recentOnly = false;
  // A lista da aba abre na categoria do canal escolhido. Sem categoria
  // correspondente, a aba abre no seu ponto de partida (o historico ou a
  // primeira categoria).
  if (!selecionarCategoriaDoItem('live', channel)) {
    const abertura = estadoInicialDaAba('live');
    state.group = abertura.group;
    state.recentOnly = abertura.recentOnly;
  }
  // A biblioteca em cena: a barra recolhe (e apaga o que foi digitado).
  showView('main');
  renderGroups();
  revelarCategoriaSelecionada();
  // O autoplay da aba nao troca o canal escolhido pelo usuario.
  autoplayBloqueado = true;
  loadChannels({ reset: true });
  playChannel(channel);
}

/**
 * Chaves de categoria que a busca nao deve mostrar.
 *
 * Sao as bloqueadas nas Configuracoes: o conteudo delas fica oculto em todos
 * os lugares, menos dentro da propria categoria quando aberta com o PIN. O
 * servidor recebe a lista e remove os itens antes de paginar.
 *
 * @param {string} tipo 'live' | 'movie' | 'series'
 * @returns {string} chaves separadas por virgula
 */
function chavesExcluidasBusca(tipo) {
  return (readBlockedCategories()[tipo] || []).join(',');
}

/**
 * Carrega uma pagina de resultados de um tipo (canais, filmes ou series).
 *
 * Pede uma pagina por vez e desenha ate chegar ao alvo do momento (`alvo`):
 * o punhado inicial de `BUSCA_MAX` ou o que o "Ver todos" ja' liberou. Na
 * busca nao ha deduplicacao: cada variante desenhada conta para o alvo.
 *
 * @param {string} chave 'channels' | 'movies' | 'series'
 * @param {string} tipo o tipo que a API espera ('live' | 'movie' | 'series')
 * @param {number} generation a geracao da busca (uma resposta velha nao pinta)
 */
/** Esvazia o container de um tipo da busca (canais, filmes ou series). */
function limparContainerDaBusca(chave) {
  if (chave === 'channels') els.vodChannels.innerHTML = '';
  else if (chave === 'movies') els.vodMovies.innerHTML = '';
  else els.vodSeries.innerHTML = '';
}

async function carregarBusca(chave, tipo, generation) {
  const st = buscaEstado[chave];
  if (st.loading || st.done) return;
  st.loading = true;
  els.vodLoading.hidden = false;
  try {
    while (generation === vodSearchGeneration) {
      // A previa (campo vazio) pede so o que mostra; com termo, pede o que
      // falta para chegar ao alvo, nunca mais que uma pagina da API.
      const faltam = st.previa
        // A previa de filmes/series pede uma janela maior: depois da
        // deduplicacao, ainda devem sobrar 10 cartoes.
        ? (chave === 'channels' ? BUSCA_PREVIA.channels : BUSCA_PREVIA[chave] * 3)
        : Math.max(1, Math.min(BUSCA_PAGINA, st.alvo - st.mostrados));
      const data = await api.channels({
        group: '__all__',
        type: tipo,
        q: buscaVodTerm,
        offset: st.offset,
        limit: faltam,
        exclude: chavesExcluidasBusca(tipo),
      });
      // Uma resposta antiga (busca anterior, mais lenta) nao pode pintar a tela.
      if (generation !== vodSearchGeneration) return;
      const recebidos = data.items || [];
      st.total = Number(data.total) || 0;
      st.offset += recebidos.length;
      // Resultado antigo fica na tela durante a espera (sem piscar); so' e'
      // substituido agora, quando a resposta nova chegou.
      if (st.precisaLimpar) {
        st.precisaLimpar = false;
        limparContainerDaBusca(chave);
      }
      // A previa guarda os canais recebidos: quando a janela muda de tamanho,
      // a faixa e' redesenhada com a quantidade que cabe (sem pedir de novo).
      if (st.previa && chave === 'channels') {
        st.itens = (st.itens || []).concat(recebidos);
      }

      // Com a barra limpa, a previa do catalogo volta a deduplicar: fica a
      // variante limpa (ou a dublada, se nao houver uma limpa). Com um termo,
      // todas as variantes continuam visiveis.
      const items = st.previa && chave !== 'channels'
        ? dedupePorTitulo(recebidos).slice(0, BUSCA_PREVIA[chave])
        : recebidos;

      // A primeira pagina de cada tipo substitui o placeholder (as
      // seguintes, com termo, so acrescentam).
      if (chave === 'channels') removerSkeletons(els.vodChannels);
      else if (chave === 'movies') removerSkeletons(els.vodMovies);
      else removerSkeletons(els.vodSeries);

      // Desenha a pagina recebida.
      if (chave === 'channels') {
        if (st.previa) {
          // A previa mostra so os canais que cabem na linha (a quantidade
          // depende da largura da janela).
          renderPreviaCanais();
        } else {
          renderSearchChannels(items, true);
        }
      } else if (chave === 'movies') {
        const novos = renderVodCards(els.vodMovies, items, false, st.vistos, true);
        // Capas da API primeiro; a M3U fica so como reserva.
        if (novos.length) agendarCoversVod(novos);
      } else {
        const novos = renderVodCards(els.vodSeries, items, true, st.vistos, true);
        if (novos.length) agendarCoversVod(novos);
      }
      // A largura dos cartoes e a quantidade visivel na previa acompanham a
      // janela (mesmo criterio das faixas da home).
      ajustarGradeBusca();

      // Quantos itens aparecem na tela agora. Na previa, a deduplicacao
      // pode reduzir a quantidade; com termo, cada variante vira um cartao.
      st.mostrados = chave === 'channels'
        ? els.vodChannels.children.length
        : els[chave === 'movies' ? 'vodMovies' : 'vodSeries'].children.length;

      // A previa e' uma pagina so; sem itens ou com o servidor esgotado, a
      // busca deste tipo acabou.
      if (st.previa || !recebidos.length || st.offset >= st.total) {
        st.done = true;
        break;
      }
      // Chegou ao alvo: para aqui e deixa o resto para o "Ver todos".
      if (st.mostrados >= st.alvo) break;
    }
  } catch (error) {
    // Falha de um tipo nao pode derrubar os outros dois (o Promise.all
    // esconderia as tres secoes). O erro fica guardado no tipo e o resumo
    // da busca decide o que mostrar.
    if (generation === vodSearchGeneration) {
      // Se este tipo falhou antes de substituir o resultado antigo, o antigo
      // nao pode ficar na tela como se fosse a resposta da busca nova.
      if (st.precisaLimpar) {
        st.precisaLimpar = false;
        limparContainerDaBusca(chave);
      }
      st.erro = error || new Error('Falha ao buscar.');
      st.done = true;
    }
  } finally {
    st.loading = false;
    // Os tres tipos (canais, filmes, series) carregam em paralelo: o aviso
    // some so quando nenhum deles esta mais esperando resposta.
    if (generation === vodSearchGeneration) {
      const esperando = TIPOS_BUSCA.some(([chave]) => buscaEstado[chave].loading);
      els.vodLoading.hidden = !esperando;
      atualizarContagensBusca(chave);
    }
  }
}

/**
 * Atualiza o total de um tipo da busca no titulo da secao.
 *
 * @param {string} chave 'channels' | 'movies' | 'series'
 */
function atualizarContagensBusca(chave) {
  const st = buscaEstado[chave];
  const contagem = CONTAGEM_BUSCA[chave];
  // A previa (campo vazio) nao e' resultado de busca: o total do catalogo ali'
  // confundiria ("Canais · 2.414" com 9 cartoes na tela).
  if (contagem) contagem.textContent = st.previa || !st.total
    ? ''
    : `· ${st.total.toLocaleString('pt-BR')}`;
}

/** Esvazia os resultados da busca (os tres tipos) e esconde as secoes. */
function limparResultadosDaBusca() {
  // Capas agendadas ou em retentativa da busca anterior nao podem consumir
  // a fila da busca nova nem aplicar em cartoes que sairam da tela.
  cancelarCoversVod();
  els.vodChannels.innerHTML = '';
  els.vodMovies.innerHTML = '';
  els.vodSeries.innerHTML = '';
  els.vodChannelsSection.hidden = true;
  els.vodMoviesSection.hidden = true;
  els.vodSeriesSection.hidden = true;
  els.vodEmpty.hidden = true;
}

/**
 * Mostra (ou esconde) as secoes da pagina de pesquisa conforme o que foi
 * desenhado.
 */
/**
 * Skeletons da busca: as tres secoes ficam visiveis, preenchidas com
 * placeholders animados, ate' a primeira resposta chegar. So aparecem
 * enquanto a busca roda; somem junto com os resultados.
 */
function mostrarSkeletonsBusca() {
  mostrarSkeletons(els.vodChannels, 'row', 8);
  mostrarSkeletons(els.vodMovies, 'card', 10);
  mostrarSkeletons(els.vodSeries, 'card', 10);
  els.vodChannelsSection.hidden = false;
  els.vodMoviesSection.hidden = false;
  els.vodSeriesSection.hidden = false;
}

function atualizarEstadoDaBusca() {
  removerSkeletons(els.vodChannels);
  removerSkeletons(els.vodMovies);
  removerSkeletons(els.vodSeries);
  const canais = els.vodChannels.children.length;
  const filmes = els.vodMovies.children.length;
  const series = els.vodSeries.children.length;
  els.vodChannelsSection.hidden = canais === 0;
  els.vodMoviesSection.hidden = filmes === 0;
  els.vodSeriesSection.hidden = series === 0;
  els.vodEmpty.hidden = canais > 0 || filmes > 0 || series > 0;
  if (!canais && !filmes && !series) {
    els.vodEmpty.textContent = buscaVodTerm
      ? 'Nenhum resultado encontrado.'
      : 'Nada para mostrar — carregue a playlist em Configurações.';
  }
  for (const [chave] of TIPOS_BUSCA) atualizarContagensBusca(chave);
}

/**
 * Busca canais, filmes e series na playlist (a indexacao fica no servidor).
 *
 * Com termo, cada tipo abre com o punhado de `BUSCA_MAX` e o resto fica no
 * "Ver todos" (em lotes de `BUSCA_LOTE`); sem termo, e so a previa do
 * catalogo.
 */
async function runVodSearch(query) {
  const generation = ++vodSearchGeneration;
  const term = String(query || '').trim();
  buscaVodTerm = term;

  els.vodEmpty.hidden = true;
  els.vodHint.hidden = true;
  els.vodLoading.hidden = true;
  els.vodHint.textContent = BUSCA_DICA;

  // Uma letra so casa com meio catalogo (milhares de resultados) e nao ajuda
  // a escolher nada: a busca comeca com duas letras.
  if (term && term.length < BUSCA_MIN) {
    // O aviso aparece sempre; se ja' houver resultados na tela, eles ficam
    // ate' o termo valido chegar (sem limpar de novo nem reabrir esqueletos).
    els.vodHint.textContent = BUSCA_DICA_CURTA;
    els.vodHint.hidden = false;
    const temResultados = els.vodChannels.children.length
      || els.vodMovies.children.length
      || els.vodSeries.children.length;
    if (!temResultados) {
      limparResultadosDaBusca();
      for (const [chave] of TIPOS_BUSCA) {
        buscaEstado[chave].total = 0;
        atualizarContagensBusca(chave);
      }
    }
    return;
  }

  // Cada tipo recomeca do zero. Sem termo a pagina e so uma previa do
  // catalogo (9 canais, 10 filmes e 10 series); com termo, ela abre com o
  // punhado de BUSCA_MAX e o "Ver todos" libera o resto.
  const previa = !term;
  for (const [chave] of TIPOS_BUSCA) {
    const st = buscaEstado[chave];
    st.offset = 0;
    st.total = 0;
    st.done = false;
    st.loading = false;
    st.previa = previa;
    // A previa pede o maximo de itens de cada tipo: os canais sao exibidos
    // conforme a largura da janela (ver `renderPreviaCanais`), entao eles
    // precisam estar todos carregados para a linha poder crescer. Com termo,
    // o alvo e' o punhado inicial — o resto vem pelo "Ver todos".
    st.alvo = previa ? BUSCA_PREVIA[chave] : BUSCA_MAX[chave];
    st.mostrados = 0;
    st.expandido = false;
    st.itens = null;
    st.exibir = 0;
    st.erro = null;
    st.vistos.limpa();
  }
  // Ja tem resultados na tela? Entao eles ficam no lugar e so trocam quando
  // a resposta nova chegar (sem limpar a tela nem piscar a cada tecla). Se
  // nao ha nada para mostrar, entram os esqueletos.
  const jaTemResultados = els.vodChannels.children.length
    || els.vodMovies.children.length
    || els.vodSeries.children.length;
  if (jaTemResultados) {
    for (const [chave] of TIPOS_BUSCA) buscaEstado[chave].precisaLimpar = true;
    cancelarCoversVod();
  } else {
    limparResultadosDaBusca();
    // Placeholders imediatos: as secoes ficam visiveis com os esqueletos
    // enquanto o servidor responde (somem quando os resultados chegam).
    mostrarSkeletonsBusca();
  }
  for (const [chave] of TIPOS_BUSCA) atualizarContagensBusca(chave);
  // Sem termo a pagina mostra a previa: as faixas dividem a largura da linha
  // e NAO tem barra de deslizamento. Com termo, os cartoes tem largura fixa
  // e a faixa cresce (com a barra).
  els.vodChannels.classList.toggle('previa', previa);
  els.vodMovies.classList.toggle('previa', previa);
  els.vodSeries.classList.toggle('previa', previa);
  // A faixa dos canais usa a quantidade para dividir a linha em partes iguais
  // (o valor definitivo vem quando os canais chegam - `renderPreviaCanais`).
  els.vodChannels.style.setProperty('--n', BUSCA_PREVIA.channels);
  ajustarGradeBusca();

  try {
    await Promise.all(TIPOS_BUSCA.map(([chave, tipo]) => carregarBusca(chave, tipo, generation)));
    if (generation !== vodSearchGeneration) return;
    const falhas = TIPOS_BUSCA.map(([chave]) => buscaEstado[chave].erro).filter(Boolean);
    if (falhas.length) {
      removerSkeletons(els.vodChannels);
      removerSkeletons(els.vodMovies);
      removerSkeletons(els.vodSeries);
      const desenhados = els.vodChannels.children.length
        + els.vodMovies.children.length
        + els.vodSeries.children.length;
      if (!desenhados) {
        els.vodChannelsSection.hidden = true;
        els.vodMoviesSection.hidden = true;
        els.vodSeriesSection.hidden = true;
        els.vodEmpty.hidden = false;
        els.vodEmpty.textContent = falhas[0].status === 409
          ? 'Adicione uma playlist para começar a assistir.'
          : (falhas[0].message || 'Não foi possível buscar agora. Tente de novo.');
        return;
      }
      // Alguns tipos vieram: as secoes carregadas continuam visiveis e so o
      // aviso de falha parcial aparece.
      atualizarEstadoDaBusca();
      toast('Não foi possível carregar parte dos resultados. Tente de novo.', 'error');
      return;
    }
    atualizarEstadoDaBusca();
  } catch (error) {
    if (generation !== vodSearchGeneration) return;
    removerSkeletons(els.vodChannels);
    removerSkeletons(els.vodMovies);
    removerSkeletons(els.vodSeries);
    els.vodChannelsSection.hidden = true;
    els.vodMoviesSection.hidden = true;
    els.vodSeriesSection.hidden = true;
    els.vodEmpty.hidden = false;
    els.vodEmpty.textContent = error.status === 409
      ? 'Adicione uma playlist para começar a assistir.'
      : error.message;
  }
}

/**
 * O botao da lupa acompanha o estado da busca: e' lupa quando a busca esta
 * fechada e seta de "voltar" quando o campo esta aberto (na pagina de busca a
 * seta volta para a tela anterior; na biblioteca, ela recolhe o campo). O
 * rotulo (para o mouse e para o leitor de tela) diz o que o botao faz.
 *
 * @param {boolean} aberto o campo de busca esta aberto?
 */
function sincronizarBotaoBusca(aberto) {
  const voltar = !els.searchPage.hidden;
  const rotulo = aberto ? (voltar ? 'Voltar' : 'Fechar busca') : 'Buscar';
  els.topbarLupa.title = rotulo;
  els.topbarLupa.setAttribute('aria-label', rotulo);
}

/**
 * Mede a posicao e a largura da barra de busca.
 *
 * A barra cobre exatamente a area da navegacao (`.topbar-nav`): mesma largura
 * e mesma borda esquerda. A seta de "voltar" (a lupa) nao se mexe — ela fica
 * exatamente onde a lupa estava, colada na borda esquerda da barra.
 * A largura/posicao sao calculadas em pixels para a transicao animar de
 * verdade.
 */
function medirBarraBusca() {
  const centro = els.topbarCenter;
  if (!centro || !els.topbarLupa) return;
  const centroBox = centro.getBoundingClientRect();
  const nav = els.topbarNav;
  const navBox = nav ? nav.getBoundingClientRect() : centroBox;
  // A barra cobre exatamente a area da navegacao.
  const largura = Math.max(1, Math.round(navBox.width));
  const esquerda = Math.round(navBox.left - centroBox.left);
  centro.style.setProperty('--busca-esquerda', `${esquerda}px`);
  centro.style.setProperty('--busca-largura', `${largura}px`);
}

/**
 * Abre o campo de busca da barra do topo.
 *
 * A barra fica no estilo Netflix: so a lupa aparece ate o usuario pedir a
 * busca. O campo cresce a partir da lupa (que recua para a esquerda) e quem
 * o abriu pode escrever imediatamente. A lupa vira a seta de "voltar".
 */
function expandirBusca(focar = false) {
  // O campo volta a existir para o teclado e a animacao o abre a partir da
  // lupa (que recua para a esquerda).
  medirBarraBusca();
  els.searchField.inert = false;
  // A lupa vira a seta selecionada: a pilula vai com ela (circulo), com a
  // mesma duracao/curva do transform da lupa.
  if (els.topbarNav) els.topbarNav.classList.add('seguindo-lupa');
  els.topbar.classList.add('buscando');
  els.topbarLupa.setAttribute('aria-expanded', 'true');
  sincronizarBotaoBusca(true);
  moverPilulaNav();
  if (focar) {
    els.search.focus();
    els.search.select();
  }
}

/**
 * Recolhe o campo de busca: a barra volta a mostrar so a lupa e a navegacao.
 *
 * Fechar a busca apaga o que o usuario digitou: o campo fica vazio e a
 * pagina de pesquisa perde o termo. A biblioteca em cena tambem volta ao
 * filtro normal (o termo so sobrevive ali quando o detalhe de um resultado
 * mantem a aba filtrada).
 */
function recolherBusca() {
  els.topbar.classList.remove('buscando');
  els.searchField.inert = true;
  els.topbarLupa.setAttribute('aria-expanded', 'false');
  sincronizarBotaoBusca(false);
  // Fechando a busca: a pilula deixa a seta e vai direto para o item ativo (ou
  // para o hover atual, se houver). Limpa o hover antigo da lupa — o cursor
  // pode ficar parado em cima dela depois que ela volta ao lugar.
  pilulaNoHover = null;
  if (els.topbarNav) els.topbarNav.classList.remove('seguindo-lupa');
  moverPilulaNav();
  // Apaga o que foi digitado (e o filtro que ele produziu).
  els.search.value = '';
  // Uma busca pendente nao pode reaplicar o termo depois do fechamento.
  clearTimeout(searchTimer);
  if (state.query) {
    state.query = '';
    updateSearchPlaceholder();
    atualizarCabecalhoLista();
    // A biblioteca em cena volta a mostrar a categoria escolhida.
    if (!els.mainUi.hidden && !els.mainLayout.hidden) loadChannels({ reset: true });
  }
}

/**
 * Abre a pagina de busca (garante a playlist no servidor antes de pesquisar).
 *
 * O campo de busca e' o da barra do topo: a pagina e' so o resultado. Por
 * isso o campo ja pode estar com o que o usuario digitou — neste caso o
 * foco nao e' roubado e a busca roda com o texto que esta la.
 *
 * @param {object} [opcoes]
 * @param {boolean} [opcoes.focar] rouba o foco para o campo?
 * @param {string|null} [opcoes.query] termo a buscar (null = o do campo)
 */
async function openSearchPage({ focar = true, query = null } = {}) {
  // O clique e uma intencao explicita: nao restaura o "ultimo canal".
  skipNextRestore = true;
  const from = currentView();
  if (from !== 'search') previousView = from;
  showView('search');
  updateSearchPlaceholder();
  if (focar) {
    els.search.focus();
    els.search.select();
  }

  const stored = readStored(STORE.playlist, '');
  if (!state.groups.length && stored) {
    await loadPlaylist(stored);
  }
  runVodSearch(query === null ? els.search.value : query);
}

/**
 * O que a lupa faz: abre a pagina de pesquisa.
 *
 * A busca e' GLOBAL: em qualquer aba (Canais, Filmes, Series) e em qualquer
 * tela, a lupa leva para a pagina de pesquisa — onde ficam os resultados
 * (canais, filmes e series). A aba em cena nao filtra a lista local: quem
 * escreve no campo pesquisa no catalogo inteiro.
 */
function abrirBuscaTopo() {
  // Abrir pela lupa (ou pela tecla "/") nao e' digitacao: sem animacao.
  els.searchPage.classList.remove('busca-digitada');
  openSearchPage({ focar: true });
}

/* ------------------------------------------------------------------ */
/* pagina de configuracoes                                              */
/* ------------------------------------------------------------------ */

/** Preenche a pagina de configuracoes (volume salvo e controles). */
function renderSettings() {
  const stored = readStored(STORE.volume, 1);
  const volume = typeof stored === 'number' ? stored : 1;
  // O <video> pode ter sido trocado desde o ultimo save: re-aplica o volume.
  els.video.volume = volume;
  // A classificacao das categorias de Canais e' opcional (o card foi removido).
  if (els.ordemCanais) els.ordemCanais.value = channelSortOrder();
  atualizaInfoParental();
  atualizaInfoListas();
  atualizaInfoCategorias();
}

/**
 * Texto do card "Controle dos pais": o PIN em uso (ou o aviso de que o PIN
 * padrao ainda nao foi trocado).
 */
async function atualizaInfoParental() {
  try {
    const info = await api.parental();
    const bloqueado = info.bloqueado === true;
    if (els.parentalInfo) {
      els.parentalInfo.textContent = bloqueado
        ? (info.error || 'Controle dos pais bloqueado: config.json inválido.')
        : info.padrao
          ? 'PIN padrão (0000) — troque abaixo'
          : 'PIN personalizado';
    }
    // No campo "PIN atual" o placeholder diz qual PIN o servidor espera:
    // enquanto for o padrao, ele e' 0000; depois da troca o valor so existe
    // na mao de quem trocou, entao a dica muda de texto.
    els.pinAtual.placeholder = bloqueado
      ? 'Bloqueado'
      : (info.padrao ? 'Padrão (0000)' : 'PIN atual');
    // Config invalido: o servidor recusa qualquer PIN (423). O formulario
    // fica desabilitado ate o arquivo ser corrigido, em vez de deixar o
    // usuario tentar trocas que sempre falham.
    for (const campo of els.parentalForm.querySelectorAll('input, button')) {
      campo.disabled = bloqueado;
    }
    els.parentalForm.classList.toggle('bloqueado', bloqueado);
  } catch {
    if (els.parentalInfo) els.parentalInfo.textContent = 'PIN das categorias bloqueadas';
  }
}

/* ------------------------------------------------------------------ */
/* listas do app: "Visto Recentemente" e "Continue Assistindo"         */
/* ------------------------------------------------------------------ */
//
// As duas listas sao do navegador (localStorage) e sao POR PLAYLIST: cada
// playlist tem a sua chave (o hash da URL). Os botoes das Configuracoes
// apagam o historico de TODAS as playlists — o que o usuario ve ali e' o
// conjunto das listas do navegador, nao a de um provedor so.
//
// Os favoritos NAO sao apagados: eles sao outra coisa (a lista de
// marcados) e continuam como estao.

/**
 * Quantos itens tem cada lista em todas as playlists do navegador.
 *
 * @returns {{canais: number, filmes: number, series: number}}
 */
function contaListasGuardadas() {
  const conta = { canais: 0, filmes: 0, series: 0 };
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const chave = localStorage.key(i);
      if (!chave) continue;
      if (!chave.startsWith('iptv:recent:') && !chave.startsWith('iptv:progress:')) continue;
      const lista = readStored(chave, []);
      if (!Array.isArray(lista)) continue;
      if (chave.startsWith('iptv:recent:')) {
        conta.canais += lista.length;
        continue;
      }
      // Cada playlist guarda filmes e series na mesma lista de progresso: o
      // contador separa os dois pelo tipo da entrada.
      for (const item of lista) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'series') conta.series += 1;
        else conta.filmes += 1;
      }
    }
  } catch { /* storage bloqueado (modo privado): nada a contar */ }
  return conta;
}

/**
 * Texto do card das listas: quantos itens tem cada uma (e cada botao so
 * fica ativo quando ha algo do seu tipo para apagar).
 */
function atualizaInfoListas() {
  const conta = contaListasGuardadas();
  const partes = [];
  if (conta.canais) {
    partes.push(`${conta.canais.toLocaleString('pt-BR')} ${conta.canais === 1 ? 'canal visto' : 'canais vistos'}`);
  }
  if (conta.filmes) {
    partes.push(`${conta.filmes.toLocaleString('pt-BR')} ${conta.filmes === 1 ? 'filme em andamento' : 'filmes em andamento'}`);
  }
  if (conta.series) {
    partes.push(`${conta.series.toLocaleString('pt-BR')} ${conta.series === 1 ? 'série em andamento' : 'séries em andamento'}`);
  }
  if (els.listasInfo) els.listasInfo.textContent = partes.length ? partes.join(' · ') : 'Nenhum item guardado';
  if (els.limparCanais) els.limparCanais.disabled = !conta.canais;
  if (els.limparFilmes) els.limparFilmes.disabled = !conta.filmes;
  if (els.limparSeries) els.limparSeries.disabled = !conta.series;
}

/**
 * Apaga o historico de um tipo: os canais vistos ("Visto Recentemente") ou o
 * progresso de filmes/series ("Continue Assistindo").
 *
 * O progresso de cada playlist guarda filmes E series numa lista so: apagar
 * um tipo mantem as entradas do outro. Como antes, a acao vale para todas as
 * playlists do navegador (as listas sao por playlist; o card mostra o
 * conjunto delas).
 *
 * @param {string} kind 'live' (canais), 'movie' (filmes) ou 'series' (series)
 */
function apagarHistorico(kind) {
  if (!KINDS[kind]) return;
  // O filtro que estava na tela: sem itens, a aba recomeca no ponto de
  // partida (a primeira categoria do provedor).
  const filtroAtivo = kind === 'live'
    ? state.recentOnly
    : (state.kind === kind && state.continueOnly);

  const prefixo = kind === 'live' ? 'iptv:recent:' : 'iptv:progress:';
  const chaves = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const chave = localStorage.key(i);
      if (chave && chave.startsWith(prefixo)) chaves.push(chave);
    }
  } catch { /* storage bloqueado: so a memoria da aba e' limpa */ }
  for (const chave of chaves) {
    if (kind === 'live') {
      removeStored(chave);
      continue;
    }
    const lista = readStored(chave, []);
    if (!Array.isArray(lista)) continue;
    // Filtro pelo tipo da entrada; o que nao declara tipo e' filme (formato
    // antigo do progresso).
    const restante = lista.filter((item) => (item && item.type === 'series' ? 'series' : 'movie') !== kind);
    if (restante.length) writeStored(chave, restante);
    else removeStored(chave);
  }

  // A memoria da aba: a lista some da tela na hora.
  if (kind === 'live') {
    state.recent = [];
    state.historySafe.recent.clear();
  } else {
    const idsSeguros = new Set(state.historySafe.progress);
    state.progress = state.progress.filter((item) => (item.type === 'series' ? 'series' : 'movie') !== kind);
    state.historySafe.progress.clear();
    for (const item of state.progress) {
      if (idsSeguros.has(item.id)) state.historySafe.progress.add(item.id);
    }
    // O historico completo de assistidos (base das recomendacoes) tambem
    // perde as entradas do tipo em todas as playlists.
    const chavesAssistidos = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const chave = localStorage.key(i);
        if (chave && chave.startsWith('iptv:watched:')) chavesAssistidos.push(chave);
      }
    } catch { /* storage bloqueado: so a memoria da aba e' limpa */ }
    for (const chave of chavesAssistidos) {
      const lista = readStored(chave, []);
      if (!Array.isArray(lista)) continue;
      const restante = lista.filter((item) => (item && item.type === 'series' ? 'series' : 'movie') !== kind);
      if (restante.length) writeStored(chave, restante);
      else removeStored(chave);
    }
    state.watched = state.watched.filter((item) => (item.type === 'series' ? 'series' : 'movie') !== kind);
    homeFaixas.prontas = false;
    if (els.home && !els.home.hidden) {
      refrescarFaixasHome();
      carregarFaixasHome().catch(() => {});
    }
  }
  refreshRecentCount();
  refreshContinueCount();

  if (filtroAtivo) {
    const abertura = estadoInicialDaAba(kind);
    state.group = abertura.group;
    state.continueOnly = abertura.continueOnly;
    state.recentOnly = abertura.recentOnly;
    renderGroups();
    loadChannels({ reset: true });
  } else {
    renderGroups();
    // A lista aberta perde as barras de progresso (ou o item): repinta.
    if (state.kind === kind && !state.query) loadChannels({ reset: true });
  }

  atualizaInfoListas();
  const alvo = kind === 'movie' ? 'filmes' : kind === 'series' ? 'séries' : 'canais';
  toast(`Histórico de ${alvo} limpo.`);
}

/* --- categorias bloqueadas e classificacao (configuracoes) --- */

/** Rotulo de cada biblioteca no dialogo "Gerenciar categorias". */
const CATS_NOME = { live: 'Canais', movie: 'Filmes', series: 'Séries' };

/** Selecao em andamento no dialogo: { kind, bloqueadas: Set<string> }. */
let catsSelecao = null;

/** Textos do PIN exigido antes de abrir "Gerenciar categorias". */
const PIN_TEXTO_CATEGORIAS = {
  titulo: 'Gerenciar categorias',
  mensagem: 'Digite o PIN do controle dos pais para gerenciar as categorias.',
  botao: 'Continuar',
  aviso: '',
};

/** O PIN usado so para liberar esta acao nao pode continuar valendo depois. */
function limparPinDasCategorias() {
  api.setParentalPin('');
}

/**
 * Confere o PIN antes de abrir o dialogo de categorias.
 *
 * O PIN vale so para a checagem desta acao: assim que ele e' aceito (ou o
 * dialogo e' cancelado) o cliente e' limpo, sem deixar a biblioteca liberada
 * por tempo indeterminado.
 *
 * @param {string} kind 'live', 'movie' ou 'series'
 */
async function abrirCategoriasComPin(kind) {
  if (!KINDS[kind]) return;
  const liberado = await pedirPin(PIN_TEXTO_CATEGORIAS);
  limparPinDasCategorias();
  if (!liberado) return;
  abrirCategorias(kind);
}

/**
 * Texto das linhas do card "Gerenciar categorias": quantas categorias daquela
 * aba estao bloqueadas.
 */
function atualizaInfoCategorias() {
  const bloqueadas = readBlockedCategories();
  const alvos = { live: els.bloqueadasLive, movie: els.bloqueadasMovie, series: els.bloqueadasSeries };
  for (const kind of Object.keys(KINDS)) {
    const alvo = alvos[kind];
    if (!alvo) continue;
    const total = (state.categories[kind] || []).length;
    const n = bloqueadas[kind].filter((chave) => (state.categories[kind] || []).some((cat) => cat.key === chave)).length;
    if (!total) alvo.textContent = 'Sem categorias carregadas';
    else if (!n) alvo.textContent = 'Nenhuma bloqueada';
    else alvo.textContent = `${n} de ${total} bloqueadas`;
  }
}

/** Atualiza o rotulo do botao "Selecionar todos" conforme a selecao atual. */
function atualizaBotaoTodos() {
  if (!catsSelecao) return;
  const caixas = $$('input[type="checkbox"]', els.catsList);
  const marcados = caixas.filter((caixa) => caixa.checked).length;
  const todos = caixas.length > 0 && marcados === caixas.length;
  els.catsAll.textContent = todos ? 'Desmarcar todos' : 'Selecionar todos';
  els.catsAll.disabled = caixas.length === 0;
  els.catsConfirm.disabled = caixas.length === 0;
}

/**
 * Abre o dialogo com todas as categorias da aba, marcando as que ja estao
 * bloqueadas. Confirmar grava; cancelar descarta.
 *
 * @param {string} kind 'live', 'movie' ou 'series'
 */
function abrirCategorias(kind) {
  if (!KINDS[kind]) return;
  const categorias = state.categories[kind] || [];
  catsSelecao = { kind, bloqueadas: new Set(readBlockedCategories()[kind] || []) };
  els.catsTitulo.textContent = `Gerenciar categorias de ${CATS_NOME[kind]}`;
  els.catsDesc.textContent = categorias.length
    ? 'Marque as categorias que devem ficar bloqueadas. O conteúdo delas fica oculto e pede o PIN para abrir.'
    : 'Carregue uma playlist para ver as categorias.';
  els.catsList.innerHTML = '';

  for (const categoria of categorias) {
    const linha = document.createElement('label');
    linha.className = 'cats-item';
    // Categoria-filha (hierarquia do Xtream): recuada, como no painel.
    if (categoria.depth) linha.classList.add('filha');

    const caixa = document.createElement('input');
    caixa.type = 'checkbox';
    caixa.value = categoria.key;
    caixa.checked = catsSelecao.bloqueadas.has(categoria.key);

    const nome = document.createElement('span');
    nome.className = 'cats-nome';
    nome.textContent = categoria.label;

    const contagem = document.createElement('span');
    contagem.className = 'cats-contagem';
    contagem.textContent = categoria.count.toLocaleString('pt-BR');

    caixa.addEventListener('change', () => {
      if (!catsSelecao) return;
      if (caixa.checked) catsSelecao.bloqueadas.add(categoria.key);
      else catsSelecao.bloqueadas.delete(categoria.key);
      atualizaBotaoTodos();
    });

    linha.append(caixa, nome, contagem);
    els.catsList.appendChild(linha);
  }

  atualizaBotaoTodos();
  abrirModal(els.catsModal);
  // Teclado: o foco ja' entra na lista (ou no confirmar, sem categorias).
  const primeira = els.catsList.querySelector('input[type="checkbox"]');
  if (primeira) primeira.focus();
  else els.catsConfirm.focus();
}

/** Fecha o dialogo sem gravar nada. */
function fecharCategorias() {
  catsSelecao = null;
  limparPinDasCategorias();
  els.catsList.innerHTML = '';
  fecharModal(els.catsModal);
}

/** Marca que a lista aberta na biblioteca precisa ser refeita ao voltar. */
let recarregarBiblioteca = false;

/**
 * Aplica a selecao do dialogo: invalida os caches que dependem das categorias
 * bloqueadas (home, favoritos e historicos), repinta o painel e recarrega a
 * lista quando a biblioteca esta em cena.
 *
 * @param {string} kind 'live', 'movie' ou 'series'
 */
function aplicarCategoriasBloqueadas(kind) {
  trancarCategoriaBloqueada();
  // Home, favoritos e historicos escondem o conteudo bloqueado: os caches
  // antigos nao valem mais.
  historicoCache = { escopo: null, em: 0, resposta: null };
  state.historySafe.recent.clear();
  state.historySafe.progress.clear();
  homeFaixasGeracao += 1;
  homeFaixas = { url: '', carregando: false, prontas: false, filmes: [], series: [] };
  renderGroups();
  atualizaInfoCategorias();
  validarHistorico().then(() => {
    refreshRecentCount();
    refreshContinueCount();
    renderGroups();
  }).catch(() => {});
  refreshFavoriteKinds().then(() => renderGroups()).catch(() => {});
  if (state.kind === kind) {
    if (currentView() === 'main') {
      loadChannels({ reset: true });
    } else {
      recarregarBiblioteca = true;
    }
  }
}

/* --- controles da pagina de configuracoes --- */

// Cada card e' um accordion, e TODO o espaco vazio do cartao e' clicavel,
// aberto ou fechado: margens, vaos e o cabecalho alternam o cartao — nao so o
// titulo. A unica excecao sao os controles do corpo aberto (campos, botoes e
// formularios: PIN, marcar categorias, limpar historico): um clique neles
// executa a acao e nao pode recolher o cartao no meio de um ajuste.
const CONTROLES_DO_CARD = 'button, a, input, select, textarea, label';
els.settingsPage.addEventListener('click', (event) => {
  const card = event.target.closest('.card');
  if (!card || !els.settingsPage.contains(card)) return;
  const botao = card.querySelector('.card-toggle');
  if (!botao) return;
  const corpo = document.getElementById(botao.getAttribute('aria-controls'));
  if (!corpo) return;
  const aberto = botao.getAttribute('aria-expanded') === 'true';
  // Aberto: clique num controle do corpo segue o controle, sem fechar.
  if (aberto && corpo.contains(event.target) && event.target.closest(CONTROLES_DO_CARD)) return;
  botao.setAttribute('aria-expanded', String(!aberto));
  corpo.hidden = aberto;
});

// Apaga o historico de cada tipo (canais, filmes ou series). E' irreversivel,
// entao os botoes pedem confirmacao num dialogo antes de apagar.
const LIMPEZA_TEXTO = {
  live: {
    titulo: 'Limpar histórico de canais?',
    descricao: 'A lista “Visto Recentemente” será apagada em todas as playlists. Não dá para desfazer.',
    botao: 'Limpar canais',
  },
  movie: {
    titulo: 'Limpar histórico de filmes?',
    descricao: 'O progresso, os filmes assistidos e a faixa “Continue assistindo” dos filmes serão apagados em todas as playlists. Não dá para desfazer.',
    botao: 'Limpar filmes',
  },
  series: {
    titulo: 'Limpar histórico de séries?',
    descricao: 'O progresso, as séries assistidas e a faixa “Continue assistindo” das séries serão apagados em todas as playlists. Não dá para desfazer.',
    botao: 'Limpar séries',
  },
};

/** Pergunta antes de limpar: so apaga depois do "Limpar ..." no dialogo. */
async function confirmarLimpeza(kind) {
  const texto = LIMPEZA_TEXTO[kind];
  if (!texto) return;
  const confirmado = await pedirConfirmacao(texto);
  if (!confirmado) return;
  apagarHistorico(kind);
  toast('Histórico limpo.');
}

els.limparCanais.addEventListener('click', () => { confirmarLimpeza('live'); });
els.limparFilmes.addEventListener('click', () => { confirmarLimpeza('movie'); });
els.limparSeries.addEventListener('click', () => { confirmarLimpeza('series'); });

// "Gerenciar categorias": cada linha pede o PIN e abre o dialogo com as
// categorias da aba. O PIN nao fica ativo depois da acao.
els.bloquearLive.addEventListener('click', () => { abrirCategoriasComPin('live'); });
els.bloquearMovie.addEventListener('click', () => { abrirCategoriasComPin('movie'); });
els.bloquearSeries.addEventListener('click', () => { abrirCategoriasComPin('series'); });

// "Selecionar todos" e' um interruptor: marca tudo ou desmarca tudo.
els.catsAll.addEventListener('click', () => {
  if (!catsSelecao) return;
  const caixas = $$('input[type="checkbox"]', els.catsList);
  const todos = caixas.length > 0 && caixas.every((caixa) => caixa.checked);
  for (const caixa of caixas) {
    caixa.checked = !todos;
    if (todos) catsSelecao.bloqueadas.delete(caixa.value);
    else catsSelecao.bloqueadas.add(caixa.value);
  }
  atualizaBotaoTodos();
});

els.catsConfirm.addEventListener('click', () => {
  if (!catsSelecao) return;
  const { kind } = catsSelecao;
  const mapa = readBlockedCategories();
  mapa[kind] = [...catsSelecao.bloqueadas];
  writeBlockedCategories(mapa);
  fecharCategorias();
  aplicarCategoriasBloqueadas(kind);
  toast('Categorias bloqueadas atualizadas.');
});

els.catsCancel.addEventListener('click', () => fecharCategorias());
// Clicar fora do cartao (no fundo escuro) e Esc tambem cancelam.
els.catsModal.addEventListener('click', (event) => {
  if (event.target === els.catsModal) fecharCategorias();
});
els.catsModal.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    // Sem isto o Esc tambem chegaria ao atalho global (fecharia a tela de tras).
    event.stopPropagation();
    fecharCategorias();
    return;
  }
  prenderTabNoModal(els.catsModal, event);
});

// Classificacao das categorias de Canais (padrao do provedor, A-Z ou Z-A).
// O card de Configurações pode nao existir; a ordem gravada continua valendo.
if (els.ordemCanais) {
  els.ordemCanais.addEventListener('change', () => {
    writeStored(STORE.channelSort, els.ordemCanais.value);
    renderGroups();
    toast('Classificação das categorias de Canais atualizada.');
  });
}

/* ------------------------------------------------------------------ */
/* controle dos pais (PIN)                                             */
/* ------------------------------------------------------------------ */

let pinDialog = null; // { promise, resolver }

/**
 * Abre um dialogo modal: guarda o foco anterior e torna o fundo inerte
 * (os controles de tras saem da ordem de tabulacao e do leitor de tela).
 */
function abrirModal(modal) {
  if (!modal) return;
  modal._focoAnterior = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modal.hidden = false;
  sincronizarInertDosModais();
}

/** Fecha o dialogo, libera o fundo e devolve o foco ao elemento anterior. */
function fecharModal(modal) {
  if (!modal) return;
  modal.hidden = true;
  sincronizarInertDosModais();
  const anterior = modal._focoAnterior;
  modal._focoAnterior = null;
  if (anterior && document.contains(anterior) && typeof anterior.focus === 'function') {
    try { anterior.focus(); } catch { /* elemento sumiu */ }
  }
}

/** O `.app` fica inerte enquanto qualquer dialogo modal estiver aberto. */
function sincronizarInertDosModais() {
  const aberto = Boolean(els.pinModal && !els.pinModal.hidden)
    || Boolean(els.catsModal && !els.catsModal.hidden)
    || Boolean(els.confirmModal && !els.confirmModal.hidden);
  const app = document.querySelector('.app');
  if (app) app.inert = aberto;
}

/**
 * Prende a tecla Tab dentro do cartao do dialogo.
 *
 * Sem isto o foco escapa para a barra do app (que continua focavel por tras do
 * fundo escurecido) e o aria-modal="true" promete o que nao entrega.
 */
function prenderTabNoModal(modal, event) {
  if (!modal || event.key !== 'Tab') return;
  const focaveis = [...modal.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )].filter((el) => !el.hidden && el.getClientRects().length > 0);
  if (!focaveis.length) {
    event.preventDefault();
    return;
  }
  const primeiro = focaveis[0];
  const ultimo = focaveis[focaveis.length - 1];
  const ativo = document.activeElement;
  if (!modal.contains(ativo)) {
    event.preventDefault();
    primeiro.focus();
    return;
  }
  if (event.shiftKey && ativo === primeiro) {
    event.preventDefault();
    ultimo.focus();
  } else if (!event.shiftKey && ativo === ultimo) {
    event.preventDefault();
    primeiro.focus();
  }
}

/* ---------------- confirmacao de acao destrutiva ---------------- */

let confirmDialog = null; // { promise, resolver }

/**
 * Abre o dialogo de confirmacao e resolve true/false conforme a escolha.
 *
 * O foco entra no "Cancelar": um Enter distraido (ou Esc, ou clique no fundo)
 * cancela a acao, nunca a confirma.
 *
 * @param {object} texto {titulo, descricao, botao}
 * @returns {Promise<boolean>}
 */
function pedirConfirmacao(texto) {
  if (confirmDialog) return confirmDialog.promise;
  let resolver = null;
  const promise = new Promise((resolve) => { resolver = resolve; });
  confirmDialog = { promise, resolver };
  els.confirmTitulo.textContent = texto.titulo || 'Confirmar';
  els.confirmDesc.textContent = texto.descricao || '';
  els.confirmOk.textContent = texto.botao || 'Confirmar';
  abrirModal(els.confirmModal);
  els.confirmCancel.focus();
  return promise;
}

/** Fecha o dialogo de confirmacao e resolve a promessa. */
function fecharConfirmacao(resultado) {
  if (!confirmDialog) return;
  const { resolver } = confirmDialog;
  confirmDialog = null;
  fecharModal(els.confirmModal);
  resolver(resultado);
}

els.confirmOk.addEventListener('click', () => fecharConfirmacao(true));
els.confirmCancel.addEventListener('click', () => fecharConfirmacao(false));
els.confirmModal.addEventListener('click', (event) => {
  // Clique no fundo escurecido cancela, como nos outros dialogos.
  if (event.target === els.confirmModal) fecharConfirmacao(false);
});
els.confirmModal.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    fecharConfirmacao(false);
    return;
  }
  prenderTabNoModal(els.confirmModal, event);
});

/* Textos do dialogo do PIN: o acesso a uma categoria bloqueada. */
const PIN_TEXTO_PADRAO = {
  titulo: 'Categoria bloqueada',
  mensagem: 'Digite o PIN do controle dos pais para abrir esta categoria.',
  botao: 'Desbloquear',
  aviso: 'Categoria desbloqueada.',
};

/**
 * Pede o PIN do controle dos pais.
 *
 * @param {object} [texto] textos do dialogo ({titulo, mensagem, botao}).
 * @returns {Promise<boolean>} true quando o PIN foi aceito.
 */
function pedirPin(texto = PIN_TEXTO_PADRAO) {
  if (pinDialog) return pinDialog.promise;
  let resolver = null;
  const promise = new Promise((resolve) => { resolver = resolve; });
  pinDialog = { promise, resolver, texto };
  els.pinTitulo.textContent = texto.titulo;
  els.pinMensagem.textContent = texto.mensagem;
  els.pinConfirm.textContent = texto.botao;
  els.pinInput.value = '';
  els.pinError.hidden = true;
  abrirModal(els.pinModal);
  els.pinInput.focus();
  return promise;
}

/** Fecha o dialogo do PIN e resolve a promessa. */
function fecharDialogoPin(resultado) {
  if (!pinDialog) return;
  const { resolver } = pinDialog;
  pinDialog = null;
  els.pinInput.value = '';
  fecharModal(els.pinModal);
  resolver(resultado);
}

/** Confere o PIN digitado; se estiver certo, libera a categoria em espera. */
async function confirmarPin() {
  const pin = els.pinInput.value.trim();
  if (!pin) {
    els.pinError.textContent = 'Digite o PIN.';
    els.pinError.hidden = false;
    return;
  }
  try {
    await api.parentalCheck(pin);
  } catch (error) {
    // O dialogo pode ter sido fechado (Esc/cancelar) durante a espera.
    if (!pinDialog) return;
    els.pinError.textContent = error.message || 'PIN incorreto.';
    els.pinError.hidden = false;
    els.pinInput.select();
    return;
  }
  if (!pinDialog) return;
  // O PIN fica so na memoria desta aba (e so' enquanto a categoria bloqueada
  // estiver aberta): recarregar a pagina ou sair dela tranca tudo de novo.
  api.setParentalPin(pin);
  const aviso = pinDialog.texto.aviso;
  fecharDialogoPin(true);
  if (aviso) toast(aviso);
}

els.pinConfirm.addEventListener('click', () => { confirmarPin(); });
els.pinCancel.addEventListener('click', () => fecharDialogoPin(false));
els.pinModal.addEventListener('click', (event) => {
  // Clique no fundo escurecido cancela, como no dialogo de categorias.
  if (event.target === els.pinModal) fecharDialogoPin(false);
});
els.pinModal.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    fecharDialogoPin(false);
    return;
  }
  prenderTabNoModal(els.pinModal, event);
});
els.pinInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  confirmarPin();
});

/**
 * Executa uma chamada que pode pedir o PIN.
 *
 * O servidor responde 403 com `requiresPin` quando a categoria esta bloqueada
 * e o PIN nao foi informado: aqui o app pede a chave e repete a chamada.
 *
 * @param {Function} fn chamada da API
 * @returns {Promise<object>}
 */
async function comPin(fn) {
  try {
    return await fn();
  } catch (error) {
    if (!error.requiresPin) throw error;
    const liberado = await pedirPin();
    if (!liberado) throw error;
    return fn();
  }
}

/** Troca o PIN do controle dos pais (o servidor exige o PIN atual). */
els.parentalForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const atual = els.pinAtual.value.trim();
  const novo = els.pinNovo.value.trim();
  const confirma = els.pinConfirma.value.trim();
  if (!novo || !confirma) {
    toast('Preencha o novo PIN e a confirmação.', 'error');
    return;
  }
  if (novo !== confirma) {
    toast('A confirmação não bate com o novo PIN.', 'error');
    els.pinConfirma.select();
    return;
  }
  try {
    await api.parentalChangePin(atual, novo);
  } catch (error) {
    toast(error.message || 'Não foi possível trocar o PIN.', 'error');
    return;
  }
  // Trocar o PIN acontece nas Configuracoes (fora de qualquer categoria):
  // nenhuma categoria fica desbloqueada por isso.
  trancarCategoriaBloqueada();
  els.pinAtual.value = '';
  els.pinNovo.value = '';
  els.pinConfirma.value = '';
  await atualizaInfoParental();
  toast('PIN do controle dos pais atualizado.');
});

/* ------------------------------------------------------------------ */
/* playlists (varios provedores M3U), dentro das Configuracoes          */
/* ------------------------------------------------------------------ */

/**
 * Id da playlist que esta em edicao na lista (vazio = nenhuma).
 *
 * A edicao acontece na propria linha da lista: o item vira o formulario
 * (nome + URL) enquanto o usuario edita.
 */
let playlistEditando = '';

/** Lista de playlists guardadas no navegador. */
function readPlaylists() {
  const lista = readStored(STORE.playlists, []);
  if (!Array.isArray(lista)) return [];
  return lista
    .filter((p) => p && typeof p.url === 'string' && p.url.trim())
    .map((p) => ({
      id: String(p.id || p.url),
      name: String(p.name || '').trim(),
      url: p.url.trim(),
      epgUrl: typeof p.epgUrl === 'string' ? p.epgUrl.trim() : '',
    }));
}

function writePlaylists(lista) {
  writeStored(STORE.playlists, lista);
}

/** Nome de exibicao: o que o usuario digitou ou, na falta, o host. */
function playlistName(entrada) {
  if (entrada.name) return entrada.name;
  try {
    return new URL(entrada.url).host;
  } catch {
    return entrada.url;
  }
}

/**
 * EPG derivado da URL da playlist (Xtream: get.php vira xmltv.php).
 *
 * @returns {string} a URL do XMLTV ou '' quando nao da para derivar.
 */
function derivarEpgUrl(url) {
  try {
    const u = new URL(url);
    if (!/\/get\.php$/i.test(u.pathname)) return '';
    u.pathname = u.pathname.replace(/\/get\.php$/i, '/xmltv.php');
    u.searchParams.delete('type');
    return u.toString();
  } catch {
    return '';
  }
}

/**
 * Le uma URL http/https. Sem esquema, usa o esquema padrao informado (ou
 * devolve null quando nao ha padrao).
 *
 * @param {string} raw texto digitado
 * @param {string} [esquemaPadrao] ex.: 'http://' para o servidor Xtream
 * @returns {URL|null}
 */
function lerUrlHttp(raw, esquemaPadrao = '') {
  let texto = String(raw || '').trim();
  if (!texto) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(texto)) {
    if (!esquemaPadrao) return null;
    texto = esquemaPadrao + texto;
  }
  try {
    const u = new URL(texto);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Monta a URL M3U (get.php) de um provedor Xtream a partir dos dados que o
 * usuario informou. O resto do app ja' entende get.php: o parser de M3U, a
 * API player_api.php e o EPG derivado (xmltv.php) saem dessa mesma URL.
 *
 * @param {string} servidor endereco do painel (ex.: http://host:8080)
 * @param {string} usuario usuario do Xtream
 * @param {string} senha senha do Xtream
 * @returns {string} a URL ou '' quando os dados sao invalidos
 */
function montarUrlXtream(servidor, usuario, senha) {
  const u = lerUrlHttp(servidor, 'http://');
  const user = String(usuario || '').trim();
  const pass = String(senha || '').trim();
  if (!u || !user || !pass) return '';
  // Se o usuario colar o endereco completo de um painel (get.php,
  // player_api.php...), ficamos so' com a base antes do endpoint.
  const caminho = u.pathname
    .replace(/\/(?:get|player_api|xmltv)\.php$/i, '')
    .replace(/\/+$/, '');
  const base = `${u.protocol}//${u.host}${caminho}`;
  const url = new URL(`${base}/get.php`);
  url.searchParams.set('username', user);
  url.searchParams.set('password', pass);
  url.searchParams.set('type', 'm3u_plus');
  return url.toString();
}

/**
 * Resolve o EPG de uma playlist: usa a URL informada (opcional) ou deriva o
 * xmltv.php quando a playlist e' um get.php do Xtream.
 *
 * @returns {{ok: boolean, url: string}} ok=false quando a URL do EPG e' invalida
 */
function resolverEpgUrl(playlistUrl, epgInformado) {
  const texto = String(epgInformado || '').trim();
  if (!texto) return { ok: true, url: derivarEpgUrl(playlistUrl) };
  const u = lerUrlHttp(texto, 'https://');
  if (!u) return { ok: false, url: '' };
  return { ok: true, url: u.toString() };
}

/**
 * Desenha a lista de playlists: as que o usuario guardou neste navegador.
 *
 * O player nao tem playlist padrao: a lista comeca vazia e o usuario cola
 * a URL de qualquer servidor. Tudo que aparece aqui foi adicionado por ele.
 */
function renderPlaylists() {
  const lista = readPlaylists();
  const ativa = readStored(STORE.playlist, '');
  els.playlistsList.innerHTML = '';

  for (const entrada of lista) {
    const emUso = entrada.url === ativa;

    const item = document.createElement('li');
    item.className = 'pl-item';
    if (emUso) item.classList.add('on');

    // Em edicao: a linha inteira vira o formulario (nome + URL).
    if (playlistEditando === entrada.id) {
      item.classList.add('editando');
      item.appendChild(formularioEdicaoPlaylist(entrada));
      els.playlistsList.appendChild(item);
      continue;
    }

    const info = document.createElement('div');
    info.className = 'pl-info';
    // A parte da ESQUERDA do cartao inteira seleciona a playlist — no lugar do
    // botao "Usar", que era um alvo pequeno e mais um elemento na fileira. O
    // cartao nao pode ser um <button> (tem botoes dentro), entao o `info` entra
    // com papel de botao: clicavel, focado por teclado e acionado por
    // Enter/Espaco.
    info.setAttribute('role', 'button');
    info.tabIndex = 0;
    info.title = emUso
      ? `${playlistName(entrada)} (em uso)`
      : `Usar ${playlistName(entrada)}`;
    info.setAttribute('aria-label', emUso
      ? `${playlistName(entrada)} (em uso)`
      : `Usar ${playlistName(entrada)}`);
    const selecionar = () => {
      if (emUso) return; // ja' esta' carregada
      usarPlaylist(entrada.url).catch(() => {});
    };
    info.addEventListener('click', selecionar);
    info.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      selecionar();
    });
    const nome = document.createElement('span');
    nome.className = 'pl-name';
    nome.textContent = playlistName(entrada);
    // No lugar do endereco do servidor, a data de expiracao da assinatura.
    const validade = document.createElement('span');
    validade.className = 'pl-validade';
    preencherValidadePlaylist(validade, entrada.url);
    info.append(nome, validade);

    const acoes = document.createElement('div');
    acoes.className = 'pl-actions';
    // Recarregar: baixa a playlist de novo do provedor (ignora o cache do
    // servidor, que dura 30 minutos).
    const recarregar = document.createElement('button');
    recarregar.type = 'button';
    recarregar.className = 'ico-btn';
    recarregar.title = 'Recarregar playlist';
    recarregar.setAttribute('aria-label', `Recarregar ${playlistName(entrada)}`);
    recarregar.dataset.action = 'reload';
    recarregar.dataset.url = entrada.url;
    recarregar.appendChild(icone(
      'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8',
      'M21 3v5h-5',
      'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16',
      'M8 16H3v5',
    ));
    acoes.appendChild(recarregar);
    // Remover: apaga a entrada da lista do navegador.
    const remover = document.createElement('button');
    remover.type = 'button';
    remover.className = 'ico-btn';
    remover.title = 'Remover playlist';
    remover.setAttribute('aria-label', `Remover ${playlistName(entrada)}`);
    remover.dataset.action = 'remove';
    remover.dataset.id = entrada.id;
    remover.appendChild(icone('M4 7h16', 'M9 7V5h6v2', 'M6 7l1 12h10l1-12', 'M10 11v5', 'M14 11v5'));
    acoes.appendChild(remover);

    item.append(info, acoes);
    // O espaco vazio do cartao (entre o nome/URL e os botoes de acao) tambem
    // seleciona a playlist. O clique so vale quando cai DIRETO no cartao: os
    // botoes de acao e a propria `.pl-info` tratam o proprio clique (e o clique
    // neles nao borbulha pra ca como "espaco vazio").
    item.addEventListener('click', (event) => {
      if (event.target !== item) return;
      selecionar();
    });
    els.playlistsList.appendChild(item);
  }

  // Card "Salvas" vazio sem explicacao parecia erro: agora diz o que fazer.
  if (!lista.length) {
    const vazio = document.createElement('li');
    vazio.className = 'pl-empty';
    vazio.textContent = 'Nenhuma playlist salva.';
    els.playlistsList.appendChild(vazio);
  }
  if (lista.length) agendarCargaValidadesPlaylists();
}

/** Icone em SVG (o mesmo desenho de traço dos botoes do app). */
function icone(...caminhos) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of caminhos) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

/** Formulario de edicao de uma playlist salva (nome + URL). */
function formularioEdicaoPlaylist(entrada) {
  const form = document.createElement('form');
  form.className = 'pl-edit';
  form.dataset.id = entrada.id;

  const campos = document.createElement('div');
  campos.className = 'pl-edit-campos';

  const nome = document.createElement('input');
  nome.type = 'text';
  nome.className = 'pl-edit-nome';
  nome.value = entrada.name || '';
  nome.placeholder = 'Nome do provedor';
  nome.required = true;
  nome.setAttribute('aria-required', 'true');
  nome.setAttribute('aria-label', 'Nome da playlist');

  const url = document.createElement('input');
  url.type = 'text';
  url.className = 'pl-edit-url';
  url.value = entrada.url;
  url.placeholder = 'https://servidor.com/get.php?username=...&type=m3u_plus';
  url.setAttribute('aria-label', 'URL da playlist');

  campos.append(nome, url);

  const acoes = document.createElement('div');
  acoes.className = 'pl-actions';
  const salvar = document.createElement('button');
  salvar.type = 'submit';
  salvar.className = 'btn primary';
  salvar.textContent = 'Salvar';
  const cancelar = document.createElement('button');
  cancelar.type = 'button';
  cancelar.className = 'btn ghost';
  cancelar.textContent = 'Cancelar';
  cancelar.dataset.action = 'edit-cancel';
  acoes.append(salvar, cancelar);

  form.append(campos, acoes);
  return form;
}

/** Abre o formulario de edicao de uma playlist salva. */
function editarPlaylist(id) {
  if (!readPlaylists().some((p) => p.id === id)) return;
  playlistEditando = id;
  renderPlaylists();
  const campo = els.playlistsList.querySelector('.pl-edit-nome');
  if (campo) {
    campo.focus();
    campo.select();
  }
}

/** Fecha o formulario de edicao sem gravar nada. */
function cancelarEdicaoPlaylist() {
  if (!playlistEditando) return;
  playlistEditando = '';
  renderPlaylists();
}

/**
 * Grava a edicao de uma playlist salva.
 *
 * @param {string} id id da entrada
 * @param {string} nome novo nome (obrigatorio)
 * @param {string} url nova URL da playlist M3U
 */
function salvarEdicaoPlaylist(id, nome, url) {
  const lista = readPlaylists();
  const alvo = lista.find((p) => p.id === id);
  if (!alvo) return;
  const nomeLimpo = String(nome || '').trim();
  if (!nomeLimpo) {
    toast('Informe um nome para a playlist.', 'error');
    return;
  }
  const limpa = String(url || '').trim();
  if (!limpa) {
    toast('Informe a URL da playlist M3U.', 'error');
    return;
  }
  let parsed = null;
  try {
    parsed = new URL(limpa);
  } catch {
    toast('URL inválida.', 'error');
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    toast('A URL da playlist precisa ser http ou https.', 'error');
    return;
  }
  if (lista.some((p) => p.id !== id && p.url === limpa)) {
    toast('Essa playlist já está na lista.', 'error');
    return;
  }

  const urlMudou = limpa !== alvo.url;
  const eraAtiva = readStored(STORE.playlist, '') === alvo.url;
  const urlAnterior = alvo.url;
  alvo.name = nomeLimpo;
  alvo.url = limpa;
  // A URL trocada invalida o EPG derivado e a validade consultada.
  if (urlMudou) {
    alvo.epgUrl = derivarEpgUrl(limpa);
    playlistContas.delete(urlAnterior);
    playlistContas.delete(limpa);
    playlistContasPromessas.delete(limpa);
  }
  writePlaylists(lista);
  playlistEditando = '';
  renderPlaylists();
  toast(`Playlist "${playlistName(alvo)}" atualizada.`);
  // A playlist em uso, com a URL trocada, precisa recarregar.
  if (urlMudou && eraAtiva) usarPlaylist(limpa).catch(() => {});
}

/**
 * Passa a usar uma playlist.
 *
 * O servidor guarda a playlist em cache por 30 minutos: voltar para uma
 * playlist usada ha pouco nao baixa os 76 MB de novo.
 *
 * @param {string} url URL da playlist M3U
 * @returns {Promise<boolean>} true quando a carga deu certo.
 */
async function usarPlaylist(url) {
  if (!url) return false;
  // Trocar/adicionar playlist passa pela tela de carregamento e termina na
  // tela inicial (a biblioteca do provedor anterior nao faz mais sentido).
  mostrarSplash();
  beginFreshLoad();
  // Trocar de provider nao pode "restaurar" o canal da playlist anterior.
  skipNextRestore = true;
  // O EPG segue a playlist, mas JA' fora da tela de carregamento: a splash
  // fecha com a playlist e a grade dos canais preenche sozinha depois.
  const entrada = readPlaylists().find((p) => p.url === url);
  const epgUrl = (entrada && entrada.epgUrl) || derivarEpgUrl(url);
  const epgAtual = readStored(STORE.epg, '');
  // Playlist sem EPG (o EPG e' opcional): o XMLTV guardado de outra playlist
  // nao pode continuar valendo.
  if (!epgUrl && epgAtual) {
    removeStored(STORE.epg);
    state.epgLoaded = false;
  }
  const baixarEpg = Boolean(epgUrl && epgUrl !== epgAtual);
  // A nova playlist pode ter um EPG diferente: nao tratar o atual como valido
  // ate a carga (ou a leitura do cache de hoje) terminar.
  if (baixarEpg) state.epgLoaded = false;
  const ok = await splashAguardar(loadPlaylist(url));
  // Em caso de erro a splash ja' esta mostrando o aviso e se fecha sozinha:
  // esconderSplash nao fecha antes do timer do erro.
  esconderSplash();
  // O EPG desce DEPOIS da playlist (os dois juntos fazem o provedor devolver o
  // XMLTV vazio), em segundo plano — sem segurar a splash.
  if (ok && baixarEpg) carregarEpgDepois(epgUrl).catch(() => {});
  if (!ok) {
    renderPlaylists();
    return false;
  }
  renderPlaylists();
  showView('home');
  return true;
}

/**
 * Recarrega a playlist do provedor, ignorando o cache do servidor.
 *
 * O servidor guarda a playlist em cache por 30 minutos: recarregar baixa e
 * indexa tudo de novo. A playlist **em uso** recarrega no app (o catalogo
 * muda); as outras so refrescam o cache do servidor (o "Usar" passa a trazer
 * a versao nova).
 *
 * @param {string} url URL da playlist M3U
 * @param {HTMLButtonElement} [botao] botao que disparou (fica girando)
 * @returns {Promise<boolean>} true quando deu certo
 */
async function recarregarPlaylist(url, botao) {
  if (!url) return false;
  // Recarregar tambem abre a tela de carregamento.
  mostrarSplash();
  if (botao) {
    botao.disabled = true;
    botao.classList.add('carregando');
  }
  const emUso = readStored(STORE.playlist, '') === url;
  // O EPG desce depois da playlist, ja' fora da tela de carregamento.
  const entrada = readPlaylists().find((p) => p.url === url);
  const epgUrl = (entrada && entrada.epgUrl) || derivarEpgUrl(url);
  let ok = false;
  let erro = '';
  try {
    if (emUso) {
      // A playlist em uso: o app recarrega o catalogo inteiro.
      ok = await splashAguardar(loadPlaylist(url, true));
    } else {
      // As outras: so o cache do servidor e' renovado (o app nao troca de
      // playlist por causa de um recarregamento).
      await splashAguardar(api.playlist(url, true));
      ok = true;
    }
  } catch (err) {
    console.warn('[recarga] falhou:', err && err.message);
    erro = (err && err.message) || '';
    ok = false;
  }
  // Falha em playlist que nao esta em uso nao passa por loadPlaylist: mostra
  // o erro na tela de carregamento como nas outras cargas.
  if (!ok && erro && !splashComErro) mostrarErroSplash(erro);
  esconderSplash();
  // EPG depois da playlist (os dois juntos fazem o provedor devolver o XMLTV
  // vazio), em segundo plano — sem segurar a splash.
  if (ok && epgUrl) carregarEpgDepois(epgUrl).catch(() => {});
  if (botao) {
    botao.disabled = false;
    botao.classList.remove('carregando');
  }
  // A recarga pode trazer uma validade nova do provedor.
  playlistContas.delete(url);
  playlistContasPromessas.delete(url);
  renderPlaylists();
  // Com erro na tela de carregamento o aviso ja' esta la: o toast nao
  // empurraria ninguem para ver uma mensagem em duplicidade.
  if (ok || !splashComErro) {
    toast(
      ok ? 'Playlist recarregada.' : 'Não foi possível recarregar a playlist.',
      ok ? 'ok' : 'error',
    );
  }
  if (ok) showView('home');
  return ok;
}

/**
 * Limpa tudo que o app guardou de uma playlist: o cache do servidor
 * (indice em memoria + disco, playlist e EPG) e os dados do navegador
 * (favoritos, progresso, historicos, categorias bloqueadas e a marcacao de
 * recarga diaria). E' por URL: as outras playlists continuam com as delas.
 *
 * Usado ao remover uma playlist e ao adicionar uma nova: nos dois casos a
 * proxima carga precisa vir fresca do provedor, nao do cache de uma visita
 * anterior.
 *
 * @param {string} url URL da playlist M3U
 * @param {string} [epgUrl] URL do XMLTV (derivada da playlist quando omitida)
 */
async function limparCacheDaPlaylist(url, epgUrl) {
  const epg = epgUrl || derivarEpgUrl(url);
  // A validade guardada na tela tambem e' do cache: some junto com a playlist.
  playlistContas.delete(url);
  playlistContasPromessas.delete(url);
  await api.clearCache({ url, epgUrl: epg }).catch(() => {});
  limparCacheLocalPlaylist(url);
  if (epg && readStored(STORE.epg, '') === epg) {
    removeStored(STORE.epg);
    state.epgLoaded = false;
  }
}

/**
 * Devolve a tela ao estado "sem playlist".
 *
 * Chamado quando a playlist ativa e removida e nao sobra nenhuma: o
 * catalogo/historico/EPG da playlist apagada some da tela (os dados dela
 * ja foram limpos pelo backend e pelo navegador).
 */
function resetarEstadoPlaylist() {
  trancarCategoriaBloqueada();
  state.groups = [];
  state.total = 0;
  state.seriesTotal = 0;
  state.typeCounts = { live: 0, movie: 0, series: 0 };
  state.categories = { live: [], movie: [], series: [] };
  state.categoriesSource = { live: 'playlist', movie: 'playlist', series: 'playlist' };
  state.group = null;
  state.kind = 'live';
  state.query = '';
  state.offset = 0;
  state.totalMatches = 0;
  state.current = null;
  state.currentId = null;
  state.favorites = new Set();
  state.favoritesOnly = false;
  state.favoriteKinds.clear();
  state.recent = [];
  state.progress = [];
  state.watched = [];
  state.historySafe.recent.clear();
  state.historySafe.progress.clear();
  // A resposta em cache "validada" pode se referir a playlist anterior.
  historicoCache = { escopo: null, em: 0, resposta: null };
  state.continueOnly = false;
  state.recentOnly = false;
  state.epgLoaded = false;
  els.search.value = '';
  els.channels.innerHTML = '';
  els.catalog.innerHTML = '';
  els.channels.hidden = false;
  els.catalog.hidden = true;
  if (els.epgNow) els.epgNow.textContent = '';
  if (els.epgList) els.epgList.innerHTML = '';
  syncKindTabs();
  renderGroups();
  showView('home');
}

/**
 * Salva uma playlist na lista do navegador.
 *
 * A lista nao tem limite: o usuario pode guardar quantas playlists quiser.
 * Uma playlist recem-adicionada tem o cache limpo: a primeira carga baixa
 * tudo do provedor (e nao do cache de uma visita anterior) e os dados
 * locais comecam zerados.
 *
 * @param {string} nome nome de exibicao (obrigatorio)
 * @param {string} url URL da playlist M3U
 * @param {string} [epgInformado] URL do EPG (opcional; vazio deriva do Xtream)
 * @returns {Promise<boolean>} true quando a playlist foi salva
 */
async function salvarPlaylist(nome, url, epgInformado = '') {
  const nomeLimpo = String(nome || '').trim();
  if (!nomeLimpo) {
    toast('Informe um nome para a playlist.', 'error');
    return false;
  }
  const limpa = String(url || '').trim();
  if (!limpa) {
    toast('Informe a URL da playlist M3U.', 'error');
    return false;
  }
  let parsed = null;
  try {
    parsed = new URL(limpa);
  } catch {
    toast('URL inválida.', 'error');
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    toast('A URL da playlist precisa ser http ou https.', 'error');
    return false;
  }
  const epg = resolverEpgUrl(limpa, epgInformado);
  if (!epg.ok) {
    toast('URL do EPG inválida.', 'error');
    return false;
  }
  const lista = readPlaylists();
  if (lista.some((p) => p.url === limpa)) {
    // Ja esta na lista: nao e' erro — a playlist so precisa ser carregada.
    return true;
  }
  const entrada = {
    // Id unico mesmo quando duas playlists sao salvas no mesmo instante.
    id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    name: nomeLimpo,
    url: limpa,
    epgUrl: epg.url,
  };
  lista.push(entrada);
  writePlaylists(lista);
  // Playlist nova: o cache e' limpo para a primeira carga vir fresca do
  // provedor (servidor e navegador).
  await limparCacheDaPlaylist(entrada.url, entrada.epgUrl);
  renderPlaylists();
  return true;
}

/**
 * Remove uma playlist da lista do navegador.
 *
 * Antes de sair da lista, a playlist tem o cache apagado no servidor (indice
 * em memoria, programacao e arquivos em disco): excluir a playlist nao pode
 * deixar os 76 MB dela presos no cache. O EPG que estava em uso tambem sai do
 * navegador para o app nao apontar para um XMLTV de uma playlist que nao
 * existe mais.
 */
async function removerPlaylist(id) {
  const lista = readPlaylists();
  const alvo = lista.find((p) => p.id === id);
  if (!alvo) return;
  const restantes = lista.filter((p) => p.id !== id);
  writePlaylists(restantes);
  if (playlistEditando === id) playlistEditando = '';
  const emUso = readStored(STORE.playlist, '') === alvo.url;
  const epgAlvo = alvo.epgUrl || derivarEpgUrl(alvo.url);
  // A limpeza e' por URL: as outras playlists continuam com o cache delas.
  // Cobre o servidor (disco/memoria, playlist e EPG) e o navegador
  // (favoritos, progresso, historicos e a marcacao de recarga diaria).
  await limparCacheDaPlaylist(alvo.url, epgAlvo);
  // A playlist em uso sumiu: o app volta para a primeira que sobrou (se
  // houver alguma — o player nao tem playlist padrao).
  if (emUso) {
    removeStored(STORE.playlist);
    const proxima = restantes[0]?.url || '';
    if (proxima) {
      usarPlaylist(proxima).catch(() => {});
    } else {
      // Nao sobrou nenhuma: limpa o estado para nao mostrar o catalogo da
      // playlist que acabou de sair (e o EPG voltado para ela).
      resetarEstadoPlaylist();
    }
  }
  renderPlaylists();
  toast(`Playlist "${playlistName(alvo)}" removida.`);
}

/**
 * Alterna o formulario de adicionar playlist entre M3U (URL) e Xtream
 * (servidor + usuario + senha). O campo de EPG e' comum aos dois.
 */
function definirTipoPlaylistFormulario(tipo) {
  const xtream = tipo === 'xtream';
  els.playlistsTipoM3u.setAttribute('aria-pressed', String(!xtream));
  els.playlistsTipoXtream.setAttribute('aria-pressed', String(xtream));
  els.playlistsCampoUrl.hidden = xtream;
  els.playlistsCamposXtream.hidden = !xtream;
}

/**
 * Abre o formulario de adicionar playlist.
 *
 * O botao "+" do cabecalho do card da lugar ao formulario (nome + URL ou
 * dados do Xtream + EPG opcional), que ocupa o topo do card: assim a acao
 * fica onde a lista aparece, sem empurrar a pagina para outra tela.
 */
function abrirFormularioPlaylist() {
  els.playlistsForm.hidden = false;
  els.playlistsAdd.hidden = true;
  definirTipoPlaylistFormulario('m3u');
  els.playlistsName.focus();
}

/** Fecha o formulario e devolve o foco ao botao "Adicionar playlist". */
function fecharFormularioPlaylist(devolverFoco = false) {
  if (els.playlistsForm.hidden) return;
  els.playlistsForm.hidden = true;
  els.playlistsName.value = '';
  els.playlistsUrl.value = '';
  els.playlistsServidor.value = '';
  els.playlistsUsuario.value = '';
  els.playlistsSenha.value = '';
  els.playlistsEpg.value = '';
  definirTipoPlaylistFormulario('m3u');
  els.playlistsAdd.hidden = false;
  if (devolverFoco) els.playlistsAdd.focus();
}

/** Abre as Configuracoes (onde ficam as playlists), recordando a origem. */
function openPlaylistsView() {
  const here = currentView();
  if (here !== 'settings') previousView = here;
  showView('settings');
  // Entrar nas Configuracoes sempre comeca pela lista, nao pelo formulario.
  fecharFormularioPlaylist();
}



els.playlistsAdd.addEventListener('click', () => abrirFormularioPlaylist());
els.playlistsCancel.addEventListener('click', () => fecharFormularioPlaylist(true));
els.playlistsTipoM3u.addEventListener('click', () => definirTipoPlaylistFormulario('m3u'));
els.playlistsTipoXtream.addEventListener('click', () => definirTipoPlaylistFormulario('xtream'));

els.playlistsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const xtream = els.playlistsTipoXtream.getAttribute('aria-pressed') === 'true';
  let url = els.playlistsUrl.value.trim();
  if (xtream) {
    const servidor = els.playlistsServidor.value.trim();
    const usuario = els.playlistsUsuario.value.trim();
    const senha = els.playlistsSenha.value.trim();
    if (!servidor) {
      toast('Informe o servidor do Xtream.', 'error');
      els.playlistsServidor.focus();
      return;
    }
    if (!usuario) {
      toast('Informe o usuário do Xtream.', 'error');
      els.playlistsUsuario.focus();
      return;
    }
    if (!senha) {
      toast('Informe a senha do Xtream.', 'error');
      els.playlistsSenha.focus();
      return;
    }
    url = montarUrlXtream(servidor, usuario, senha);
    if (!url) {
      toast('Servidor inválido. Use algo como http://servidor.com:8080.', 'error');
      els.playlistsServidor.focus();
      return;
    }
  }
  const nome = els.playlistsName.value.trim();
  if (!nome) {
    toast('Informe um nome para a playlist.', 'error');
    els.playlistsName.focus();
    return;
  }
  const epg = els.playlistsEpg.value.trim();
  // salvarPlaylist valida a URL (e o EPG) e nao duplica uma playlist ja salva.
  if (!await salvarPlaylist(nome, url, epg)) return;
  fecharFormularioPlaylist();
  // Adicionar e' adicionar e usar: carrega a playlist recem-salva.
  await usarPlaylist(url);
});

els.playlistsList.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const acao = button.dataset.action;
  if (acao === 'reload') recarregarPlaylist(button.dataset.url, button).catch(() => {});
  else if (acao === 'edit') editarPlaylist(button.dataset.id);
  else if (acao === 'edit-cancel') cancelarEdicaoPlaylist();
  else if (acao === 'remove') removerPlaylist(button.dataset.id).catch(() => {});
});

// Edicao do nome/URL: o formulario vive dentro da linha da lista.
els.playlistsList.addEventListener('submit', (event) => {
  const form = event.target.closest('form.pl-edit');
  if (!form) return;
  event.preventDefault();
  const nome = form.querySelector('.pl-edit-nome');
  if (!nome.value.trim()) {
    toast('Informe um nome para a playlist.', 'error');
    nome.focus();
    return;
  }
  salvarEdicaoPlaylist(
    form.dataset.id,
    nome.value,
    form.querySelector('.pl-edit-url').value
  );
});

/* ------------------------------------------------------------------ */
/* grupos                                                              */
/* ------------------------------------------------------------------ */

/**
 * Fecha a pagina de detalhes quando o usuario escolhe uma categoria.
 *
 * O painel de categorias fica visivel ao lado da pagina de detalhes:
 * escolher outra categoria ali significa "voltar para o catalogo", entao a
 * pagina de detalhes sai de cena.
 */
function fecharDetalhesAoEscolherCategoria() {
  if (!state.vodDetail.aberto) return;
  closeVodDetail();
  // Sem pagina de detalhes: o proximo playback nao tem para onde voltar.
  state.vodContexto = null;
  state.vodContextoDaBusca = false;
}

function renderGroups() {
  els.groups.innerHTML = '';

  // Pseudo-categorias no topo da lista: o historico do usuario ("Visto
  // Recentemente" nos canais, "Continue Assistindo" em filmes/series) e
  // "Favoritos" (os itens marcados com estrela). Nenhuma vem do provedor: sao
  // filtros do app. O "Todos" nao existe — a aba comeca vazia, esperando o
  // usuario escolher uma categoria.
  const pseudo = [];
  if (state.kind === 'live') {
    // "Visto Recentemente": os canais que o usuario assistiu, do mais
    // recente para o mais antigo (o historico fica no navegador). Na aba
    // Canais ele abre a lista, entao fica no topo, antes dos filtros.
    pseudo.push({
      key: '__recent__',
      label: 'Visto Recentemente',
      count: countRecent(),
      selected: state.recentOnly,
      title: 'Mostrar os canais vistos recentemente',
    });
  }
  if (isVodKind()) {
    pseudo.push({
      key: '__continue__',
      label: 'Continue Assistindo',
      count: countProgressOfKind(state.kind),
      selected: state.continueOnly,
      title: 'Retomar o que você parou de assistir',
    });
  }
  pseudo.push({
    key: '__fav__',
    label: 'Favoritos',
    count: countFavoritesOfKind(state.kind),
    selected: state.favoritesOnly,
    title: 'Mostrar apenas os favoritos',
  });

  for (const entry of pseudo) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(entry.selected));
    button.dataset.key = entry.key;
    button.title = entry.title;

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = entry.label;

    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = entry.count.toLocaleString('pt-BR');

    button.append(label, count);
    button.addEventListener('click', () => {
      if (entry.key === '__continue__') {
        // Ja' selecionado: clicar de novo nao faz nada (nao fecha a lista).
        if (state.continueOnly) return;
        state.continueOnly = true;
        state.favoritesOnly = false;
        state.recentOnly = false;
        state.group = null;
      } else if (entry.key === '__recent__') {
        // Ja' selecionado: nada acontece.
        if (state.recentOnly) return;
        state.recentOnly = true;
        state.continueOnly = false;
        state.favoritesOnly = false;
        state.group = null;
      } else {
        // Favoritos: clicar no ja' ativo nao desliga o filtro. Para sair,
        // escolha outra categoria.
        if (state.favoritesOnly) return;
        state.continueOnly = false;
        state.recentOnly = false;
        state.favoritesOnly = true;
        state.group = null;
      }
      // Escolher uma categoria fecha a pagina de detalhes (o catalogo volta
      // a ser a tela principal).
      fecharDetalhesAoEscolherCategoria();
      renderGroups();
      loadChannels({ reset: true });
    });
    li.appendChild(button);
    els.groups.appendChild(li);
  }

  // As categorias do provedor, ja separadas por tipo de conteudo: a aba
  // "Canais" ve so as categorias de live, "Filmes" as de vod e "Series" as
  // de series (a API Xtream entrega a taxonomia de cada uma). As bloqueadas
  // continuam no painel com cadeado; em Canais a ordem segue a
  // classificacao escolhida.
  const categorias = visibleCategories(state.kind);
  for (const category of categorias) {
    const entry = {
      key: category.key,
      label: category.label,
      count: category.count,
      depth: category.depth || 0,
      // Categoria bloqueada nas Configuracoes: pede o PIN para abrir.
      blocked: categoriaBloqueada(state.kind, category.key),
    };
    const selected = entry.key === state.group && !state.favoritesOnly;

    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(selected));
    button.dataset.key = entry.key;
    button.title = selected ? 'Clique de novo para ver todos' : entry.label;
    // Categoria-filha (hierarquia do Xtream): recuada para dar contexto.
    if (entry.depth) li.classList.add('child');

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = entry.label;

    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = entry.count.toLocaleString('pt-BR');

    if (entry.blocked) {
      // Cadeado: avisa que a categoria esta bloqueada e pede o PIN.
      const cadeado = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      cadeado.setAttribute('class', 'cat-lock');
      cadeado.setAttribute('viewBox', '0 0 24 24');
      cadeado.setAttribute('fill', 'none');
      cadeado.setAttribute('stroke', 'currentColor');
      cadeado.setAttribute('stroke-width', '1.8');
      cadeado.setAttribute('stroke-linecap', 'round');
      cadeado.setAttribute('stroke-linejoin', 'round');
      cadeado.setAttribute('aria-hidden', 'true');
      const corpo = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      corpo.setAttribute('d', 'M7 11V8a5 5 0 0 1 10 0v3');
      const arco = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      arco.setAttribute('x', '5');
      arco.setAttribute('y', '11');
      arco.setAttribute('width', '14');
      arco.setAttribute('height', '10');
      arco.setAttribute('rx', '2');
      cadeado.append(corpo, arco);
      button.appendChild(cadeado);
    }

    button.append(label, count);
    button.addEventListener('click', () => {
      // Clicar na categoria ja' selecionada nao faz nada (nao fecha a lista).
      if (selected) return;
      state.group = entry.key;
      state.favoritesOnly = false;
      state.continueOnly = false;
      state.recentOnly = false;
      // Escolher uma categoria fecha a pagina de detalhes (o catalogo volta
      // a ser a tela principal).
      fecharDetalhesAoEscolherCategoria();
      renderGroups();
      loadChannels({ reset: true });
    });
    li.appendChild(button);
    els.groups.appendChild(li);
  }
  atualizarCabecalhoLista();
}

/**
 * Titulo do cabecalho do painel.
 *
 * Mostra o que esta em cena (categoria, busca ou filtro historico). E' so'
 * leitura do estado: nao pede nada ao servidor.
 */
function atualizarCabecalhoLista() {
  if (!els.listHeadTitle) return;
  const kind = KINDS[state.kind] || KINDS.live;
  let titulo = kind.label;
  if (state.query) {
    titulo = 'Resultados da busca';
  } else if (state.favoritesOnly) {
    titulo = 'Favoritos';
  } else if (state.continueOnly) {
    titulo = 'Continue Assistindo';
  } else if (state.recentOnly) {
    titulo = 'Visto Recentemente';
  } else if (state.group) {
    const categorias = state.categories[state.kind] || [];
    const categoria = categorias.find((cat) => cat.key === state.group);
    if (categoria) titulo = categoria.label;
  }
  els.listHeadTitle.textContent = titulo;
  els.listHeadTitle.title = titulo;
}

/* ------------------------------------------------------------------ */
/* lista de canais                                                     */
/* ------------------------------------------------------------------ */

let loadGeneration = 0;
let channelsController = null;

async function loadChannels({ reset = false } = {}) {
  // Toda nova chamada invalida a resposta de chamadas anteriores (trocando
  // de aba/categoria a resposta antiga de uma API lenta poderia pintar a
  // lista da aba nova).
  const generation = ++loadGeneration;
  // Cancelar a consulta anterior evita que trocas rapidas de categoria
  // deixem varias listas disputando a mesma grade.
  if (channelsController) channelsController.abort();
  channelsController = new AbortController();
  // Trocar de categoria/aba tambem encerra o detalhe que estava aberto (ou
  // carregando): o pedido dele nao tem mais para quem responder, e cada um
  // desses ocupa uma conexao com o provedor.
  cancelarDetalhe();
  state.loading = true;
  recarregarBiblioteca = false;
  // A biblioteca esta dentro de uma categoria bloqueada? So' continua
  // desbloqueada se for exatamente a mesma categoria que o PIN liberou.
  const emCategoriaBloqueada = Boolean(
    !state.query
    && !state.favoritesOnly
    && !state.continueOnly
    && !state.recentOnly
    && state.group
    && categoriaBloqueada(state.kind, state.group),
  );
  const mantemDesbloqueio = emCategoriaBloqueada && state.categoriaDesbloqueada === state.group;
  if (!mantemDesbloqueio) {
    const estavaDesbloqueada = Boolean(state.categoriaDesbloqueada);
    trancarCategoriaBloqueada();
    // Sair da categoria bloqueada nao pode deixar os cartoes dela na tela
    // enquanto a proxima lista chega (nem em outro filtro/aba).
    if (estavaDesbloqueada && (els.channels.children.length || els.catalog.children.length)) {
      els.channels.innerHTML = '';
      els.catalog.innerHTML = '';
    }
  }
  if (reset) {
    state.offset = 0;
    // Trocar de categoria/aba comeca do topo da lista, nao do ponto onde a
    // categoria anterior havia sido deixada pela rolagem.
    if (els.tabView) els.tabView.scrollTop = 0;
    els.empty.hidden = true;
    catalogoBuscaVistos.limpa();
    // Capas agendadas/em retentativa da categoria anterior nao podem
    // continuar pedindo ao provedor nem aplicar a cartoes que sairam da tela.
    cancelarCoversVod();
    // Skeletons no lugar do vazio: a grade mostra a forma do conteudo
    // enquanto a primeira pagina chega (so quando nao ha cartoes antigos na
    // tela — trocar de categoria nao apaga o que ja estava desenhado).
    if (isVodKind() && els.catalog && !els.catalog.children.length) {
      mostrarSkeletons(els.catalog, 'card', 18);
    }
    // Nao apagar a grade aqui: ao trocar de categoria rapidamente a resposta
    // nova pode demorar, e o painel ficava em branco ate' ela chegar. Os
    // cartoes da categoria anterior permanecem ate' os novos chegarem (ou ate'
    // a categoria nova provar que esta' vazia).
  }

  try {
    let data;
    if (state.continueOnly && !state.query) {
      // O progresso mora no navegador, mas o servidor confirma quais ids
      // podem aparecer. Conteudo de categoria bloqueada nunca e desenhado;
      // se a confirmacao falhar, a lista fica fechada.
      await validarHistorico();
      const items = state.progress
        .filter((item) => item.type === state.kind
          && state.historySafe.progress.has(item.id))
        .map((item) => ({
          id: item.id,
          name: item.name,
          logo: item.logo,
          url: item.url,
          kind: 'direct',
          type: item.type,
          groupLabel: 'Continue Assistindo',
          epLabel: item.epLabel,
          epTemporada: item.epTemporada,
          epNum: item.epNum,
          progresso: { position: item.position, duration: item.duration },
        }));
      data = { total: items.length, items };
    } else if (state.favoritesOnly && !state.query) {
      // Favoritos sao uma lista unica: a aba recorta pela biblioteca ativa. O
      // contador do painel usa o mesmo recorte (countFavoritesOfKind), entao
      // os dois nao divergem.
      data = { total: 0, items: [] };
      if (state.favorites.size) {
        try {
          data.items = await favoritosDoKind(state.kind);
          data.total = data.items.length;
        } catch {
          // Erro de rede/servidor: avisa, em vez de fingir "nenhum favorito".
          data.erroCarregar = true;
          toast('Nao foi possivel carregar os favoritos. Tente de novo.', 'error');
        }
      }
    } else if (state.recentOnly && !state.query) {
      // "Visto Recentemente": os ids guardados no navegador, na ordem do
      // historico (do mais recente para o mais antigo). O servidor devolve os
      // canais a partir dos ids e nao inclui os de categorias bloqueadas.
      const historico = await validarHistorico();
      const ids = state.recent
        .filter((id) => state.historySafe.recent.has(id))
        .slice(0, RECENT_MAX);
      data = { total: 0, items: [] };
      if (ids.length && historico) {
        const porId = new Map((historico.items || []).map((item) => [item.id, item]));
        data.items = ids.map((id) => porId.get(id)).filter(Boolean);
        data.total = data.items.length;
      }
    } else if (!state.group && !state.query) {
      // Sem categoria escolhida (e sem busca): a aba fica vazia, esperando o
      // usuario escolher uma categoria no painel. Nada e pedido ao servidor.
      data = { total: 0, items: [] };
    } else {
      const chavesBloqueadas = chavesBloqueadasTodas();
      // Dentro da propria categoria bloqueada (ja' desbloqueada) os itens
      // dela aparecem; nos demais lugares ficam todos de fora.
      const excluir = chavesBloqueadas
        .filter((chave) => !(emCategoriaBloqueada && chave === state.group))
        .join(',');
      // Uma categoria bloqueada responde 403 pedindo o PIN: o app pede a
      // chave e repete o pedido.
      data = await comPin(() => api.channels({
        // A busca da barra do topo olha a aba INTEIRA: a categoria escolhida
        // (e os filtros de Favoritos/Continue Assistindo) nao recortam o
        // resultado. Em "Canais" a busca acha qualquer canal, em "Filmes"
        // qualquer filme e em "Series" qualquer serie.
        group: state.query ? '__all__' : (state.group || '__all__'),
        type: state.kind,
        q: state.query,
        offset: state.offset,
        limit: PAGE_SIZE,
        exclude: excluir,
        blocked: chavesBloqueadas.join(','),
        signal: channelsController.signal,
      }));
    }
    if (generation !== loadGeneration) return; // resposta de outra era: descarta
    // PIN aceito: a categoria bloqueada atual fica destravada ate' o usuario
    // sair dela.
    if (emCategoriaBloqueada) state.categoriaDesbloqueada = state.group;

    // Agora sim: a resposta e' da categoria/aba atual, substitui o conteudo
    // que estava na tela (agradece o tempo que os cartoes antigos ficaram).
    if (reset) {
      els.channels.innerHTML = '';
      els.catalog.innerHTML = '';
    }
    state.totalMatches = data.total;
    if (state.query) atualizarCabecalhoLista();
    const fragment = document.createDocumentFragment();
    // Filmes/series viram catalogo de capas; canais continuam como lista.
    if (isVodKind()) {
      const novos = [];
      for (const channel of data.items) {
        // Sem deduplicacao: na busca todas as variantes aparecem (dublado,
        // legendado, 4K...), cada uma com o seu nome.
        const card = buildVodCard(channel);
        const nome = cleanVodTitle(channel.name) || channel.name;
        // Obras homonimas de anos diferentes: o ano volta no titulo.
        catalogoBuscaVistos.marca(chaveBaseTitulo(nome), anoDoTitulo(nome), nome, card.querySelector('.vod-title'));
        fragment.appendChild(card);
        novos.push(card);
      }
      els.catalog.appendChild(fragment);
      // Capas da API em lote (a M3U so serve de reserva). So os cartoes
      // novos: cada pagina tem o seu lote.
      if (isVodKind()) agendarCoversVod(novos);
    } else {
      for (const channel of data.items) fragment.appendChild(buildChannelRow(channel));
      els.channels.appendChild(fragment);
    }
    state.offset += data.items.length;
    // Entrou na aba Canais: o canal comeca a tocar assim que a lista aparece.
    maybeStartLivePlayback();
    // Pagina vazia com "total" maior = a playlist mudou no servidor durante
    // a rolagem: insistir no mesmo offset geraria um laco de requisicoes.
    if (!data.items.length) state.offset = state.totalMatches;

    // Na busca, uma pagina inteira pode ser so repeticao: o que conta e' o
    // numero de cartoes desenhados, nao o de itens devolvidos.
    const desenhados = isVodKind() ? els.catalog.children.length : data.items.length;
    els.empty.hidden = data.items.length > 0 || desenhados > 0;
    // Texto do vazio aparece em Filmes/Series e nos filtros de Favoritos e
    // Visto Recentemente (inclusive em Canais, onde a lista sem categoria nao
    // mostra texto — o palco vazio ja' tem o proprio icone de TV).
    if (!els.empty.hidden) {
      const mostrarTexto = isVodKind() || state.favoritesOnly || state.recentOnly;
      els.emptyText.hidden = !mostrarTexto;
      if (!els.emptyText.hidden) {
        if (state.continueOnly) {
          els.emptyText.textContent = 'Nada para continuar ainda.';
        } else if (state.favoritesOnly) {
          els.emptyText.textContent = data.erroCarregar
            ? 'Não foi possível carregar os favoritos. Verifique a conexão — tente de novo.'
            : 'Nenhum favorito ainda.';
        } else if (state.recentOnly) {
          els.emptyText.textContent = 'Nenhum canal visto recentemente.';
        } else {
          els.emptyText.textContent = 'Adicione uma playlist para começar a assistir.';
        }
      }
    }

    if (state.epgLoaded) refreshNowBadges();
  } catch (error) {
    if (generation === loadGeneration) {
      toast(error.message, 'error');
      if (emCategoriaBloqueada && !mantemDesbloqueio) trancarCategoriaBloqueada();
    }
    // Sem mais nada a mostrar (primeira carga falhou): tira os esqueletos
    // em vez de deixa-los pulsando para sempre.
    removerSkeletons(els.catalog);
  } finally {
    if (generation === loadGeneration) state.loading = false;
  }
}

/**
 * Cartao de catalogo (filme/serie): capa + titulo.
 *
 * O catalogo mostra a obra, nao o episodio: episodios da mesma serie viram
 * um cartao so (o titulo perde o codigo S01E08). O primeiro episodio
 * encontrado e o que abre no play.
 */
/**
 * URL da capa no tamanho do catalogo.
 *
 * A playlist entrega o cartaz grande (`w600_and_h900_bestv2`, ~120 kB) e a
 * grade mostra o cartao com no maximo ~200 px de largura: pedir a imagem
 * grande e desperdicio — 4x mais dado para a mesma aparencia (e a fila de
 * downloads do navegador demora muito mais). O catalogo usa a versao `w300`
 * (~30 kB), que o CDN do provedor serve a partir do mesmo hash.
 *
 * A implementacao vive em `public/lib/vod.js` (`thumbImage`), compartilhada
 * com o servidor; aqui ela entra como `thumbImage`.
 *
 * @param {string} url URL da capa original
 * @returns {string} a URL da capa no tamanho do catalogo
 */
/** Cria os tres pontos animados do estado "carregando" (tela de abertura e
 *  cartoes). O CSS so os mostra quando o estado esta ativo. */
function criarPontosCarregando() {
  const pontos = document.createElement('span');
  pontos.className = 'pontos-carregando';
  pontos.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 3; i += 1) {
    const ponto = document.createElement('span');
    ponto.className = 'ponto-carregando';
    pontos.appendChild(ponto);
  }
  return pontos;
}

function marcarCapaCarregando(poster) {
  poster.classList.remove('is-ready', 'is-missing');
  poster.classList.add('is-loading');
}

/** A capa chegou e pode aparecer sobre as iniciais. */
function marcarCapaPronta(poster) {
  poster.classList.remove('is-loading', 'is-missing');
  poster.classList.add('is-ready');
}

/** O provedor confirmou que esta obra nao tem capa. */
function marcarCapaAusente(poster) {
  poster.classList.remove('is-loading', 'is-ready');
  poster.classList.add('is-missing');
}

/**
 * Estado "ocioso": a capa ainda nao foi pedida.
 *
 * Um cartao FORA da tela com `loading="lazy"` nao tem imagem solicitada: o
 * navegador so busca quando ele entra na viewport. Antes esse cartao ficava
 * com os pontos pulsando (`is-loading`) — e como a requisicao nao sai, eles
 * pulavam para sempre, dando a impressao de que a capa "nao carrega" (a grade
 * inteira parecia travada em carregamento). Sem classe nenhuma, o cartao fica
 * com o placeholder neutro e os pontos so aparecem quando a imagem e pedida
 * de fato.
 */
function marcarCapaOciosa(poster) {
  poster.classList.remove('is-loading', 'is-ready', 'is-missing');
}

/**
 * Liga os estados de uma imagem de capa ao placeholder do cartao.
 *
 * A imagem quebrada e removida e o cartao ganha o tratamento visual de
 * "capa ausente".
 */
function observarCapaVod(img, poster) {
  img.addEventListener('load', () => marcarCapaPronta(poster));
  img.addEventListener('error', () => {
    img.remove();
    marcarCapaAusente(poster);
  });
}

/**
 * Desenha um cartao de VOD (capa + nome).
 *
 * @param {object} channel item do catalogo
 * @param {Function} [aoClicar] o que acontece no clique (por padrao, abre a
 *   pagina de detalhes do titulo)
 * @returns {HTMLElement} o cartao
 */
function buildVodCard(channel, aoClicar = null) {
  const title = tituloExibido(channel.name);
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'vod-card';
  card.dataset.id = channel.id;
  card.dataset.type = channel.type;
  card.title = title;
  card.setAttribute('role', 'option');
  card.setAttribute('aria-selected', String(channel.id === state.currentId));
  if (state.favorites.has(channel.id)) card.classList.add('is-fav');

  const poster = document.createElement('span');
  poster.className = 'vod-poster';
  poster.appendChild(criarPontosCarregando());
  // Sem capa no placeholder: enquanto ela nao chega, o CSS mostra os
  // tres pontos de carregamento. Series SEMPRE esperam a capa da API (o logo da
  // playlist repete o mesmo poster em series diferentes); filmes usam a M3U
  // ate' a API responder.
  const temCapaDireta = Boolean(channel.logo) && channel.type !== 'series';
  if (temCapaDireta) {
    marcarCapaCarregando(poster);
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    // Decodificar fora da thread principal: a grade nao engasga quando
    // chegam varias capas ao mesmo tempo.
    img.decoding = 'async';
    // Sem o Referer: alguns hosts de imagem recusam o hotlink.
    img.referrerPolicy = 'no-referrer';
    observarCapaVod(img, poster);
    img.src = thumbImage(channel.logo);
    poster.appendChild(img);
  } else {
    // Sem logo na M3U: a API pode trazer a capa (applySeriesCovers). Enquanto
    // a resposta nao vem, o cartao fica OCIOSO (placeholder neutro, sem
    // pontos animados): se ele estiver fora da tela, a imagem nem foi pedida ainda, e
    // mostrar "carregando" ai' e mentira para o usuario.
    marcarCapaOciosa(poster);
  }

  const label = document.createElement('span');
  label.className = 'vod-title';
  label.textContent = title;

  // "Continue Assistindo": barra de progresso sobre a capa e selo do
  // episodio que ficou pela metade (series). A barra e o selo do tempo onde
  // parou vao para o cartao (e nao para o poster): assim ficam acima do nome,
  // que agora aparece sobre a capa.
  const progresso = [];
  if (channel.progresso) {
    const pct = progressPercent(channel.progresso.position, channel.progresso.duration);
    const barra = document.createElement('span');
    barra.className = 'vod-progress';
    const fill = document.createElement('span');
    fill.className = 'vod-progress-fill';
    fill.style.width = `${pct.toFixed(1)}%`;
    barra.appendChild(fill);
    const marca = document.createElement('span');
    marca.className = 'vod-progress-pct';
    // O selo mostra em que momento a reproducao parou (mm:ss ou h:mm:ss); a
    // barra ja indica a porcentagem vista. Sem posicao valida, volta ao
    // percentual para o cartao nao ficar sem selo.
    const posicao = Number(channel.progresso.position) || 0;
    marca.textContent = posicao > 0 ? formatClock(posicao) : `${Math.round(pct)}%`;
    if (posicao > 0) {
      marca.title = `Parou em ${formatClock(posicao)} (${Math.round(pct)}% assistido)`;
    }
    progresso.push(barra, marca);
    // O selo fica no canto inferior direito: o titulo reserva esse espaco so
    // nos cartoes que mostram progresso.
    card.classList.add('has-pct');
  }
  if (channel.epLabel) {
    const selo = document.createElement('span');
    selo.className = 'vod-ep-badge';
    selo.textContent = channel.epLabel;
    poster.appendChild(selo);
  }

  // Favorito: a estrela no canto da capa e clicavel. Antes ela era so uma
  // marca de CSS (`.is-fav::after`), que aparecia apenas em quem ja estava
  // favoritado — o catalogo de Filmes/Series nao tinha como favoritar nada, e
  // o aviso da categoria vazia ("clique na estrela ao lado de um item")
  // mandava para um controle que nao existia.
  //
  // O cartao e um <button> (abre os detalhes), e um botao nao pode conter
  // outro: a estrela e um <span role="button"> — valido no HTML, clicavel com
  // o mouse e com o teclado (Enter/Espaco), e o clique nao abre os detalhes.
  const favorita = state.favorites.has(channel.id);
  const estrela = document.createElement('span');
  estrela.className = favorita ? 'vod-fav on' : 'vod-fav';
  estrela.dataset.id = channel.id;
  estrela.appendChild(starIcon());
  estrela.title = favorita ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
  estrela.setAttribute('role', 'button');
  estrela.tabIndex = 0;
  estrela.setAttribute('aria-pressed', String(favorita));
  estrela.setAttribute('aria-label', `${favorita ? 'Remover' : 'Adicionar'} ${title} ${favorita ? 'dos' : 'aos'} favoritos`);
  const favoritar = (event) => {
    // A estrela nao abre os detalhes: o clique e dela.
    event.stopPropagation();
    event.preventDefault();
    toggleFavorite(channel.id, channel.type);
    // Um clique de mouse deixa o foco na estrela (tabindex=0). Sem soltar,
    // o `:focus-within` do cartao mantem ela visivel mesmo depois de tirar
    // o cursor - inclusive quando o item nao e mais favorito. O foco de
    // teclado (detail === 0) continua valendo para navegacao.
    if (event.detail > 0) estrela.blur();
  };
  estrela.addEventListener('click', favoritar);
  estrela.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    favoritar(event);
  });
  poster.appendChild(estrela);

  card.append(poster, label, ...progresso);
  // Clique no cartao abre a pagina de detalhes; o playback fica para o
  // botao "▶ Assista agora" (e para os episodios, na pagina).
  card.addEventListener('click', () => (aoClicar ? aoClicar(channel) : openVodDetail(channel)));
  return card;
}

/**
 * O cartao esta visivel agora?
 *
 * Uma capa adicionada depois do desenho pode ficar presa no lazy-load do
 * Chromium mesmo dentro da area visivel. As capas ja visiveis sao carregadas
 * de imediato; as que estao fora da tela continuam sob demanda.
 *
 * @param {HTMLElement} card cartao da capa
 * @returns {boolean} true quando o cartao esta visivel
 */
function capaEstaVisivel(card) {
  const rect = card.getBoundingClientRect();
  const largura = window.innerWidth || document.documentElement.clientWidth;
  const altura = window.innerHeight || document.documentElement.clientHeight;
  if (!(rect.right > 0 && rect.bottom > 0 && rect.left < largura && rect.top < altura)) {
    return false;
  }
  // Faixa com rolagem horizontal (pagina de pesquisa): um cartao fora do
  // recorte da faixa nao esta visivel, mesmo que a janela o cubra.
  const faixa = card.closest('.vod-grid');
  if (faixa) {
    const caixa = faixa.getBoundingClientRect();
    if (!(rect.right > caixa.left && rect.left < caixa.right
      && rect.bottom > caixa.top && rect.top < caixa.bottom)) {
      return false;
    }
  }
  return true;
}

// Ao trocar varias categorias em sequencia, cada uma disparava 200 consultas
// a API de capas — o provedor ficava sobrecarregado e a lista nova demorava a
// aparecer. So resolve as capas depois que o usuario para de trocar.
let coversVodTimer = null;
let coversVodPendentes = [];
let coversController = null;
let coversRetryTimer = null;

function agendarCoversVod(cartoes) {
  // Com o detalhes aberto a grade nao esta em cena: nao gasta conexoes do
  // provedor com capas enquanto a pagina de detalhes precisa da API.
  if (state.vodDetail.aberto) return;
  // O destaque da home usa o backdrop da API (gestao propria): fica fora da
  // fila de capas para nao ter a imagem sobrescrita pelo poster vertical.
  const lista = Array.isArray(cartoes)
    ? cartoes
    : [...cartoes.querySelectorAll('.vod-card[data-type="series"]:not(.vod-card--destaque), .vod-card[data-type="movie"]:not(.vod-card--destaque)')];
  if (!lista.length) return;
  coversVodPendentes = coversVodPendentes.concat(lista);
  clearTimeout(coversVodTimer);
  coversVodTimer = setTimeout(() => {
    const alvo = coversVodPendentes;
    coversVodPendentes = [];
    // Uma consulta de capas demora (200 ids no provedor) e ocupa as conexoes
    // do navegador com o servidor. Cancelar a anterior libera a grade para
    // responder /api/channels sem fila.
    if (coversController) coversController.abort();
    coversController = new AbortController();
    clearTimeout(coversRetryTimer);
    applySeriesCovers(alvo);
  }, 500);
}

/**
 * Cancela a resolucao de capas em andamento (e a proxima tentativa).
 *
 * Usada quando a tela muda de contexto — abrir um detalhe, por exemplo, nao
 * pode deixar uma leva de capas agendada para daqui a 2,4 s mexendo na grade
 * que o usuario ja' nao esta' vendo.
 */
function cancelarCoversVod() {
  if (coversController) coversController.abort();
  clearTimeout(coversVodTimer);
  clearTimeout(coversRetryTimer);
  coversVodPendentes = [];
}

/**
 * Troca as capas das series pelos cartoes corretos do provedor.
 *
 * O tvg-logo da playlist repete o mesmo cartaz em series diferentes (o
 * provedor copia o poster por bloco), entao o catalogo aparece com capas
 * erradas. O servidor resolve a capa de cada show pela API do provedor
 * (`get_series`) e devolve em lote; enquanto a resposta nao vem, o cartao
 * mostra o placeholder com a logo.
 *
 * @param {HTMLElement[]|HTMLElement} cartoes cartoes novos ou o container
 */
async function applySeriesCovers(carteoes, tentativa = 0) {
  // O destaque da home gerencia a propria imagem (backdrop da API): fica fora
  // da resolucao de capas para nao ser sobrescrito pelo poster vertical.
  const cards = Array.isArray(carteoes)
    ? carteoes
    : [...carteoes.querySelectorAll('.vod-card[data-type="series"]:not(.vod-card--destaque), .vod-card[data-type="movie"]:not(.vod-card--destaque)')];
  if (!cards.length) return;
  const ids = [];
  const vistos = new Set();
  for (const card of cards) {
    const id = card.dataset.id;
    if (!id || vistos.has(id)) continue;
    vistos.add(id);
    ids.push(id);
    if (ids.length >= 200) break;
  }
  if (!ids.length) return;
  // O provedor falha as vezes no meio da requsicao: uma resposta vazia nao pode
  // virar "capa ausente" definitiva. Sem capa, tenta de novo algumas vezes.
  const semCapa = [];
  try {
    const resposta = await api.vodCovers(ids, coversController && coversController.signal);
    const covers = resposta.covers || {};
    for (const card of cards) {
      const poster = card.querySelector('.vod-poster');
      if (!poster) continue;
      const capa = covers[card.dataset.id];
      if (!capa) {
        // Ja existe imagem (progresso, por exemplo): mantem.
        if (!poster.querySelector('img')) {
          if (tentativa < 3) semCapa.push(card);
          // Sem capa depois de todas as tentativas: o cartao ganha o
          // placeholder de "capa ausente" — assim ele para de parecer
          // "carregando" (os pontos nunca resolveriam).
          else marcarCapaAusente(poster);
        }
        continue;
      }
      let img = poster.querySelector('img');
      if (!img) {
        // O cartao estava no placeholder (series): agora cabe a capa real,
        // por cima dela.
        img = document.createElement('img');
        img.alt = '';
        const visivel = capaEstaVisivel(card);
        img.loading = visivel ? 'eager' : 'lazy';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        observarCapaVod(img, poster);
        poster.appendChild(img);
        // Fora da tela a imagem nem foi pedida: fica ocioso (sem pontos animados).
        if (!visivel) marcarCapaOciosa(poster);
      }
      const alvo = thumbImage(capa);
      if (img.getAttribute('src') === alvo) continue;
      // Os pontos so aparecem quando a imagem esta sendo buscada de verdade (ou
      // seja, o cartao esta na tela). Fora dela, o placeholder neutro basta.
      if (capaEstaVisivel(card)) marcarCapaCarregando(poster);
      else marcarCapaOciosa(poster);
      img.src = alvo;
    }
    if (semCapa.length) {
      coversRetryTimer = setTimeout(() => applySeriesCovers(semCapa, tentativa + 1), 1200 * (tentativa + 1));
    }
  } catch {
    // Consulta cancelada por troca de categoria: nao marcar capa ausente.
    if (coversController && coversController.signal.aborted) return;
    const semImagem = cards.filter((c) => !c.querySelector('.vod-poster img'));
    if (tentativa < 3 && semImagem.length) {
      coversRetryTimer = setTimeout(() => applySeriesCovers(semImagem, tentativa + 1), 1200 * (tentativa + 1));
      return;
    }
    // Depois de varias tentativas, o placeholder de capa ausente evita que o
    // cartao fique com os pontos animados para sempre.
    for (const card of semImagem) {
      const poster = card.querySelector('.vod-poster');
      if (poster) marcarCapaAusente(poster);
    }
  }
}

function buildChannelRow(channel) {
  const li = document.createElement('li');
  li.className = 'channel';
  li.dataset.id = channel.id;
  li.dataset.type = channel.type; // identifica a biblioteca do item (texto/badge)
  li.title = KINDS[channel.type] ? KINDS[channel.type].badge : '';
  li.setAttribute('role', 'option');
  li.setAttribute('aria-selected', String(channel.id === state.currentId));
  li.tabIndex = 0;

  const logo = document.createElement('div');
  logo.className = 'logo';
  logo.textContent = initials(channel.name);
  if (channel.logo) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    // Sem o Referer: alguns hosts de logo (imgur, p.ex.) recusam o hotlink
    // e devolvem 403, deixando o console cheio de erro.
    img.referrerPolicy = 'no-referrer';
    img.src = channel.logo;
    img.addEventListener('error', () => img.remove());
    logo.appendChild(img);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = channel.name;
  const sub = document.createElement('span');
  sub.className = 'sub';
  // A lista ja filtra por biblioteca; o rotulo so aparece quando as linhas
  // sao mistas (favoritos).
  const badge = KINDS[channel.type] ? KINDS[channel.type].badge : '';
  // O rotulo vem da categoria oficial (organizada pela API do provedor);
  // sem ela, cai no grupo da playlist.
  const rotulo = channel.categoryLabel || channel.groupLabel;
  sub.textContent = state.favoritesOnly
    ? `${rotulo} · ${badge}`
    : rotulo;
  meta.append(name, sub);

  const now = document.createElement('span');
  now.className = 'prog-now';
  now.dataset.channelId = channel.id;
  // O "agora" fica na MESMA coluna do nome (segunda linha): lado a lado ele
  // roubava a largura do nome — quase todo nome de canal saia cortado. Com o
  // EPG carregado ele toma o lugar da categoria (`com-epg`); sem EPG, fica a
  // categoria.
  meta.appendChild(now);

  const fav = document.createElement('button');
  fav.type = 'button';
  fav.className = state.favorites.has(channel.id) ? 'fav on' : 'fav';
  fav.appendChild(starIcon());
  fav.title = state.favorites.has(channel.id) ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
  fav.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleFavorite(channel.id, channel.type);
  });

  li.append(logo, meta, fav);
  li.addEventListener('click', () => playChannel(channel));
  li.addEventListener('keydown', (event) => {
    // So Enter abre o item: a tecla de espaco e o atalho global de
    // pausar/retomar. Se a linha tratasse o espaco, cada pausa seria uma
    // nova conexao com o provedor (o canal recomeciava do zero).
    if (event.key === 'Enter') {
      event.preventDefault();
      playChannel(channel);
    }
  });
  return li;
}

function updateRowSelection() {
  for (const row of els.channels.children) {
    row.setAttribute('aria-selected', String(row.dataset.id === state.currentId));
    row.classList.toggle('active', row.dataset.id === state.currentId);
  }
  // Catalogo de VOD: marca o cartao aberto.
  for (const card of els.catalog.children) {
    card.setAttribute('aria-selected', String(card.dataset.id === state.currentId));
  }
}

function toggleFavorite(id, type) {
  if (state.favorites.has(id)) {
    state.favorites.delete(id);
    state.favoriteKinds.delete(id);
    toast('Removido dos favoritos.');
  } else {
    state.favorites.add(id);
    if (type) state.favoriteKinds.set(id, type);
    toast('Adicionado aos favoritos.', 'ok');
  }
  writeStored(favoritesKey(favoritesScope), [...state.favorites]);

  for (const row of els.channels.children) {
    if (row.dataset.id === id) {
      const fav = row.querySelector('.fav');
      const isFav = state.favorites.has(id);
      fav.classList.toggle('on', isFav);
    }
  }
  // A pagina de pesquisa tambem mostra os canais encontrados: a estrela de
  // la acompanha a mesma mudanca.
  for (const card of els.vodChannels.children) {
    if (card.dataset.id !== id) continue;
    const fav = card.querySelector('.fav');
    if (!fav) continue;
    const isFav = state.favorites.has(id);
    fav.classList.toggle('on', isFav);
    fav.title = isFav ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
  }
  // Catalogo de VOD: a estrela do canto da capa (e o state dela) mudam.
  for (const card of els.catalog.children) {
    if (card.dataset.id !== id) continue;
    const isFav = state.favorites.has(id);
    card.classList.toggle('is-fav', isFav);
    const estrela = card.querySelector('.vod-fav');
    if (!estrela) continue;
    estrela.classList.toggle('on', isFav);
    estrela.title = isFav ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
    estrela.setAttribute('aria-pressed', String(isFav));
  }
  // A tela inicial tem cartoes proprios nas faixas: a estrela deles tambem
  // tem de acompanhar o favorito (antes so o estado mudava, a cor nao).
  if (els.homeFaixas) {
    for (const card of els.homeFaixas.querySelectorAll('.vod-card')) {
      if (card.dataset.id !== id) continue;
      const isFav = state.favorites.has(id);
      card.classList.toggle('is-fav', isFav);
      const estrela = card.querySelector('.vod-fav');
      if (!estrela) continue;
      estrela.classList.toggle('on', isFav);
      estrela.title = isFav ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
      estrela.setAttribute('aria-pressed', String(isFav));
    }
  }
  // A pagina de pesquisa tem grades proprias de filmes e series: a estrela
  // dos cartoes de VOD tambem acompanha o favorito.
  for (const grade of [els.vodMovies, els.vodSeries]) {
    if (!grade) continue;
    for (const card of grade.querySelectorAll('.vod-card')) {
      if (card.dataset.id !== id) continue;
      const isFav = state.favorites.has(id);
      card.classList.toggle('is-fav', isFav);
      const estrela = card.querySelector('.vod-fav');
      if (!estrela) continue;
      estrela.classList.toggle('on', isFav);
      estrela.title = isFav ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
      estrela.setAttribute('aria-pressed', String(isFav));
      estrela.setAttribute('aria-label', `${isFav ? 'Remover' : 'Adicionar'} ${card.title} ${isFav ? 'dos' : 'aos'} favoritos`);
    }
  }
  // O contador do grupo "Favoritos" mudou.
  refreshFavoritesCount();
  if (state.favoritesOnly) loadChannels({ reset: true });
}

/* ------------------------------------------------------------------ */
/* playback                                                            */
/* ------------------------------------------------------------------ */

/** Canal que sera carregado no proximo playback (o progresso usa este). */
let pendingPlayback = null;

/** Pedido de tela cheia do navegador para o proximo playback (VOD). */
let pendingFullscreen = false;

function selectChannel(channel) {
  state.current = channel;
  state.currentId = channel.id;
  writeStored(STORE.lastChannel, channel.id);
  // Canal visto: entra no grupo "Visto Recentemente" (historico do navegador).
  recordRecent(channel);
  // Com algo escolhido o palco volta a mostrar player, informacoes e EPG.
  els.stage.classList.remove('vazia');

  const badge = KINDS[channel.type] ? KINDS[channel.type].badge : channel.kind.toUpperCase();
  // Ponto vermelho de "no ar" ao lado do titulo, so' para canal ao vivo.
  if (els.nowLiveDot) els.nowLiveDot.hidden = channel.type !== 'live';
  // Filme/serie mostra o titulo sem o ano; canais ao vivo ficam como estao.
  els.nowTitle.textContent = channel.type === 'live'
    ? channel.name
    : tituloExibido(channel.name);
  els.nowGroup.textContent = `${channel.categoryLabel || channel.groupLabel} · ${badge}`;
  // Limpa antes de escrever: o `textContent` abaixo apagaria a imagem.
  els.nowLogo.innerHTML = '';
  els.nowLogo.textContent = initials(channel.name);
  if (channel.logo) {
    const img = document.createElement('img');
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = channel.logo;
    img.addEventListener('error', () => img.remove());
    els.nowLogo.appendChild(img);
  }

  updateRowSelection();
  const row = els.channels.querySelector(`[data-id="${CSS.escape(channel.id)}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
  const card = els.catalog.querySelector(`[data-id="${CSS.escape(channel.id)}"]`);
  if (card) card.scrollIntoView({ block: 'nearest' });

  // O EPG (XMLTV) descreve transmissao ao vivo; filme/serie nao tem grade.
  if (channel.type === 'live') {
    // Pode acontecer de o usuario clicar num canal ANTES de o EPG terminar de
    // carregar (ele so' comeca depois da playlist, que leva dezena de
    // segundos). Nesse caso o painel mostra "carregando" e a propria
    // finalizacao da carga do EPG preenche — senao a tela ficava em "Sem
    // programacao no ar" para sempre.
    if (state.epgLoaded) loadEpgForChannel(channel.id);
    else renderEpgCarregando();
  } else {
    renderEpgNotAvailable();
  }
}

/**
 * O tipo real de um stream, discovery pelo servidor.
 *
 * A URL do canal nem sempre tem extensao: o provedor entrega MPEG-TS em
 * `/usuario/senha/id`. So' o Content-Type da resposta diz se a fonte e'
 * MPEG-TS, HLS ou um arquivo — e sem isso o player tenta HLS, nao acha
 * manifesto e fica parado.
 *
 * O resultado fica em cache: o tipo de um canal nao muda.
 */
const streamKinds = new Map();
const STREAM_KINDS_MAX = 300;

/**
 * Descobre o tipo de um canal (com cache).
 *
 * Duas fontes, nesta ordem:
 *  1. `/api/probe` — o servidor abre a conexao e olha o Content-Type;
 *  2. o proprio proxy (`/api/proxy`), com um Range curtinho: a resposta
 *     repassa o Content-Type original do provedor.
 *
 * A segunda existe para quando o endpoint de sondagem falha (o servidor
 * lento, por exemplo): sem ela, o player cairia no HLS com uma fonte MPEG-TS
 * e ficaria esperando um manifesto que nunca vem.
 *
 * @param {object} channel canal com { url, kind }
 * @returns {Promise<string>} 'mpegts' | 'hls' | 'direct' | 'unknown'
 */
async function kindDoCanal(channel) {
  if (!channel || !channel.url) return 'unknown';
  if (channel.kind && channel.kind !== 'unknown') return channel.kind;
  const guardado = streamKinds.get(channel.url);
  if (guardado) return guardado;
  let kind = 'unknown';
  const data = await api.probe(channel.url).catch(() => null);
  if (data && data.kind) kind = data.kind;
  if (kind === 'unknown') kind = await probePeloProxy(channel.url);
  if (kind !== 'unknown') {
    if (streamKinds.size >= STREAM_KINDS_MAX) {
      streamKinds.delete(streamKinds.keys().next().value);
    }
    streamKinds.set(channel.url, kind);
  }
  return kind;
}

/**
 * O Content-Type da fonte, lido pelo proprio proxy.
 *
 * O proxy repassa o `content-type` que o provedor mandou. O corpo e' cancelado
 * assim que as cabecalhos chegam (o stream ao vivo nao acaba nunca).
 *
 * @param {string} url URL do canal
 * @returns {Promise<string>} 'mpegts' | 'hls' | 'direct' | 'unknown'
 */
async function probePeloProxy(url) {
  try {
    const res = await fetch(api.proxyUrl(url), {
      headers: { Range: 'bytes=0-1' },
    });
    const tipo = (res.headers.get('content-type') || '').toLowerCase();
    // O stream continua aberto: nao ha nada para ler.
    try { await res.body?.cancel(); } catch { /* ja cancelado */ }
    if (/mpegurl/.test(tipo)) return 'hls';
    if (/mp2t|mpeg-?ts/.test(tipo)) return 'mpegts';
    if (/^(video|audio)\//.test(tipo)) return 'direct';
    return 'unknown';
  } catch (err) {
    // Sem tipo: o player tenta HLS e cai no MPEG-TS. O motivo fica registrado
    // (provedor fora do ar, timeout...) para diagnostico.
    console.warn('[probe] nao foi possivel descobrir o tipo do stream:', err && err.message);
    return 'unknown';
  }
}

/**
 * Toca um canal.
 *
 * A URL pode nao dizer o tipo da fonte: nesse caso o servidor e' consultado
 * antes (e o player escolhe o motor certo). O resto do fluxo e' o mesmo de
 * sempre: o canal entra em cena e o player assume.
 *
 * @param {object} channel canal escolhido
 */
function playChannel(channel) {
  selectChannel(channel);
  // Filmes/series: o catalogo cede lugar ao player em tela cheia.
  if (isVodKind()) {
    // De onde veio o playback: a pagina de detalhes (o "voltar" do player
    // devolve para la). Sem contexto, o proprio item.
    if (!state.vodContexto) {
      state.vodContexto = channel;
      state.vodContextoDaBusca = false;
    }
    enterVodPlayer();
  }
  // O player troca o <video> durante o load(): o canal precisa estar
  // registrado antes, para o progresso saber o que esta tocando.
  pendingPlayback = channel;
  // `player.load` e assincrono (troca o <video>, espera o reset): qualquer
  // excecao precisa chegar ao usuario em vez de virar "unhandled rejection".
  Promise.resolve(tocarCanal(channel)).catch((error) => {
    console.warn('[player] falha ao iniciar o playback:', error && error.message);
    const message = 'Não foi possível reproduzir este canal.';
    statusPlayer(message);
    toast(message, 'error');
  });
}

/**
 * Descobre o tipo da fonte (se preciso) e entrega o canal ao player.
 *
 * @param {object} channel canal escolhido
 * @returns {Promise<void>}
 */
async function tocarCanal(channel) {
  const kind = await kindDoCanal(channel);
  const alvo = kind && kind !== 'unknown' ? { ...channel, kind } : channel;
  return player.load(alvo);
}

/* ------------------------------------------------------------------ */
/* pagina de detalhes (filme / serie)                                   */
/* ------------------------------------------------------------------ */

/** Id local estavel para episodios fora do indice da playlist (hash djb2). */
function localId(text) {
  return `loc${hashId(text)}`;
}

/**
 * Abre a pagina de detalhes a partir de um cartao do catalogo.
 *
 * Nao chama selectChannel: o playback continua parado ate "Assista agora"
 * (glyph) ou um episodio ser escolhido. Os dados vao da API /api/vod/info
 * (metadados do provedor sob demanda); enquanto nao chegam, o titulo e a
 * logo do cartao ja preenchem a pagina.
 *
 * @param {object} channel cartao que abriu o detalhe
 * @param {boolean} [daBusca=false] o detalhe veio da pagina de pesquisa?
 */
function openVodDetail(channel, daBusca = false) {
  // Outro detalhe pode estar carregando (o usuario clicou em dois cartoes
  // seguidos): o pedido anterior nao tem mais para quem responder.
  cancelarDetalhe();
  detailController = new AbortController();
  const detalhe = state.vodDetail;
  detalhe.aberto = true;
  detalhe.id = channel.id;
  detalhe.canal = channel;
  detalhe.dados = null;
  detalhe.carregando = true;
  detalhe.erro = '';
  detalhe.temporada = '';
  detalhe.daBusca = Boolean(daBusca);
  // O "voltar" do player devolve para esta pagina: o contexto e o cartao
  // que a abriu.
  state.vodContexto = channel;
  state.vodContextoDaBusca = Boolean(daBusca);
  // O botao muda de destino quando o detalhe veio da pesquisa.
  const rotuloVoltar = detalhe.daBusca ? 'Voltar para a pesquisa' : 'Voltar ao catálogo';
  els.vdBack.title = rotuloVoltar;
  els.vdBack.setAttribute('aria-label', rotuloVoltar);
  // O detalhe exige o layout de biblioteca VOD mesmo quando aberto a partir
  // da busca enquanto a aba Canais esta ativa — sem a classe "vod" o painel
  // fica com altura 0 e o titulo nao aparece.
  els.mainLayout.classList.add('vod');
  els.mainLayout.classList.add('vod-detail');
  // Libera as conexoes usadas pela resolucao de capas: o provedor recusa
  // rajadas e era isso que derrubava a consulta de detalhes (ECONNRESET).
  // Tambem cancela a proxima tentativa agendada (2,4 s depois), que mexeria
  // numa grade que o usuario ja' nao esta' vendo.
  cancelarCoversVod();
  // Abrir um titulo sempre começa do topo: a rolagem da pagina de detalhes
  // anterior nao pode deixar o titulo cortado na abertura.
  els.vodDetail.scrollTop = 0;
  renderVodDetail();
  // O provedor as vezes derruba a conexao no meio da consulta (ECONNRESET) —
  // em geral porque a resolucao de capas da categoria esta em rajada e o
  // servidor acabou de serializar o acesso. Aqui a consulta e repetida com
  // espera crescente antes de desistir.
  //
  // A consulta tambem e CANCELAVEL: se o usuario sair (ou abrir outro titulo)
  // enquanto ela estiver no ar, o pedido e abortado em vez de ocupar uma das
  // poucas conexoes do provedor ate' o servidor responder. Sem isso, entrar e
  // sair de detalhes rapido empilhava requisicoes — e o provedor, que limita
  // conexoes por conta, passava a recusar as seguintes.
  const buscar = (tentativa = 0) => comPin(() => api.vodInfo(channel.id, detailController && detailController.signal))
    .then((res) => {
      // O usuario pode ter aberto outro titulo enquanto este carregava.
      if (!state.vodDetail.aberto || state.vodDetail.id !== channel.id) return;
      state.vodDetail.dados = res.detail;
      state.vodDetail.carregando = false;
      renderVodDetail();
    })
    .catch((error) => {
      // Pedido abortado de proposito (trocou de titulo ou saiu): sem erro para
      // mostrar. Mas o estado de "carregando" precisa sair — se o detalhe que
      // pediu continua sendo o que esta' na tela (a troca de categoria as vezes
      // nao fecha a pagina), ele nao pode ficar eternamente em carregamento.
      if (error && error.name === 'AbortError') {
        if (state.vodDetail.aberto && state.vodDetail.id === channel.id) {
          state.vodDetail.carregando = false;
          renderVodDetail();
        }
        return;
      }
      if (!state.vodDetail.aberto || state.vodDetail.id !== channel.id) return;
      if (tentativa < 3 && !error.requiresPin) {
        // 1,5s, 3s e 6s: o provedor leva alguns segundos para liberar.
        setTimeout(() => buscar(tentativa + 1), 1500 * 2 ** tentativa);
        return;
      }
      state.vodDetail.carregando = false;
      state.vodDetail.erro = 'Nao foi possivel carregar os detalhes agora. Tente novamente.';
      renderVodDetail();
    });
  buscar();
}

/**
 * Requisicao de detalhes em andamento (e a do programa do canal).
 *
 * Um AbortController por vez: abrir outro titulo, fechar o detalhe ou trocar de
 * tela cancela o pedido anterior. A guarda por `state.vodDetail.id` ja descartava
 * a resposta velha, mas o pedido continuava no ar ate' o servidor responder —
 * e cada um desses ocupa uma conexao com o provedor, que e' justamente o
 * recurso escopo por la'.
 */
let detailController = null;

/** Cancela a consulta de detalhes/programacao em andamento, se houver. */
function cancelarDetalhe() {
  if (detailController) {
    detailController.abort();
    detailController = null;
  }
}

/**
 * Abre a pagina de detalhes a partir de um resultado da busca.
 *
 * A busca mora na pagina de busca (que fica fora da biblioteca), mas a
 * pagina de detalhes vive dentro dela: o app volta para a aba do titulo
 * (Filmes ou Series — a pagina de detalhes usa o layout de VOD), abre na
 * categoria do item (selecionada e visivel no painel lateral) e mostra o
 * detalhe. O playback so comeca quando o usuario escolhe "Assista agora".
 *
 * O detalhe registra que veio da pesquisa: seu botao de voltar (e o Esc)
 * devolve para a pagina de pesquisa, com o termo e os resultados intactos.
 */
function abrirDetalheDaBusca(item) {
  if (!item) return;
  const tipo = item.type === 'series' ? 'series' : 'movie';
  const mudouDeAba = state.kind !== tipo;
  // A biblioteca em cena: showView recolhe a barra (e apaga o que foi
  // digitado) — o catalogo fica na categoria do item, nao filtrado pelo termo.
  showView('main');
  if (mudouDeAba) {
    state.kind = tipo;
    state.vodContexto = null;
    state.vodContextoDaBusca = false;
    syncKindTabs();
    applyKindLayout();
  }
  // A lista da aba abre na categoria do item escolhido (selecionada e visivel
  // no painel lateral). Sem categoria correspondente, a aba abre no seu ponto
  // de partida (o historico ou a primeira categoria).
  if (!selecionarCategoriaDoItem(tipo, item)) {
    const abertura = estadoInicialDaAba(tipo);
    state.group = abertura.group;
    state.favoritesOnly = false;
    state.continueOnly = abertura.continueOnly;
    state.recentOnly = abertura.recentOnly;
  }
  renderGroups();
  revelarCategoriaSelecionada();
  loadChannels({ reset: true });
  openVodDetail(item, true);
}

/** Fecha o detalhe sem trocar a tela que esta em cena. */
function closeVodDetail() {
  if (!state.vodDetail.aberto) return;
  // O detalhe fechou: a consulta dele (se ainda estiver no ar) nao tem mais
  // para quem responder. Cancelar libera a conexao do provedor.
  cancelarDetalhe();
  const detalhe = state.vodDetail;
  detalhe.aberto = false;
  detalhe.id = '';
  detalhe.canal = null;
  detalhe.dados = null;
  detalhe.carregando = false;
  detalhe.erro = '';
  detalhe.temporada = '';
  detalhe.daBusca = false;
  els.vdBack.title = 'Voltar ao catálogo';
  els.vdBack.setAttribute('aria-label', 'Voltar ao catálogo');
  els.mainLayout.classList.remove('vod-detail');
  // Volta ao layout da aba em cena (Canais nao usa o layout de catalogo).
  if (!isVodKind()) els.mainLayout.classList.remove('vod');
  renderVodDetail();
}

/**
 * Fecha a pagina de detalhes (botao ↩ / Esc).
 *
 * Um detalhe aberto pelo catalogo volta para o catalogo. Um detalhe aberto
 * por um resultado da pesquisa volta para a propria pagina de pesquisa,
 * preservando o termo e os resultados que ja estavam na tela.
 */
function voltarDoDetalhe() {
  const daBusca = state.vodDetail.daBusca || state.vodContextoDaBusca;
  closeVodDetail();
  // O proximo playback nao tem mais pagina de detalhes para onde voltar.
  state.vodContexto = null;
  state.vodContextoDaBusca = false;
  if (daBusca) {
    // Os resultados continuam desenhados na pagina de pesquisa; so devolvemos
    // a tela e o campo ao estado que o usuario deixou.
    els.search.value = buscaVodTerm;
    updateSearchPlaceholder();
    showView('search');
    toast('De volta à pesquisa.');
    return;
  }
  toast('De volta ao catálogo.');
}

/** Imagem com fallback silencioso (sem encher o console de erro). */
function setVdImg(img, src, alt = '') {
  if (!src) {
    img.hidden = true;
    img.removeAttribute('src');
    return;
  }
  img.alt = alt;
  img.referrerPolicy = 'no-referrer';
  img.onerror = () => { img.hidden = true; };
  img.hidden = false;
  img.src = src;
}

/**
 * Estrelas da nota (visual): preenchimento parcial 0-10 -> 5 estrelas.
 *
 * Fica na linha de metadata (antes dos generos), so' como visual: o texto
 * "Nota x/y" nao entra mais no detalhe, e o wrapper e' escondido de leitores
 * de tela para nao reanunciar a nota que saiu da interface.
 *
 * @param {number} nota 0-10 do provedor
 * @returns {HTMLSpanElement}
 */
function estrelasVd(nota) {
  const wrap = document.createElement('span');
  wrap.className = 'stars-wrap';
  wrap.setAttribute('aria-hidden', 'true');
  const base = document.createElement('span');
  base.className = 'stars-base';
  base.textContent = '★★★★★';
  const fill = document.createElement('span');
  fill.className = 'stars-fill';
  fill.textContent = '★★★★★';
  fill.style.width = `${Math.round(nota * 10)}%`;
  wrap.append(base, fill);
  return wrap;
}

/**
 * Normaliza a classificacao indicativa que o provedor manda.
 *
 * O texto cru pode vir como "0+", "L", "Livre", "12+", "18"... O quadro usa o
 * texto curto ("L", "12") e a cor da referencia de idade: L verde, 10 azul,
 * 12 amarelo, 14 laranja, 16 vermelho, 18 bordô. O que nao cair nas faixas
 * conocidas fica neutro. O "+" nao aparece no quadro: "12+" vira "12".
 *
 * @param {string} classificacao valor cru do provedor
 * @returns {{ texto: string, classe: string }}
 */
function normalizarClassificacaoVd(classificacao) {
  const bruto = String(classificacao || '').trim().toUpperCase();
  if (!bruto) return { texto: '', classe: 'vd-idade-neutro' };
  // "0+"/"0" e livre: o quadro mostra "L" (verde), nunca o zero.
  if (bruto === 'L' || bruto.startsWith('L') || bruto.includes('LIVRE')
    || bruto === '0+' || bruto === '0' || bruto === '00') {
    return { texto: 'L', classe: 'vd-idade-l' };
  }
  const numero = Number((bruto.match(/\d+/) || [])[0]);
  if (Number.isFinite(numero)) {
    const texto = String(numero);
    if (numero <= 10) return { texto, classe: 'vd-idade-10' };
    if (numero === 12) return { texto, classe: 'vd-idade-12' };
    if (numero === 14) return { texto, classe: 'vd-idade-14' };
    if (numero === 16) return { texto, classe: 'vd-idade-16' };
    if (numero >= 18) return { texto, classe: 'vd-idade-18' };
    return { texto, classe: 'vd-idade-neutro' };
  }
  return { texto: bruto, classe: 'vd-idade-neutro' };
}

/**
 * Quadro da classificacao indicativa: a idade do provedor dentro de um
 * quadrado colorido (L verde, 10 azul, 12 amarelo...), no fim da linha de
 * metadata. O texto tambem e' o rotulo acessivel; o `title` reforça a leitura.
 *
 * @param {string} classificacao valor cru do provedor ("12+", "0+", "L"...)
 * @returns {HTMLSpanElement}
 */
function quadroClassificacaoVd(classificacao) {
  const { texto, classe } = normalizarClassificacaoVd(classificacao);
  const quadro = document.createElement('span');
  quadro.className = `vd-kicker-classificacao ${classe}`;
  quadro.textContent = texto;
  quadro.title = `Classificação indicativa: ${texto}`;
  return quadro;
}



/**
 * Entrada de "Continue Assistindo" do titulo aberto (ou null).
 *
 * A serie e uma entrada so, mas ela pode ter sido criada por outro cartao
 * (a playlist repete o show em outras categorias): o seriesId do provedor
 * reconhece a mesma serie de novo. Sem ele, valem o id do cartao e a url.
 */
function progressDoDetalhe(detalhe) {
  if (!detalhe) return null;
  const canal = detalhe.canal;
  const seriesId = detalhe.dados && detalhe.dados.seriesId;
  const entrada = state.progress.find((item) => item.id === detalhe.id)
    || (seriesId ? state.progress.find((item) => item.seriesId === seriesId) : null)
    || (canal && canal.url ? state.progress.find((item) => item.url === canal.url) : null)
    || null;
  if (!entrada || !state.historySafe.progress.has(entrada.id)) return null;
  return entrada;
}

function renderVodDetail() {
  const detalhe = state.vodDetail;
  const dados = detalhe.dados;
  els.vodDetail.hidden = !detalhe.aberto;
  if (!detalhe.aberto) return;
  // Filme nao tem episodios: o heroi ocupa o painel inteiro para nao sobrar
  // uma area vazia embaixo (as séries preenchem com a lista de episodios).
  els.vodDetail.classList.toggle('sem-episodios', !dados || dados.tipo !== 'series');

  // Fundo do heroi: imagem da API primeiro. A logo do cartao e' a capa de UM
  // episodio (vertical) — esticada no heroi largo, aparecia distorcida e
  // depois trocava pela capa correta. Ela so entra como reserva DEPOIS que o
  // carregamento termina (inclusive se a API falhou), nunca antes.
  const daApi = dados && (dados.fundo || dados.capa);
  if (daApi) {
    setVdImg(els.vdBackdrop, daApi);
  } else if (detalhe.carregando) {
    els.vdBackdrop.hidden = true;
    els.vdBackdrop.removeAttribute('src');
  } else {
    setVdImg(els.vdBackdrop, detalhe.canal.logo || '');
  }

  els.vdError.hidden = true;
  // "Continue Assistindo": com progresso guardado, o botao vira "continuar".
  const salvo = progressDoDetalhe(detalhe);
  // O triangulo e' um span proprio: o gap do botao (CSS) separa ele do rotulo
  // sem espacos no texto (que o `white-space: nowrap` colaria de novo).
  const iconeWatch = document.createElement('span');
  iconeWatch.className = 'vd-watch-icone';
  iconeWatch.setAttribute('aria-hidden', 'true');
  iconeWatch.textContent = '▶';
  const rotuloWatch = salvo
    ? (salvo.epLabel ? ` Continuar · ${salvo.epLabel}` : ` Continuar de ${formatClock(salvo.position)}`)
    : ' Assistir';
  els.vdWatch.replaceChildren(iconeWatch, document.createTextNode(rotuloWatch));
  if (detalhe.carregando) {
    els.vdKicker.textContent = '';
    els.vdTitle.textContent = 'Carregando detalhes…';
    els.vdStars.textContent = '';
    els.vdDuration.textContent = '';
    els.vdStars.parentElement.hidden = true;
    els.vdPlot.textContent = '';
    els.vdCast.textContent = '';
    els.vdWatch.disabled = true;
    els.vdTrailer.hidden = true;
    els.vdSeasonPicker.hidden = true;
    els.vdSeasons.replaceChildren();
    els.vdEpisodes.replaceChildren();
    els.vdEpisodes.hidden = true;
    els.vdEpisodesSection.hidden = true;
    return;
  }
  els.vdWatch.disabled = false;
  if (detalhe.erro) {
    els.vdError.textContent = detalhe.erro;
    els.vdError.hidden = false;
  }

  els.vdTitle.textContent = tituloExibido((dados && dados.titulo) || detalhe.canal.name);

  // Linha de metadata, na ordem pedida: estrelas, generos, ano de lancamento,
  // duracao e, por ultimo, a classificacao indicativa em quadro colorido. O
  // tipo (Filme/Serie) nao entra: o titulo ja diz o que e. A duracao vem no
  // formato curto ('1h 50m'), que o normalizeMovie/normalizeSeries ja devolve.
  els.vdKicker.textContent = '';
  if (dados && dados.nota > 0) els.vdKicker.appendChild(estrelasVd(dados.nota));
  const kicker = [];
  if (dados && dados.generos && dados.generos.length) kicker.push(dados.generos.join(', '));
  if (dados && dados.ano) kicker.push(dados.ano);
  if (dados && dados.duracao) {
    kicker.push(dados.tipo === 'series' ? `${dados.duracao} por episódio` : dados.duracao);
  }
  if (kicker.length) els.vdKicker.append(document.createTextNode(kicker.join(' · ')));
  if (dados && dados.classificacao) {
    els.vdKicker.appendChild(quadroClassificacaoVd(dados.classificacao));
  }
  els.vdKicker.hidden = !els.vdKicker.childNodes.length;

  // A nota e a classificacao nao ocupam mais a linha propria: a classificacao
  // entrou no fim da metadata (com icone). A linha antiga fica escondida.
  els.vdDuration.textContent = '';
  els.vdStars.textContent = '';
  els.vdStars.parentElement.hidden = true;

  // A sinopse aparece uma vez so, no corpo (secao "Sinopse").
  const plot = (dados && dados.plot) || '';
  els.vdPlot.textContent = plot || 'Sinopse indisponível para este título.';

  // Elenco em texto corrido: nomes separados por virgula, com "e" antes do
  // ultimo, e a direcao no fim da mesma linha (o provedor traz os nomes
  // separados por virgula).
  els.vdCast.textContent = '';
  if (dados && dados.elenco && dados.elenco.length) {
    const label = document.createElement('span');
    label.className = 'vd-cast-label';
    label.textContent = 'Elenco: ';
    const nomes = dados.elenco;
    const lista = nomes.length > 1
      ? `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}`
      : nomes[0];
    const texto = dados.diretor ? `${lista} Direção: ${dados.diretor}` : lista;
    els.vdCast.append(label, document.createTextNode(texto));
  }

  const ehFav = state.favorites.has(detalhe.id);
  els.vdFav.setAttribute('aria-pressed', String(ehFav));
  els.vdFav.title = ehFav ? 'Remover dos favoritos' : 'Favoritar';

  els.vdTrailer.hidden = !(dados && dados.trailer);
  renderVdEpisodes(dados);
}

/**
 * Temporadas (pilulas) + episodios da temporada ativa.
 *
 * Cada episodio e uma linha larga: capa 16/9 a esquerda, numero, titulo,
 * sinopse e metadados a direita. As temporadas sao botoes-pilula ("Temporada
 * 1") em uma linha rolavel - a pagina abre na temporada do ultimo episodio
 * assistido (ou na primeira, quando ainda nao ha progresso).
 */
/**
 * Tooltip de um episodio: a sinopse e o resto do que a API diz dele.
 * @returns {string} texto do title (vazio quando nao ha nada a dizer)
 */
function dicaDoEpisodio(ep) {
  const dica = [ep.plot].filter(Boolean);
  if (ep.lancamento) dica.push(`Estreia: ${ep.lancamento}`);
  if (ep.duracaoSegundos) dica.push(`${ep.duracaoSegundos}s`);
  if (ep.adicionado) dica.push(`Adicionado: ${ep.adicionado}`);
  if (ep.legendas && ep.legendas.length) {
    dica.push(`Legendas: ${ep.legendas.map((l) => l.idioma || 's/?').join(', ')}`);
  }
  if (ep.direto) dica.push('Fonte direta do provedor');
  if (ep.customSid) dica.push(`custom_sid: ${ep.customSid}`);
  if (ep.tmdb) dica.push(`TMDB: ${ep.tmdb}`);
  return dica.join('\n');
}

/**
 * Capa do episodio + botao de play + barra de progresso ("Continue Assistindo").
 *
 * O provedor manda a imagem do proprio episodio; sem ela, a capa da serie
 * ocupa o lugar. A barra fica sobre a capa: cada episodio comecado mostra a
 * sua (a lista nao duplica a serie, mas o ponto de cada um continua guardado).
 *
 * @returns {{ thumb: HTMLSpanElement, pct: number }}
 */
function criarThumbEpisodio(ep, capaDaSerie, ativa, salvo) {
  const thumb = document.createElement('span');
  thumb.className = 'vd-ep-thumb';
  const capa = ep.capa || capaDaSerie || '';
  if (capa) {
    const img = document.createElement('img');
    img.className = 'vd-ep-img';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = capa;
    img.addEventListener('error', () => img.remove());
    thumb.appendChild(img);
  }

  const play = document.createElement('span');
  play.className = 'vd-ep-play';
  play.textContent = '\u25b6';
  play.setAttribute('aria-hidden', 'true');
  thumb.appendChild(play);

  const epSalvo = episodeProgressOf(salvo, ep.url, ativa.temporada, ep.num);
  let pct = 0;
  if (epSalvo) {
    pct = progressPercent(epSalvo.position, epSalvo.duration);
    const barra = document.createElement('span');
    barra.className = 'vd-ep-progress';
    const fill = document.createElement('span');
    fill.className = 'vd-ep-fill';
    fill.style.width = `${pct.toFixed(1)}%`;
    barra.appendChild(fill);
    thumb.appendChild(barra);
  }
  return { thumb, pct };
}

/**
 * Numero, titulo, sinopse e etiquetas do episodio.
 * @returns {HTMLSpanElement} o bloco `.vd-ep-info`
 */
/**
 * Titulo, sinopse e etiquetas do episodio. Quando ha progresso, a marca
 * mostra o momento onde a reproducao parou (mm:ss ou h:mm:ss), nao a
 * porcentagem (a barra sobre a capa ja indica o avanco).
 * @returns {HTMLSpanElement} o bloco `.vd-ep-info`
 */
function criarInfoEpisodio(ep, epSalvo) {
  const info = document.createElement('span');
  info.className = 'vd-ep-info';

  const head = document.createElement('span');
  head.className = 'vd-ep-head';
  const nome = document.createElement('span');
  nome.className = 'vd-ep-title';
  nome.textContent = ep.titulo || `Epis\u00f3dio ${ep.num}`;
  head.appendChild(nome);
  info.appendChild(head);

  const plot = document.createElement('span');
  plot.className = 'vd-ep-plot';
  plot.textContent = ep.plot || 'Este epis\u00f3dio n\u00e3o tem sinopse na API do provedor.';
  info.appendChild(plot);

  const meta = document.createElement('span');
  meta.className = 'vd-ep-meta';
  const etiquetas = [];
  if (ep.legendas && ep.legendas.length) etiquetas.push(`${ep.legendas.length} legenda(s)`);
  if (ep.direto) etiquetas.push('Direto');
  if (ep.tempoExibicao && ep.tempoExibicao !== ep.duracao) etiquetas.push(ep.tempoExibicao);
  for (const texto of etiquetas) {
    const tag = document.createElement('span');
    tag.className = 'vd-tag';
    tag.textContent = texto;
    meta.appendChild(tag);
  }
  if (epSalvo) {
    const posicao = Number(epSalvo.position) || 0;
    const pct = progressPercent(epSalvo.position, epSalvo.duration);
    const marca = document.createElement('span');
    marca.className = 'vd-ep-pct';
    marca.textContent = `Parou em ${formatClock(posicao)}`;
    marca.title = `Parou em ${formatClock(posicao)} (${Math.round(pct)}% assistido)`;
    meta.appendChild(marca);
  }
  info.appendChild(meta);
  return info;
}

function canalDoEpisodio(ep, ativa, detalhe) {
  return {
    id: localId(ep.url),
    name: `${detalhe.dados.titulo} \u00b7 T${ativa.temporada}E${ep.num}`,
    groupLabel: detalhe.dados.titulo,
    logo: ep.capa || detalhe.dados.capa || detalhe.canal.logo,
    url: ep.url,
    kind: 'direct',
    type: 'series',
    cardId: detalhe.canal.id,
    cardName: detalhe.dados.titulo,
    cardLogo: detalhe.dados.capa || detalhe.canal.logo,
    seriesId: detalhe.dados.seriesId || '',
    epLabel: `T${ativa.temporada}E${ep.num}`,
    epTemporada: String(ativa.temporada),
    epNum: ep.num,
  };
}

/** Monta os botoes-pilula de temporada (nome, estreia, total, nota). */
function botoesDeTemporada(temporadas, infos, selecionada, aoEscolher) {
  const infoDe = (temporada) => infos.find((s) => String(s.temporada) === String(temporada)) || null;
  return temporadas.map((t) => {
    const valor = String(t.temporada);
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'chip vd-season';
    botao.dataset.temporada = valor;
    botao.textContent = `Temporada ${t.temporada}`;
    botao.setAttribute('aria-pressed', String(valor === selecionada));
    const total = Array.isArray(t.episodios) ? t.episodios.length : 0;
    const info = infoDe(t.temporada);
    const extras = [];
    if (info && info.estreia) extras.push(`estreia ${info.estreia}`);
    // O total so entra quando difere do que a lista traz (o provedor conta
    // a temporada inteira, a lista traz o que veio na resposta).
    if (info && info.total && info.total !== total) extras.push(`${info.total} epis\u00f3dios`);
    if (info && info.nota) extras.push(`nota ${String(info.nota.toFixed(1)).replace('.', ',')}`);
    botao.title = `Temporada ${t.temporada} \u2014 ${total} epis\u00f3dio${total === 1 ? '' : 's'}${extras.length ? ` \u00b7 ${extras.join(' \u00b7 ')}` : ''}`;
    botao.addEventListener('click', () => aoEscolher(valor));
    return botao;
  });
}

function renderVdEpisodes(dados) {
  const temporadas = dados && Array.isArray(dados.temporadas) ? dados.temporadas : [];
  if (!temporadas.length) {
    els.vdSeasonPicker.hidden = true;
    els.vdEpisodes.replaceChildren();
    els.vdEpisodes.hidden = true;
    els.vdEpisodesSection.hidden = true;
    return;
  }
  els.vdEpisodesSection.hidden = false;
  els.vdSeasonPicker.hidden = false;

  // Temporada ativa: a que o usuario escolheu, ou - ao abrir a pagina - a do
  // ultimo episodio assistido (ver `seasonFromProgress`).
  const salvo = progressDoDetalhe(state.vodDetail);
  state.vodDetail.temporada = String(seasonFromProgress(
    temporadas,
    state.vodDetail.temporada,
    salvo,
  ));

  // As pilulas: cada uma troca a lista de episodios. O bloco `seasons` da
  // API da o nome, a capa, a estreia e o total de cada uma.
  const infos = Array.isArray(dados && dados.temporadaInfos) ? dados.temporadaInfos : [];
  const temporadaAtiva = String(state.vodDetail.temporada);
  els.vdSeasons.replaceChildren(...botoesDeTemporada(temporadas, infos, temporadaAtiva, (valor) => {
    // Trocar a temporada redesenha a grade de episodios.
    if (valor === String(state.vodDetail.temporada)) return;
    state.vodDetail.temporada = valor;
    renderVdEpisodes(state.vodDetail.dados);
  }));

  // Com muitas temporadas a linha rola; mantem a pilula ativa visivel.
  const pilulaAtiva = els.vdSeasons.querySelector('[aria-pressed="true"]');
  if (pilulaAtiva) {
    const caixa = els.vdSeasons.getBoundingClientRect();
    const pilula = pilulaAtiva.getBoundingClientRect();
    if (caixa.width > 0 && pilula.left < caixa.left) {
      els.vdSeasons.scrollLeft -= caixa.left - pilula.left;
    } else if (caixa.width > 0 && pilula.right > caixa.right) {
      els.vdSeasons.scrollLeft += pilula.right - caixa.right;
    }
  }

  const ativa = temporadas.find((t) => String(t.temporada) === String(state.vodDetail.temporada)) || temporadas[0];
  const capaDaSerie = (dados && dados.capa) || '';
  const detalhe = state.vodDetail;

  // "Continue Assistindo": o episodio guardado fica marcado na lista (cada
  // episodio comecado tem a sua posicao; o que a lista retoma e o mais
  // recente). `salvo` ja foi lido la em cima para escolher a temporada.
  const linhas = ativa.episodios.map((ep) => {
    const li = document.createElement('li');
    li.className = 'vd-ep-row';

    // O episodio que a lista retoma (o mais recente) leva a marca
    // "continuar" - a url pode variar (extensao/fonte direta) sem que o
    // episodio seja outro, e a temporada/numero reconhecem ele de novo.
    const ehAtual = Boolean(salvo) && (
      ep.url === salvo.url
      || (String(salvo.epTemporada) === String(ativa.temporada) && Number(salvo.epNum) === Number(ep.num))
    );
    if (ehAtual) li.classList.add('continuar');

    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'vd-ep-btn';
    botao.setAttribute('aria-label', `Assistir T${ativa.temporada} E${ep.num}: ${ep.titulo || ''}`.trim());
    const dica = dicaDoEpisodio(ep);
    if (dica) botao.title = dica;

    const { thumb } = criarThumbEpisodio(ep, capaDaSerie, ativa, salvo);
    const epSalvo = episodeProgressOf(salvo, ep.url, ativa.temporada, ep.num);
    const info = criarInfoEpisodio(ep, epSalvo);
    botao.append(thumb, info);

    // Episodio como canal sintetico: o player e o proxy conhecem somente a
    // URL; o id local e deterministico (a serie muda: o id muda junto).
    botao.addEventListener('click', () => {
      if (!detalhe.dados || !detalhe.canal) return;
      // O playback entra em tela cheia do navegador (como o filme): o pedido
      // de tela cheia sai no mesmo gesto do clique e, ao sair da tela cheia,
      // o app volta para esta pagina de detalhes (botao "voltar / Detalhes").
      pendingFullscreen = true;
      playChannel(canalDoEpisodio(ep, ativa, detalhe));
      closeVodDetail();
    });

    li.appendChild(botao);
    return li;
  });
  els.vdEpisodes.replaceChildren(...linhas);
  els.vdEpisodes.hidden = false;
}

els.vdBack.addEventListener('click', () => {
  voltarDoDetalhe();
});
els.vdWatch.addEventListener('click', () => {
  const detalhe = state.vodDetail;
  const canal = detalhe.canal;
  if (!canal) return;
  // "Continue Assistindo": com progresso guardado, o botao retoma o item
  // exato — o episodio parado de uma serie ou o filme de onde parou.
  const salvo = progressDoDetalhe(detalhe);
  const idDetalhe = detalhe.id;
  const titulo = (detalhe.dados && detalhe.dados.titulo) || canal.name;
  const capa = (detalhe.dados && detalhe.dados.capa) || canal.logo;
  const seriesId = (detalhe.dados && detalhe.dados.seriesId) || '';
  closeVodDetail();
  // O playback entra em tela cheia do navegador (o pedido sai no mesmo
  // gesto do clique, quando o player troca o <video>).
  pendingFullscreen = true;
  if (salvo && salvo.url && salvo.url !== canal.url) {
    playChannel({
      id: localId(salvo.url),
      name: `${titulo} · ${salvo.epLabel || ''}`.trim(),
      groupLabel: titulo,
      logo: capa,
      url: salvo.url,
      kind: 'direct',
      type: 'series',
      cardId: idDetalhe,
      cardName: titulo,
      cardLogo: capa,
      seriesId,
      epLabel: salvo.epLabel,
      epTemporada: salvo.epTemporada,
      epNum: salvo.epNum,
    });
    return;
  }
  playChannel(seriesId ? { ...canal, seriesId } : canal);
});
/**
 * Valida a URL do trailer antes de abrir fora do app.
 *
 * O link vem da API do provedor; so' aceitamos http(s) de hosts do YouTube
 * (os unicos que o botao "Trailer" promete abrir). Um esquema `javascript:`
 * ou um host arbitrario nunca chega ao navegador.
 *
 * @param {string} valor URL devolvida pela API
 * @returns {string} URL segura ou '' se nao for valida
 */
function urlDoTrailer(valor) {
  try {
    const url = new URL(String(valor || '').trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const youtube = host === 'youtube.com'
      || host === 'youtu.be'
      || host === 'youtube-nocookie.com'
      || host === 'm.youtube.com'
      || host.endsWith('.youtube.com');
    return youtube ? url.href : '';
  } catch {
    return '';
  }
}

els.vdTrailer.addEventListener('click', () => {
  const dados = state.vodDetail.dados;
  const trailer = dados ? urlDoTrailer(dados.trailer) : '';
  if (trailer) window.open(trailer, '_blank', 'noopener');
});
els.vdFav.addEventListener('click', () => {
  const detalhe = state.vodDetail;
  if (!detalhe.id) return;
  toggleFavorite(detalhe.id, detalhe.canal && detalhe.canal.type);
  const ehFav = state.favorites.has(detalhe.id);
  els.vdFav.setAttribute('aria-pressed', String(ehFav));
  els.vdFav.title = ehFav ? 'Remover dos favoritos' : 'Favoritar';
  refreshFavoriteStars();
});
/* ------------------------------------------------------------------ */
/* EPG                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Carrega o EPG (XMLTV) do provedor.
 * @returns {Promise<boolean>} true quando deu certo.
 */
async function loadEpg(url) {
  if (!url) {
    toast('Informe a URL do XMLTV.', 'error');
    return false;
  }
  setStatus('Carregando EPG (XMLTV)...', 'loading');
  // O EPG roda em segundo plano, fora da tela de carregamento: nao ha poller
  // para a splash aqui.
  try {
    const data = await api.epg(url);
    state.epgLoaded = true;
    writeStored(STORE.epg, url);
    // Sem aviso de sucesso: a grade aparece sozinha no painel de Programação.
    setStatus('');
    const aviso = els.epgNow && els.epgNow.querySelector('.epg-aviso');
    if (aviso) aviso.remove();
    // Se o usuario clicou num canal enquanto o EPG ainda estava baixando, o
    // painel ficou em "carregando": agora que os dados chegaram, preenche.
    if (state.currentId) loadEpgForChannel(state.currentId);
    else renderEpgCarregando();
    refreshNowBadges();
    return true;
  } catch (error) {
    // EPG e' opcional: o provedor costuma devolver o XMLTV vazio em rajadas.
    // Sem toast global — so um aviso discreto dentro do painel de Programacao.
    console.warn('[epg] nao foi possivel carregar:', error.message);
    setStatus('');
    if (els.epgNow) {
      els.epgNow.replaceChildren();
      const aviso = document.createElement('p');
      aviso.className = 'muted epg-aviso';
      aviso.textContent = 'Programação indisponível no momento. Tente novamente mais tarde.';
      els.epgNow.appendChild(aviso);
    }
    return false;
  }
}

async function loadEpgForChannel(channelId) {
  // Consulta anterior (de outro canal) nao tem mais para quem responder.
  cancelarDetalhe();
  detailController = new AbortController();
  try {
    const data = await api.epgChannel(channelId, detailController.signal);
    // O usuario pode ter trocado de canal enquanto a resposta vinha.
    if (state.currentId !== channelId) return;
    renderEpgPanel(data);
  } catch (error) {
    // Abortado de proposito (trocou de canal): silencio.
    if (error && error.name === 'AbortError') return;
    if (state.currentId !== channelId) return;
    els.epgNow.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = error.message;
    els.epgNow.appendChild(p);
  }
}

/** O EPG ainda esta sendo baixado: o painel avisa em vez de parecer vazio. */
function renderEpgCarregando() {
  els.epgNow.innerHTML = '';
  const p = document.createElement('p');
  p.className = 'muted';
  p.textContent = 'Carregando programação…';
  els.epgNow.appendChild(p);
}

/** Filme/serie nao possuem grade de programacao (EPG e para TV ao vivo). */
function renderEpgNotAvailable() {
  els.epgNow.innerHTML = '';
  els.epgList.innerHTML = '';
  const p = document.createElement('p');
  p.className = 'muted';
  p.textContent = 'EPG não se aplica a filmes ou séries — apenas a canais ao vivo.';
  els.epgNow.appendChild(p);
}

function renderEpgPanel(data) {
  els.epgNow.innerHTML = '';
  const nowBlock = document.createElement('div');
  nowBlock.className = 'prog';
  const nowTitle = document.createElement('b');
  nowTitle.textContent = data.now ? data.now.title : 'Sem programação no ar';
  const nowTime = document.createElement('span');
  nowTime.className = 'muted';
  nowTime.textContent = data.now ? formatRange(data.now.start, data.now.stop) : '—';
  nowBlock.append(nowTitle, nowTime);
  els.epgNow.appendChild(nowBlock);

  if (data.next) {
    const nextBlock = document.createElement('div');
    nextBlock.className = 'prog next';
    const nextTitle = document.createElement('b');
    nextTitle.textContent = data.next.title;
    const nextTime = document.createElement('span');
    nextTime.className = 'muted';
    nextTime.textContent = `Próximo · ${formatRange(data.next.start, data.next.stop)}`;
    nextBlock.append(nextTitle, nextTime);
    els.epgNow.appendChild(nextBlock);
  }

  els.epgList.innerHTML = '';
  // Ordem cronologica: a janela da API ja traz 2h antes e 12h depois de agora.
  const timeline = data.timeline || [];
  const now = Date.now();
  for (const programme of timeline) {
    const li = document.createElement('li');
    const isNow = programme.start <= now && (programme.stop === null || programme.stop > now);
    if (isNow) li.classList.add('now');
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = formatRange(programme.start, programme.stop);
    const title = document.createElement('span');
    title.className = 'name';
    title.style.maxWidth = 'none';
    title.textContent = programme.title;
    li.append(time, title);
    els.epgList.appendChild(li);
  }
}

async function refreshNowBadges() {
  try {
    const data = await api.epgNow({ group: state.group || '__all__' });
    state.nowMap = new Map(data.items.map((item) => [item.channelId, item]));
    for (const node of els.channels.querySelectorAll('.prog-now')) {
      const item = state.nowMap.get(node.dataset.channelId);
      const titulo = (item && item.title) || '';
      node.textContent = titulo;
      // Com programa no ar a segunda linha mostra ele (classe `com-epg`);
      // sem EPG, volta a mostrar a categoria.
      node.closest('.channel')?.classList.toggle('com-epg', !!titulo);
    }
  } catch {
    // Sem EPG no servidor: limpa os badges "agora" que ficaram na tela.
    state.nowMap.clear();
    for (const node of els.channels.querySelectorAll('.prog-now')) {
      node.textContent = '';
      node.closest('.channel')?.classList.remove('com-epg');
    }
  }
}

/* ------------------------------------------------------------------ */
/* eventos                                                             */
/* ------------------------------------------------------------------ */

els.libTabs.forEach((button) => {
  button.addEventListener('click', () => {
    // Trocar de aba limpa o filtro herdado (o termo que o detalhe de um
    // resultado deixou na aba): cada aba comeca no seu ponto de partida.
    state.query = '';
    els.search.value = '';
    updateSearchPlaceholder();
    // Entra pela biblioteca: leva para a tela dela e carrega a playlist
    // guardada se ainda nao houver uma em memoria (a tela inicial e um
    // catalogo e nao carrega nada sozinha).
    enterApp(button.dataset.kind);
  });
});

let searchTimer = null;

/**
 * Aplica o que foi digitado no campo de busca.
 *
 * A busca e' global: o resultado vive na pagina de pesquisa (canais, filmes
 * e series), qualquer que seja a aba em cena. A aba local nao e' filtrada.
 *
 * @param {string} query o texto digitado (sem espacos nas pontas)
 */
function aplicarBusca(query) {
  // So' o resultado que veio da digitacao ganha a animacao de surgimento;
  // abrir a busca pela lupa mostra a previa direto.
  els.searchPage.classList.add('busca-digitada');
  if (els.searchPage.hidden) {
    // Ainda nao esta na pagina de pesquisa: abre ela (sem roubar o foco de
    // quem esta digitando) e pesquisa o termo.
    openSearchPage({ focar: false, query });
    return;
  }
  runVodSearch(query);
}

els.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  // A busca so dispara quando a pessoa para de digitar (500 ms): evita o
  // "pisca-pisca" dos resultados a cada tecla.
  searchTimer = setTimeout(() => aplicarBusca(els.search.value.trim()), 500);
});

// Enter aplica a busca na hora (sem esperar o debounce).
els.search.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  clearTimeout(searchTimer);
  aplicarBusca(els.search.value.trim());
});

// O campo vazio que perde o foco recolhe: a barra volta a mostrar so a lupa
// (como na Netflix). Quando o foco vai para outro controle da barra (a lupa,
// por exemplo), o campo fica como esta. Na pagina de busca o campo fica
// aberto: e' o campo da propria pagina.
els.search.addEventListener('focusout', (event) => {
  if (!els.searchPage.hidden) return;
  const destino = event.relatedTarget;
  if (destino && els.topbar.contains(destino)) return;
  if (!els.search.value.trim()) recolherBusca();
});

/**
 * Rolagem infinita na lista de canais (ou no catalogo de VOD).
 *
 * O container e o proprio alvo da rolagem (o .tab-view, que rola o cabecalho
 * junto com o conteudo). Se a listagem ainda couber inteira na tela, nao
 * existe barra de rolagem e o evento "scroll" nunca dispara — nesse caso
 * carregamos a proxima pagina assim mesmo, senao os itens restantes ficariam
 * inacessiveis.
 */
function maybeLoadMore() {
  if (state.loading || state.favoritesOnly) return;
  if (state.offset >= state.totalMatches) return;
  // No modo player de VOD o catalogo esta escondido: nao ha o que rolar.
  if (els.mainLayout.classList.contains('playing')) return;
  const box = els.tabView;
  const { scrollTop, scrollHeight, clientHeight } = box;
  const nearBottom = scrollTop + clientHeight >= scrollHeight - 300;
  const fitsOnScreen = scrollHeight <= clientHeight + 1;
  if (nearBottom || fitsOnScreen) loadChannels({ reset: false });
}

els.tabView.addEventListener('scroll', maybeLoadMore, { passive: true });

// Volta do player para a pagina de detalhes do item (filmes/series).
els.backCatalog.addEventListener('click', () => {
  voltarParaDetalhes();
});

// Sair da tela cheia do player devolve para a pagina de detalhes do item:
// o catalogo continua a um clique de la (botao "↩" da pagina de detalhes).
document.addEventListener('fullscreenchange', () => {
  const emTelaCheia = Boolean(document.fullscreenElement);
  if (els.ctlFullscreen) {
    const rotulo = emTelaCheia ? 'Sair da tela cheia' : 'Tela cheia';
    els.ctlFullscreen.setAttribute('aria-label', rotulo);
    els.ctlFullscreen.title = rotulo;
    els.ctlFullscreen.classList.toggle('em-tela-cheia', emTelaCheia);
  }
  if (emTelaCheia) return; // entrou em tela cheia
  if (!els.mainLayout.classList.contains('playing')) return;
  if (!isVodKind()) return;
  voltarParaDetalhes();
});

// Atalhos de teclado.
document.addEventListener('keydown', (event) => {
  const target = event.target;
  const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
  // Elementos interativos (botoes, links, controles) precisam do espaco e
  // das setas para funcionar: o atalho global so vale quando o foco esta
  // fora deles.
  // Linhas de canal (.channel, role=option) ficam de fora: nelas o Espaco
  // continua controlando o player e as setas movem pela lista.
  const interactive = target && typeof target.closest === 'function'
    && !target.closest('.channel')
    && target.closest('button, a[href], input, select, textarea, [role="button"], [role="tab"], [contenteditable]');

  // Na tela inicial nao ha player em cena: os atalhos do video (Espaco, F,
  // M) nao valem ali. O Espaco precisa ativar o botao focado — sequestrar a
  // tecla ligava o <video> oculto (conexao com o provedor) e o cartao
  // escolhido nunca era aberto. A "/" pede a busca (abre o campo da barra
  // do topo ou a pagina de busca, conforme a tela).
  if (!els.home.hidden) {
    if (event.key === '/' && !typing) {
      event.preventDefault();
      abrirBuscaTopo();
    }
    return;
  }

  if (event.key === '/' && !typing) {
    event.preventDefault();
    // A barra do topo e' o cabecalho de todas as telas: o campo de busca e'
    // sempre o mesmo.
    abrirBuscaTopo();
    return;
  }
  if (event.key === 'Escape') {
    // Edicao de playlist aberta: Esc cancela a edicao (nao fecha a pagina).
    if (playlistEditando) {
      cancelarEdicaoPlaylist();
      return;
    }
    // Detalhe de VOD aberto: Esc fecha a pagina de detalhes (e volta ao
    // catalogo, tambem quando o detalhe veio da busca).
    if (state.vodDetail.aberto) {
      voltarDoDetalhe();
      return;
    }
    // Player de VOD em tela cheia: Esc devolve para a pagina de detalhes do
    // item (o mesmo destino do botao "voltar").
    if (els.mainLayout.classList.contains('playing') && isVodKind()) {
      voltarParaDetalhes();
      return;
    }
    if (!els.searchPage.hidden) {
      showView(previousView === 'main' ? 'main' : 'home');
      return;
    }
    if (!els.settingsPage.hidden) {
      // Formulario de adicionar playlist aberto: Esc fecha o formulario
      // (nao sai das Configuracoes).
      if (!els.playlistsForm.hidden) {
        fecharFormularioPlaylist(true);
        return;
      }
      showView(previousView === 'settings' ? 'main' : previousView);
      return;
    }
    if (typing && target === els.search) {
      els.search.value = '';
      state.query = '';
      updateSearchPlaceholder();
      if (els.searchPage.hidden) loadChannels({ reset: true });
      else runVodSearch('');
      els.search.blur();
    }
    return;
  }
  if (typing) return;

  if (event.key === ' ') {
    // Botao focado: espaco ativa o botao (comportamento padrao), nao o player.
    if (interactive) return;
    event.preventDefault();
    if (els.video.paused) els.video.play().catch(() => {});
    // Canal ao vivo nao pausa: so' o VOD alterna play/pausa.
    else if (!playerAoVivo) els.video.pause();
  } else if (event.key.toLowerCase() === 'f' && !interactive) {
    alternarTelaCheiaPlayer();
  } else if (event.key.toLowerCase() === 'm' && !interactive) {
    els.video.muted = !els.video.muted;
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (interactive) return;
    const passo = event.key === 'ArrowRight' ? PULO_SETA_SEGUNDOS : -PULO_SETA_SEGUNDOS;
    if (pularVodPelasSetas(passo)) event.preventDefault();
  } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !interactive) {
    // Player em cena e foco fora da lista de canais: setas verticais mexem
    // no volume. Sobre uma linha da lista o foco continua navegando nela.
    const emLinhaDeCanal = target && typeof target.closest === 'function' && target.closest('.channel');
    const playerEmCena = Boolean(player.currentChannel) && !els.mainLayout.hidden;
    if (playerEmCena && !emLinhaDeCanal) {
      event.preventDefault();
      ajustarVolumePelasSetas(event.key === 'ArrowUp' ? 1 : -1);
      return;
    }
    // Fora da aba Canais a lista esta escondida: nao roubar as setas.
    if (els.channels.hidden) return;
    const rows = [...els.channels.querySelectorAll('.channel')];
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.findIndex((row) => row.dataset.id === state.currentId);
    const next = event.key === 'ArrowDown'
      ? Math.min(rows.length - 1, index + 1)
      : Math.max(0, index <= 0 ? 0 : index - 1);
    rows[next].focus();
    rows[next].scrollIntoView({ block: 'nearest' });
  }
});

/* ------------------------------------------------------------------ */
/* inicializacao                                                       */
/* ------------------------------------------------------------------ */

function restorePreferences() {
  const volume = readStored(STORE.volume, 1);
  const muted = readStored(STORE.muted, false);
  els.video.volume = typeof volume === 'number' ? volume : 1;
  els.video.muted = Boolean(muted);
}

restorePreferences();
// Define o layout da aba ativa (catalogo de VOD vs. lista de canais) antes da
// primeira entrada: sem isso a primeira aba Filmes abriria com o player.
applyKindLayout();
// Nada selecionado ainda: o palco comeca vazio.
updateStageState();
// Grade do catalogo: no maximo 10 cartoes por linha, recalculado quando a
// area muda de tamanho (redimensionar a janela, trocar de aba).
startVodColumnWatcher();
showView('home');

/**
 * Repete a carga quando o provedor falha na hora de abrir.
 *
 * O servidor ja repete o download (3 tentativas com espera crescente), mas
 * o provedor pode recusar conexoes por mais tempo que isso. Uma segunda
 * rodada, alguns segundos depois, evita que o app abra vazio por causa de
 * uma falha passageira. A repeticao roda por tras: nao trava a abertura.
 */
async function repetirCarga(url, carregar) {
  for (let tentativa = 1; tentativa <= 2; tentativa += 1) {
    const espera = 4000 * tentativa;
    await new Promise((resolve) => setTimeout(resolve, espera));
    if (await carregar(url)) return true;
  }
  return false;
}

/* Tela de carregamento da abertura --------------------------------- */
const splash = document.getElementById('splash');
const splashErro = document.getElementById('splash-erro');
const splashErroDetalhe = document.getElementById('splash-erro-detalhe');
let splashInicio = Date.now();
let splashEncerrado = false;
// Cargas que precisam terminar antes de fechar a splash (playlist).
let splashPendencias = 0;
// Erro na tela de carregamento: a splash mostra o motivo por alguns instantes
// e depois se fecha sozinha (sem botao).
let splashComErro = false;
/** Timer de seguranca da splash (cancelado quando ela fecha antes). */
let splashTimeout = null;
/** Tempo que o aviso de erro fica visivel antes da splash fechar sozinha. */
const SPLASH_ERRO_MS = 2500;
let splashErroTimer = null;

/** Baixa o EPG depois da playlist, em segundo plano (fora da splash). */
async function carregarEpgDepois(url) {
  try {
    const ok = await loadEpg(url);
    if (!ok) await repetirCarga(url, loadEpg).catch(() => {});
  } catch { /* EPG e' opcional: a grade volta na proxima carga */ }
}

/** Registra uma carga que precisa terminar antes de fechar a splash. */
function splashAguardar(promise) {
  splashPendencias += 1;
  // No erro quem fecha e' o aviso da splash (mostrarErroSplash + timer); se
  // fechasse aqui antes do catch, o erro nem apareceria na tela.
  return promise.then(
    (valor) => {
      splashPendencias -= 1;
      esconderSplash();
      return valor;
    },
    (erro) => {
      splashPendencias -= 1;
      throw erro;
    },
  );
}

/**
 * Seguranca apenas para travamento do servidor: uma playlist grande pode
 * levar bem mais que alguns segundos para baixar, entao o timeout e' longo.
 * Em condicoes normais a splash so some quando o download termina.
 * O timer fica guardado: quando a splash fecha antes, ele e' cancelado em vez
 * de ficar pendurado por 90 s (fazendo o app chamar esconderSplash a toa).
 */
function armarTimeoutSplash() {
  if (splashTimeout) clearTimeout(splashTimeout);
  splashTimeout = setTimeout(() => {
    splashTimeout = null;
    if (splashEncerrado || splashComErro) return;
    esconderSplash(true);
    toast('Tempo esgotado ao carregar a playlist.', 'error');
  }, 90_000);
}

/** Mostra a splash de novo (troca/recarga de playlist). */
function mostrarSplash() {
  if (!splash) return;
  splashInicio = Date.now();
  splashEncerrado = false;
  splashComErro = false;
  if (splashErroTimer) {
    clearTimeout(splashErroTimer);
    splashErroTimer = null;
  }
  splash.hidden = false;
  splash.classList.remove('saindo', 'erro');
  splash.setAttribute('aria-label', 'Carregando Nox Player');
  if (splashErro) splashErro.hidden = true;
  if (splashErroDetalhe) splashErroDetalhe.textContent = '';
  armarTimeoutSplash();
}

/**
 * Troca os pontos pelo aviso de erro na propria tela de carregamento: o
 * usuario ve' o motivo da falha sem precisar esperar a splash sumir.
 */
function mostrarErroSplash(mensagem) {
  if (!splash) return;
  // A splash ja' foi fechada (timeout de seguranca): o erro fica no toast.
  if (splashEncerrado || splash.hidden) return;
  splashComErro = true;
  splash.classList.add('erro');
  splash.classList.remove('saindo');
  if (splashTimeout) {
    clearTimeout(splashTimeout);
    splashTimeout = null;
  }
  if (splashErroDetalhe) splashErroDetalhe.textContent = String(mensagem || '').trim();
  if (splashErro) splashErro.hidden = false;
  // O aviso aparece por alguns instantes e a splash se fecha sozinha.
  if (splashErroTimer) clearTimeout(splashErroTimer);
  splashErroTimer = setTimeout(() => {
    splashErroTimer = null;
    splashComErro = false;
    esconderSplash(true);
  }, SPLASH_ERRO_MS);
}

/** Esconde a splash com um minimo de visibilidade e um fade curto. */
function esconderSplash(forcar = false) {
  if (splashEncerrado || !splash) return;
  // Enquanto houver carga pendente (playlist), a splash continua. O timeout
  // de seguranca pode forcar o fechamento.
  if (splashPendencias > 0 && !forcar) return;
  // Com erro na tela, a splash espera o timer do aviso (fechamento sozinho).
  if (splashComErro && !forcar) return;
  splashComErro = false;
  splashEncerrado = true;
  // A splash fechou: os timers pendentes nao tem mais o que fazer.
  if (splashTimeout) {
    clearTimeout(splashTimeout);
    splashTimeout = null;
  }
  if (splashErroTimer) {
    clearTimeout(splashErroTimer);
    splashErroTimer = null;
  }
  const espera = Math.max(0, 700 - (Date.now() - splashInicio));
  setTimeout(() => {
    splash.classList.add('saindo');
    setTimeout(() => { splash.hidden = true; }, 380);
  }, espera);
}

armarTimeoutSplash();

// Estado do servidor (cache da playlist/EPG sobrevive ao relod da pagina):
// sincroniza contagens/pill da tela inicial sem disparar download.
(async () => {
  let epgUrl = '';
  const storedUrl = readStored(STORE.playlist, '');
  // O EPG da playlist ativa: o que ficou salvo nela (personalizado ou derivado
  // do Xtream). Sem a entrada na lista (navegador antigo), usa o ultimo EPG
  // guardado ou deriva da URL.
  const entradaAtiva = storedUrl ? readPlaylists().find((p) => p.url === storedUrl) : null;
  epgUrl = entradaAtiva
    ? (entradaAtiva.epgUrl || derivarEpgUrl(storedUrl))
    : (readStored(STORE.epg, '') || derivarEpgUrl(storedUrl));
  try {
    const health = await api.health();
    if (health.playlistTypes) state.typeCounts = health.playlistTypes;
    if (health.epgLoaded) state.epgLoaded = true;
    renderPlaylists();

    // O player NAO tem playlist padrao: o servidor nao sugere nenhuma e o
    // app nao carrega nada por conta propria. Quem escolhe a URL e' o
    // usuario (em Configuracoes); a playlist escolhida fica guardada no
    // navegador e e' recarregada pela propria tela inicial.
    //
    // O EPG desce DEPOIS da playlist e fora da splash (os dois juntos fazem o
    // provedor devolver o XMLTV vazio).
  } catch { /* servidor ainda subindo: pills mostram estado sob demanda */ }

  // Recarga diaria: na primeira abertura do dia a playlist e' buscada de novo.
  // O EPG so' comeca DEPOIS que a playlist termina (os dois juntos fazem o
  // provedor devolver o XMLTV vazio).
  let listaPromise = null;
  if (storedUrl) {
    homePediuPlaylist = true;
    listaPromise = loadPlaylist(storedUrl, precisaRecargaDiaria(storedUrl))
      .catch(() => false)
      .finally(() => {
        homePediuPlaylist = false;
        renderHome();
      });
  } else {
    esconderSplash();
  }
  renderHome();

  const finalizar = (ok = true) => {
    // A splash fecha com a playlist; o EPG (se houver) desce depois, fora dela.
    esconderSplash();
    if (ok && epgUrl) carregarEpgDepois(epgUrl).catch(() => {});
  };
  if (listaPromise) listaPromise.then((ok) => finalizar(ok === true));
  else finalizar(true);
})();

// Hook de debug/automacao (util para diagnostico e testes).
// Hook de diagnostico/automacao. O objeto completo so' e' publicado com
// `?debug=1` na URL (diagnostico local); o Electron usa apenas renderVersao
// para atualizar o numero da versao na tela inicial.
const iptvPublico = { renderVersao };
if (new URLSearchParams(window.location.search).has('debug')) {
  Object.assign(iptvPublico, {
    player,
    state,
    playChannel,
    loadChannels,
    loadPlaylist,
    loadEpg,
    setKind,
    showView,
    enterApp,
    openVodDetail,
    closeVodDetail,
    updateAccountInfo,
    // Playlists (varios provedores M3U).
    renderPlaylists,
    openPlaylistsView,
    usarPlaylist,
    salvarPlaylist,
    montarUrlXtream,
    removerPlaylist,
    // Controle dos pais.
    pedirPin,
    // Progresso do VOD ("Continue Assistindo").
    bindProgressEvents,
    rememberProgress,
    forgetProgress,
    findProgress,
    // Listas do app (Visto Recentemente / Continue Assistindo).
    apagarHistorico,
    contaListasGuardadas,
    renderGroups,
    // Categorias bloqueadas e classificacao (Configuracoes).
    readBlockedCategories,
    writeBlockedCategories,
    visibleCategories,
    categoriaBloqueada,
    trancarCategoriaBloqueada,
    channelSortOrder,
    // Tela inicial (o catalogo de coluna).
    renderHome,
    ajustarTamanhoFaixasHome,
    renderVersao,
  });
}
window.iptv = iptvPublico;
