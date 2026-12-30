/**
 * Player unificado: um <video> que fala tres protocolos.
 *
 *  - hls      -> hls.js  (manifestos .m3u8)
 *  - mpegts   -> mpegts.js (transmux MPEG-TS -> fMP4 via MSE; o Chrome nao
 *                reproduz video/mp2t nativamente)
 *  - direct   -> <video> puro (MP4/WebM), com Range repassado pelo proxy
 *
 * Tudo passa pelo proxy local (`/api/proxy`, no `server.js`), que resolve
 * CORS, redirects com token e Range.
 */

import { api } from './api.js';

/** Mensagens curtas para o usuario; o detalhe tecnico fica no console. */
const ERRO_CANAL = 'Não foi possível reproduzir este canal.';
const ERRO_ARQUIVO = 'Não foi possível reproduzir este arquivo.';

export class StreamPlayer {
  constructor(video, hooks = {}) {
    this.video = video;
    this.hooks = hooks;
    this.hls = null;
    this.ts = null;
    this.kind = null;
    this.retries = 0;
    this.currentChannel = null;
    // A URL do canal nao tem extensao (o provedor entrega MPEG-TS em
    // /usuario/senha/id): so' o primeiro byte diz se e' HLS ou MPEG-TS.
    // Nesse caso o player comeca pelo HLS e, se o manifesto nao vier,
    // refaz a carga com o MPEG-TS.
    this.tipoDesconhecido = false;
    // Timer que refaz a carga com o MPEG-TS quando o manifesto nao vem.
    this.manifestTimer = null;
    // Timer da reconexao do MPEG-TS (guarded para poder cancelar no stop()).
    this.reconnectTimer = null;
    // Timer da nova tentativa de arquivo direto (VOD) apos um erro.
    this.directRetryTimer = null;
    // Ja avisou o erro deste arquivo? Evita repetir o toast no mesmo erro.
    this.directFalhou = false;
    // Contador de geracao: invalida cargas em andamento quando o usuario
    // troca de canal rapidamente (o load antigo nao pode sobrescrever o novo).
    this.generation = 0;
    this.bindVideoEvents();
  }

  bindVideoEvents() {
    const video = this.video;
    video.addEventListener('waiting', () => this.hooks.onStatus?.('Carregando buffer...'));
    video.addEventListener('playing', () => {
      if (video !== this.video) return;
      // Reproducao comecou: zera o contador para que uma queda no meio do
      // arquivo ainda ganhe as tentativas de reconexao completas.
      this.retries = 0;
      this.hooks.onStatus?.('');
    });
    video.addEventListener('error', () => {
      // O <video> antigo pode emitir erro depois de ser trocado: so' vale o
      // elemento que esta no palco agora.
      if (video !== this.video) return;
      if (this.kind !== 'direct') return;
      if (this.directFalhou) return;
      const canal = this.currentChannel;
      // Arquivo direto (VOD) cai quando o provedor manda o proxy para um no
      // de CDN fora do ar: o proxy devolve 502 e o <video> ve "formato
      // invalido". Cada tentativa refaz o pedido ao provedor (novo redirect),
      // entao vale tentar de novo antes de acusar erro para o usuario.
      if (canal && this.retries < 1) {
        this.retries += 1;
        const generation = this.generation;
        this.hooks.onStatus?.('Reconectando...');
        if (this.directRetryTimer) clearTimeout(this.directRetryTimer);
        this.directRetryTimer = setTimeout(() => {
          this.directRetryTimer = null;
          if (generation !== this.generation || this.kind !== 'direct') return;
          if (this.currentChannel !== canal) return;
          // URL unica por tentativa: o navegador nao reaproveita a resposta
          // de erro anterior e busca um redirect novo no provedor.
          video.src = `${this.proxyUrl}&r=${Date.now()}`;
          video.preload = 'auto';
          video.load();
          video.play().catch(() => { /* autoplay bloqueado */ });
        }, 900);
        return;
      }
      this.directFalhou = true;
      const detalhe = video.error ? ` (${video.error.message})` : '';
      console.warn(`[player] arquivo direto falhou apos ${this.retries} tentativas${detalhe}`);
      this.hooks.onError?.(ERRO_ARQUIVO);
    });
    video.addEventListener('volumechange', () => {
      if (video !== this.video) return;
      this.hooks.onVolume?.(video.volume, video.muted);
    });
  }

  /**
   * Troca o <video> por um elemento novo.
   *
   * Reusar o mesmo elemento entre playbacks deixa residuo do MediaSource
   * anterior: a rotina de reset do elemento (video.load()) roda de forma
   * assincrona e acaba derrubando o MediaSource recem-anexado, travando o
   * playback em readyState 0. Um elemento novo elimina a corrida.
   */
  resetElement() {
    const old = this.video;
    const next = document.createElement('video');
    next.id = old.id;
    next.className = old.className;
    next.controls = old.controls;
    next.playsInline = old.playsInline;
    next.preload = old.preload;
    next.volume = old.volume;
    next.muted = old.muted;
    if (old.parentNode) old.parentNode.replaceChild(next, old);
    this.video = next;
    this.bindVideoEvents();
    this.hooks.onVideoSwap?.(next);
  }

  get proxyUrl() {
    if (!this.currentChannel) return '';
    // `live=1` mantem a conexao aberta e reconecta quando o provedor corta a
    // rajada do stream MPEG-TS (comportamento tipico desses provedores).
    //
    // O tipo em uso (`this.kind`) vem primeiro: quando o player descobre na
    // pratica que a fonte e' MPEG-TS (o fallback do HLS), o canal continua
    // com o tipo "desconhecido" — e sem o `live=1` a rajada do provedor
    // acabaria com o playback.
    const mpegts = this.kind === 'mpegts' || this.currentChannel.kind === 'mpegts';
    return api.proxyUrl(this.currentChannel.url, mpegts);
  }

  stop() {
    // Invalida qualquer carga pendente: quem chamou o stop() quer o
    // playback encerrado, nao a fila de 350 ms do load antigo voltando.
    this.generation += 1;
    this.limparTimerManifesto();
    // A reconexao do MPEG-TS tem 1,5 s: sem cancelar aqui, ela dispararia
    // DEPOIS do stop() e reabriria uma stream do canal que o usuario acabou
    // de sair.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.directRetryTimer) {
      clearTimeout(this.directRetryTimer);
      this.directRetryTimer = null;
    }
    if (this.hls) {
      try { this.hls.destroy(); } catch { /* ignora */ }
      this.hls = null;
    }
    if (this.ts) {
      try {
        this.ts.pause();
        this.ts.unload();
        this.ts.detachMediaElement();
        this.ts.destroy();
      } catch { /* ignora */ }
      this.ts = null;
    }
    this.video.removeAttribute('src');
    try { this.video.load(); } catch { /* ignora */ }
    this.kind = null;
    this.tipoDesconhecido = false;
    this.currentChannel = null;
  }

  /**
   * Carrega o canal.
   *
   * @param {object} channel canal escolhido
   * @param {string|null} [forcarKind] tipo a forcar ('mpegts'): usado quando
   *   a URL nao tinha extensao e o HLS mostrou que a fonte e' MPEG-TS.
   */
  async load(channel, forcarKind = null, tentativa = 0) {
    this.stop();
    this.resetElement();
    const generation = this.generation;
    this.retries = 0;
    this.hooks.onStatus?.('Conectando ao canal...');

    // O provedor costuma limitar conexoes simultaneas por conta. O stop()
    // acima fecha a stream anterior de forma assincrona (o browser aborta o
    // request e o proxy solta o socket); damos um instante para ela sair
    // antes de abrir a proxima, senao o provedor recusa a nova conexao.
    await new Promise((resolve) => setTimeout(resolve, 350));

    // Outra troca de canal aconteceu durante a espera: esta carga esta
    // obsoleta e nao deve abrir stream.
    if (generation !== this.generation) return undefined;

    this.currentChannel = channel;
    const kind = forcarKind || channel.kind || 'unknown';
    // URL sem extensao: o tipo so' aparece depois do primeiro byte. O
    // player comeca pelo HLS e, se o manifesto nao vier (o provedor entrega
    // MPEG-TS), refaz a carga com o MPEG-TS.
    this.tipoDesconhecido = kind === 'unknown';
    if (kind === 'mpegts') {
      // O `kind` vem antes da URL: e' ele que acrescenta `live=1` (o relay
      // que reconecta quando o provedor corta a rajada do stream).
      this.kind = 'mpegts';
      return this.loadMpegts(this.proxyUrl, tentativa);
    }
    if (kind === 'direct') return this.loadDirect(this.proxyUrl);
    return this.loadHls(this.proxyUrl);
  }

  /** HLS via hls.js (ou nativo no Safari). */
  loadHls(src) {
    const Hls = window.Hls;
    const nativeSupport = this.video.canPlayType('application/vnd.apple.mpegurl');

    if (!Hls || !Hls.isSupported()) {
      if (nativeSupport) return this.loadDirect(src);
      console.warn('[player] HLS indisponivel neste navegador.');
      this.hooks.onError?.(ERRO_CANAL);
      return undefined;
    }

    this.kind = 'hls';
    // VOD (filmes/series) e ao vivo pedem buffers diferentes: no VOD vale
    // acumular muito mais a frente para aguentar oscilacao da rede sem travar;
    // no ao vivo o alvo e' ficar perto da borda (2 segmentos).
    const vod = Boolean(this.currentChannel
      && (this.currentChannel.type === 'movie' || this.currentChannel.type === 'series'));
    const hls = new Hls({
      enableWorker: true,
      backBufferLength: 90,
      manifestLoadingTimeOut: 25000,
      manifestLoadingMaxRetry: 3,
      levelLoadingTimeOut: 25000,
      levelLoadingMaxRetry: 4,
      fragLoadingTimeOut: 30000,
      fragLoadingMaxRetry: 6,
      ...(vod ? {
        // Buffer amplo do VOD: ate 120 s a frente, teto de 600 s e 256 MB de
        // midia acumulada; o primeiro fragmento ja e' prefetchado ao abrir.
        lowLatencyMode: false,
        maxBufferLength: 120,
        maxMaxBufferLength: 600,
        maxBufferSize: 256 * 1024 * 1024,
        startFragPrefetch: true,
      } : {
        lowLatencyMode: true,
        // Perto da borda do vivo: 2 segmentos de alvo, 4 de limite. O hls.js
        // acelera a reproducao (ate' 1,3x) quando o buffer fica atras.
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 4,
        maxLiveSyncPlaybackRate: 1.3,
      }),
    });
    this.hls = hls;

    // Rede de seguranca (ultimo recurso): quando a URL do canal nao tinha
    // extensao, o provedor pode ter entregue MPEG-TS e o hls.js nao reclamar
    // erro nenhum (apenas nao parseia). O veredito normal vem dos eventos do
    // proprio hls.js (manifestParsingError/LoadTimeOut -> MPEG-TS, abaixo) e
    // do `manifestLoadingTimeOut` de 25s. O timer so' dispara se, passado
    // esse tempo e mais uma folga, o manifesto ainda nao tiver sido
    // reconhecido como HLS — assim um HLS lento e' legivel nao e' trocado
    // por MPEG-TS antes do veredito do hls.js.
    if (this.tipoDesconhecido) {
      this.manifestTimer = setTimeout(() => {
        if (this.hls !== hls || this.kind !== 'hls') return;
        this.hooks.onStatus?.('A fonte nao parece um manifesto HLS: tentando MPEG-TS...');
        const canal = this.currentChannel;
        if (canal) this.load(canal, 'mpegts');
      }, 30000);
    }

    hls.on(Hls.Events.MANIFEST_PARSED, (_event, _data) => {
      this.limparTimerManifesto();
      // Sem seletor de qualidade na interface: o hls.js escolhe o melhor
      // nivel disponivel automaticamente.
      hls.currentLevel = -1;
      this.video.play().catch(() => { /* autoplay bloqueado: o usuario precisa tocar */ });
    });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      // Este hls ja foi destruido (o usuario trocou de canal): o erro e do
      // stream anterior e nao deve virar mensagem na tela.
      if (this.hls !== hls) return;
      if (!data.fatal) return;
      // A URL do canal nao tinha extensao: o hls.js tentou ler um manifesto
      // e o provedor entregou MPEG-TS. Refaz a carga com o mpegts.js — e'
      // o mesmo stream, so' com o player certo.
      const manifesto = data.details === 'manifestLoadError'
        || data.details === 'manifestParsingError'
        || data.details === 'manifestLoadTimeOut';
      if (this.tipoDesconhecido && manifesto) {
        this.hooks.onStatus?.('A fonte nao parece um manifesto HLS: tentando MPEG-TS...');
        const canal = this.currentChannel;
        if (canal) this.load(canal, 'mpegts');
        return;
      }
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        if (this.retries < 3) {
          this.retries += 1;
          this.hooks.onStatus?.(`Reconectando (${this.retries}/3)...`);
          hls.startLoad();
          return;
        }
        // Sem "fallback" para outro modo: o manifesto que falhou e o canal do
        // usuario. A mensagem na tela e' curta; o detalhe fica no console.
        console.warn('[player] falha de rede no HLS:', data.details || 'desconhecido');
        this.hooks.onError?.(ERRO_CANAL);
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        if (this.retries < 3) {
          this.retries += 1;
          hls.recoverMediaError();
          return;
        }
        console.warn('[player] erro de midia no HLS:', data.details || 'desconhecido');
        this.hooks.onError?.(ERRO_CANAL);
        return;
      }
      console.warn('[player] erro no HLS:', data.details || data.type);
      this.hooks.onError?.(ERRO_CANAL);
    });

    hls.attachMedia(this.video);
    hls.loadSource(src);
    return undefined;
  }

  /**
   * Cancela o timer do manifesto HLS.
   *
   * O timer existe para o caso em que a URL do canal nao tinha extensao e o
   * hls.js fica esperando um manifesto que nunca vem. Quando o manifesto
   * chega (ou quando o player troca de canal), o timer nao pode mais agir.
   */
  limparTimerManifesto() {
    if (this.manifestTimer) {
      clearTimeout(this.manifestTimer);
      this.manifestTimer = null;
    }
  }

  /** MPEG-TS ao vivo via mpegts.js. */
  loadMpegts(src, tentativa = 0) {
    const mpegts = window.mpegts;
    if (!mpegts || typeof mpegts.createPlayer !== 'function') {
      console.warn('[player] mpegts.js indisponivel neste navegador.');
      this.hooks.onError?.(ERRO_CANAL);
      return undefined;
    }
    this.kind = 'mpegts';
    const player = mpegts.createPlayer({
      type: 'mse',
      isLive: true,
      url: src,
      // Buffer automatico: o mpegts.js mede o atraso e apare o buffer sozinho
      // conforme a rede (alvo ~1,5s), sem limites manuais.
      liveBufferLatencyChasing: true,
      enableWorker: true,
      stashInitialSize: 128,
    });
    this.ts = player;

    player.attachMediaElement(this.video);
    player.load();
    player.on(mpegts.Events.ERROR, (errorType, errorDetail) => {
      // Mesmo caso do hls: erro de um player ja destruido e ruido.
      if (this.ts !== player) return;
      // O provedor as vezes recusa a primeira conexao do canal (rajada).
      // Uma segunda tentativa silenciosa evita o erro na tela à toa.
      const codigo = String(errorDetail || '');
      const passageiro = /HttpStatusCode(Invalid|NotFound|Forbidden|Unauthorized|RequestTimeout)/.test(codigo);
      if (passageiro && tentativa < 1 && this.currentChannel) {
        const canal = this.currentChannel;
        this.hooks.onStatus?.('Reconectando ao canal...');
        // Guardado em `reconnectTimer`: o stop() cancela, e a guarda de
        // `currentChannel.id` continua protegendo contra uma troca rapida.
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.currentChannel && this.currentChannel.id === canal.id) {
            this.load(canal, 'mpegts', tentativa + 1);
          }
        }, 1500);
        return;
      }
      console.warn('[player] erro no MPEG-TS:', errorType, errorDetail);
      this.hooks.onError?.(ERRO_CANAL);
    });
    player.play().catch(() => { /* autoplay bloqueado */ });
    return undefined;
  }

  /** Arquivo direto (MP4/WebM) com suporte a Range. */
  loadDirect(src) {
    this.kind = 'direct';
    this.directFalhou = false;
    // VOD nativo: `preload="auto"` deixa o navegador encher o buffer o quanto
    // antes, em vez de esperar o `play()` para comecar a baixar.
    this.video.preload = 'auto';
    this.video.src = src;
    this.video.play().catch(() => { /* autoplay bloqueado */ });
    return undefined;
  }
}
