'use strict';

/**
 * Nox Player — casca Electron (versao de mesa).
 *
 * Nao e um segundo produto: aqui entra o MESMO player web (`public/`) e o
 * MESMO servidor local (`server.js`). O que muda e quem faz as requisicoes.
 *
 * No site publicado, o navegador nao consegue falar com o provedor: falta
 * CORS no M3U, a playlist so vem em HTTP (mixed content dentro de uma
 * pagina HTTPS) e os provedores de IPTV respondem 404 as redes de
 * datacenter (Cloudflare/Vercel). Na versao de mesa o servidor sobe na
 * maquina de quem assiste: a saida e o IP residencial dele, com `node:http`
 * (sem CORS) e em HTTP puro (sem mixed content).
 *
 * O servidor roda como processo filho. O proprio binario do Electron tambem
 * roda como Node (`ELECTRON_RUN_AS_NODE`), entao o usuario nao precisa ter
 * o Node instalado.
 *
 * Uso:
 *   npm install            # (uma vez) instala o electron
 *   npm run desktop        # abre o app
 *   npm run desktop:dist   # gera o instalador em dist-electron/
 */

const { app, BrowserWindow, Menu, Tray, dialog, shell, nativeImage } = require('electron');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const {
  APP_USER_MODEL_ID,
  anexarLog,
  criarColetorLog,
  escolherPortaLivre,
  caminhosAtalhosApp,
  escolherAppUserModelId,
} = require('./helpers.cjs');

/**
 * Nome da pasta de dados do app: %APPDATA%\nox-player.
 *
 * Fixo no codigo, de proposito. Sem isso o Electron deriva o `userData` do
 * nome do package.json (ou do EXE, o que vier primeiro) ANTES de qualquer
 * codigo rodar — enquanto o campo `name` dizia "iptv-player", a pasta com o
 * PIN do controle dos pais, o cache e o historico se chamava iptv-player.
 * Explicitando o caminho, ele nao fica refem do package.json.
 */
const NOME_PASTA_DADOS = 'nox-player';

/** A pasta de antes — o nome que o Electron usou enquanto `name` dizia iptv-player. */
const PASTA_DADOS_ANTIGA = 'iptv-player';

/**
 * Copia a pasta antiga para a nova, uma vez so.
 *
 * Roda no primeiro boot apos a atualizacao (a instalacao fecha o app antes).
 * Se a pasta nova ainda nao existe e a antiga existe, copia TUDO:
 *
 * - `config.json` — o PIN do controle dos pais;
 * - `cache/` — playlist, EPG e capas (o app nao busca tudo de novo);
 * - `Local Storage/` + `Local State` — favoritos, historico e progresso; o
 *   leveldb do localStorage e cifrado com a chave que mora em `Local State`,
 *   por isso as duas pastas viajam juntas;
 * - o resto (Preferences, Network, ...) — estado do navegador.
 *
 * `server.log` e o `lockfile` ficam de fora: o log e diagnostico e o lock e
 * do processo que ja morreu.
 *
 * A pasta antiga NAO e apagada — fica como backup. Se algo falhar no meio da
 * copia, e so copia-la de volta.
 *
 * @param {string} nova caminho da pasta nova (a que vai receber a copia).
 * @returns {void}
 */
function migrarPastaAntiga(nova) {
  const antiga = path.join(app.getPath('appData'), PASTA_DADOS_ANTIGA);
  if (antiga === nova) return;
  if (!fs.existsSync(antiga) || fs.existsSync(nova)) return;

  const ignorar = new Set(['lockfile', 'server.log']);
  try {
    fs.cpSync(antiga, nova, {
      recursive: true,
      filter: (src) => !ignorar.has(path.relative(antiga, src).split(path.sep)[0]),
    });
  } catch {
    // Sem a copia o app comeca do zero (PIN novo, cache vazio); os dados
    // antigos continuam intactos na pasta de sempre. Nao travar o boot por
    // causa disso — e so copiar a pasta a mao.
  }
}

// Antes de qualquer janela e de qualquer tubo do servidor: a pasta de dados
// explicita e a migracao da pasta antiga. O PIN e o cache tem que estar no
// lugar certo antes do primeiro acesso. `setPath` da erro se a pasta nao
// existir, por isso o mkdirSync antes. Se qualquer coisa aqui falhar, o app
// continua com os caminhos padrao (que hoje jao apontam para nox-player por
// causa do `name` do package.json) e a migracao roda no proximo boot.
try {
  const userDataDir = path.join(app.getPath('appData'), NOME_PASTA_DADOS);
  migrarPastaAntiga(userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch {
  // caminho padrao + migracao tentada de novo na proxima abertura
}

// Aceleracao grafica mantida ligada: eliminou a tremidinha no video (o stream
// chega a 30fps sem quadros descartados; o problema era a composicao por
// software). Se o flicker na janela voltar em outra maquina, reativar:
// app.disableHardwareAcceleration();

const PORTA_PADRAO = 4300;
const PORTA_TENTATIVAS = 10;
const PORTA_EXPLICITA = Number(process.env.PORT) || 0;
const HOST = process.env.HOST || '127.0.0.1';
let porta = PORTA_EXPLICITA || PORTA_PADRAO;
/** Se a porta ja foi decidida (explicita ou primeira sonda de porta livre). */
let portaResolvida = Boolean(PORTA_EXPLICITA);

function baseUrl() {
  return `http://${HOST}:${porta}`;
}

function healthUrl() {
  return `${baseUrl()}/api/health`;
}
/** Tempo maximo de espera pelo servidor antes de desistir. */
const STARTUP_TIMEOUT_MS = 60_000;
/** Ultimas linhas de log guardadas para o dialogo de erro. */
const LOG_TAIL_LINES = 40;

let mainWindow = null;
let tray = null;
let server = null;
/** O boot terminou (o health respondeu). Antes disso, `exit` e falha de start. */
let serverPronto = false;
/** O app esta encerrando: nao tentar reiniciar o servidor. */
let encerrando = false;
/** Tentativas de reinicio usadas depois de uma queda. */
let tentativasRespawn = 0;
/** Ultimas linhas de saida do servidor (para o dialogo de erro). */
const logTail = [];
/** Coletor do log do servidor em execucao (para dar flush antes de trocar). */
let logColetor = null;

/**
 * Abre escondido na bandeja?
 *
 * O padrao e abrir a janela: o player e' um app de tela, entao quem o abre
 * quer ver a tela. Para quem prefere subir escondido (deixar o servidor no ar
 * e abrir pela bandeja quando quiser), existe a opcao: `--tray` na linha de
 * comando ou `NOX_START_HIDDEN=1` no ambiente.
 */
const START_HIDDEN = process.argv.indexOf('--tray') !== -1
  || process.env.NOX_START_HIDDEN === '1';

/**
 * Raiz dos arquivos do player (`server.js`, `lib/`, `public/`).
 *
 * Em desenvolvimento e a pasta do projeto. Empacotado, os arquivos vao para
 * `resources/app` (via `extraResources`): eles NAO podem ficar dentro do
 * `app.asar` porque o servidor roda como um Node puro
 * (`ELECTRON_RUN_AS_NODE`), e nesse modo o Electron nao aplica o patch de
 * leitura do asar — o `require`/`import` nao encontraria os arquivos.
 *
 * @returns {string}
 */
function playerRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'app')
    : path.resolve(__dirname, '..');
}

/** Caminho dentro da pasta de dados do usuario (cache, PIN, log). */
function userFile(...parts) {
  return path.join(app.getPath('userData'), ...parts);
}

function keepLog(chunk, stream) {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (!line) continue;
    logTail.push(`[${stream}] ${line}`);
    if (logTail.length > LOG_TAIL_LINES) logTail.shift();
  }
}

/**
 * Espera o `/api/health` do servidor responder.
 *
 * A sonda nao leva o token de sessao, entao depois da exigencia de token em
 * `/api/*` a resposta normal e' 401 — que tambem prova que o servidor subiu e
 * esta atendendo. 200 (caso o gate mude) e 401 contam como pronto; qualquer
 * outra coisa (porta ainda fechando, outro servico na porta) continua tentando.
 */
function waitForServer(timeoutMs = STARTUP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const request = http.get(healthUrl(), (response) => {
        response.resume();
        if (response.statusCode === 200 || response.statusCode === 401) resolve();
        else retry();
      });
      request.on('error', retry);
      request.setTimeout(2000, () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() > deadline) {
        reject(new Error(`O servidor local nao respondeu em ${baseUrl()}.`));
        return;
      }
      setTimeout(attempt, 350);
    };
    attempt();
  });
}

/**
 * Sobe o servidor local.
 *
 * O cache e o PIN do controle dos pais vao para a pasta do usuario: a pasta
 * de instalacao pode ser somente-leitura (e o cache da playlist chega a
 * centenas de MB).
 *
 * @returns {Promise<void>}
 */
async function startServer() {
  const root = playerRoot();
  const entry = path.join(root, 'server.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`Nao encontrei o servidor em ${entry}.`);
  }

  if (!portaResolvida) {
    // 4300 costuma estar ocupada por outro programa (ou pela instancia
    // anterior ainda soltando o socket): sonda 4300..4309 antes de subir.
    porta = await escolherPortaLivre(HOST, PORTA_PADRAO, PORTA_TENTATIVAS);
    portaResolvida = true;
  }

  fs.mkdirSync(userFile('cache'), { recursive: true });

  const env = {
    ...process.env,
    // O binario do Electron vira um Node comum: nao ha outra dependencia.
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(porta),
    HOST,
    NOX_CACHE_DIR: userFile('cache'),
    NOX_CONFIG: userFile('config.json'),
  };
  // No app instalado o provedor e' o do usuario; a playlist de demonstracao
  // nao precisa ficar exposta.
  if (app.isPackaged) env.NOX_DEMO = '0';

  server = spawn(process.execPath, [entry], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // O log do filho (stdout+stderr) e' redigido antes de ir para o arquivo e
  // rotaciona ao passar de ~5 MB. O coletor tambem guarda as ultimas linhas
  // na memoria para o dialogo de erro.
  const coletor = criarColetorLog(userFile('server.log'));
  logColetor = coletor;
  server.stdout.on('data', (chunk) => {
    keepLog(chunk, 'out');
    coletor.write(chunk);
  });
  server.stderr.on('data', (chunk) => {
    keepLog(chunk, 'err');
    coletor.write(chunk);
  });

  let settled = false;
  return new Promise((resolve, reject) => {
    const done = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    server.on('error', (err) => done(new Error(`Falha ao iniciar o servidor: ${err.message}`)));
    server.on('exit', (code) => {
      coletor.end();
      if (logColetor === coletor) logColetor = null;
      // Queda DURANTE o boot: e' falha de start (porta ocupada, EADDRINUSE).
      // Queda DEPOIS: o parser pode ter estourado a memoria do servidor, ou
      // o processo foi morto por algo externo. Nesse caso o app precisa
      // reagir em vez de deixar a janela apontando para uma porta morta.
      if (!serverPronto) {
        done(new Error(`O servidor local encerrou sozinho (codigo ${code}).`));
        return;
      }
      serverPronto = false;
      tratarQuedaServidor(code);
    });

    waitForServer()
      .then(() => {
        serverPronto = true;
        tentativasRespawn = 0;
        done();
      })
      .catch((error) => done(error));
  });
}

/**
 * O servidor filho morreu depois que o app ja' estava funcionando.
 *
 * Sem isto, a janela continuava aberta apontando para uma porta sem ninguem
 * escutando: o catalogo sumia, o video parava e o usuario so via uma tela
 * vazia, sem saber o que fazer. Agora o servidor e recolocado no ar e a tela
 * e' recarregada — e se nem isso funcionar, o usuario recebe o motivo.
 */
function tratarQuedaServidor(codigo) {
  if (encerrando) return;
  const linha = `[app] o servidor local encerrou (codigo ${codigo}); recolocando no ar\n`;
  keepLog(Buffer.from(linha), 'err');
  // Tambem no arquivo: e' o log que o usuario ve quando algo da errado, e uma
  // queda do servidor e' justamente o caso de precisar deixar rastro la'.
  // O helper redige credenciais e rotaciona o arquivo.
  anexarLog(userFile('server.log'), `\n${linha}`);

  // Respawn automatico: o servidor e um processo Node simples, subir de novo
  // custa poucos segundos e devolve o app sem o usuario fazer nada.
  void recolocarServidor();
}

/**
 * Sobe o servidor novamente e recarrega a janela quando ele responder.
 *
 * Sao tres tentativas com espera crescente: se a porta ainda estiver presa pelo
 * processo antigo (o Windows demora a soltar o socket), insistir nao ajuda.
 */
async function recolocarServidor() {
  while (tentativasRespawn < 3) {
    tentativasRespawn += 1;
    await new Promise((resolve) => setTimeout(resolve, 1500 * tentativasRespawn));
    if (encerrando) return;
    try {
      await startServer();
      if (encerrando) return;
      serverPronto = true;
      tentativasRespawn = 0;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      return;
    } catch (err) {
      console.error('[app] falha ao recolocar o servidor no ar:', err && err.message);
    }
  }

  dialog.showErrorBox(
    'Nox Player',
    'O servidor do player parou e nao foi possivel recoloca-lo no ar.\n\n'
    + 'Feche o Nox Player e abra novamente. Se repetir, veja o log em:\n'
    + `${userFile('server.log')}`,
  );
}

function stopServer() {
  // Encerramento de proposito: o respawn nao deve reagir a esta saida.
  encerrando = true;
  if (logColetor) {
    logColetor.end();
    logColetor = null;
  }
  if (server && server.exitCode === null && !server.killed) {
    try {
      server.kill();
    } catch { /* processo ja encerrado */ }
  }
  server = null;
}

/**
 * Icone da janela.
 *
 * Tem de ser QUADRADO e multi-tamanho: o `nox.png` e o wordmark horizontal
 * (874x291), que o Windows nao consegue reduzir para 16x16 — aparece
 * quebrado na barra de titulo. O `nox.ico` (16 a 256 px, gerado a partir da
 * logo quadrada) e o que serve.
 *
 * @returns {string|undefined}
 */
function windowIcon() {
  if (process.platform !== 'win32') return undefined;
  const base = path.join(playerRoot(), 'public', 'img');
  const ico = path.join(base, 'nox.ico');
  if (fs.existsSync(ico)) return ico;
  const quadrada = path.join(base, 'favicon.png');
  return fs.existsSync(quadrada) ? quadrada : undefined;
}

function buildMenu() {
  const ver = [
    { label: 'Recarregar', accelerator: 'F5', click: () => mainWindow && mainWindow.reload() },
    { label: 'Minimizar para a bandeja', click: () => hideWindow() },
  ];
  // DevTools so' em desenvolvimento: no app empacotado o menu/atalho F12
  // some e o webPreferences tambem desliga o DevTools.
  if (!app.isPackaged) {
    ver.push({
      label: 'Ferramentas do desenvolvedor',
      accelerator: 'F12',
      click: () => mainWindow && mainWindow.webContents.toggleDevTools(),
    });
  }
  ver.push(
    { type: 'separator' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { role: 'resetZoom' },
  );
  const template = [
    {
      label: 'Arquivo',
      submenu: [
        { label: 'Sair', accelerator: 'Alt+F4', click: () => sair() },
      ],
    },
    {
      label: 'Ver',
      submenu: ver,
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Icone da bandeja do sistema (a logo quadrada, no tamanho da bandeja). */
function trayIcon() {
  const png = path.join(playerRoot(), 'public', 'img', 'favicon.png');
  if (!fs.existsSync(png)) return null;
  return nativeImage.createFromPath(png).resize({ width: 16, height: 16 });
}

function createTray() {
  if (tray) return;
  const icon = trayIcon();
  if (!icon) return;
  tray = new Tray(icon);
  tray.setToolTip('Nox Player');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o Nox Player', click: () => showWindow() },
    { type: 'separator' },
    { label: 'Sair', click: () => sair() },
  ]));
  // Clique simples (botao esquerdo) abre a janela.
  tray.on('click', () => showWindow());
}

/** Mostra a janela (cria se necessario). */
function showWindow() {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Esconde a janela: o servidor continua rodando. */
function hideWindow() {
  if (mainWindow) mainWindow.hide();
}

/** Aviso unico de que o app subiu em segundo plano. */
function avisarNaBandeja() {
  if (!tray || typeof tray.displayBalloon !== 'function') return;
  tray.displayBalloon({
    title: 'Nox Player esta rodando em segundo plano',
    content: 'Clique no icone da bandeja para abrir o player.',
  });
}

/** Encerra o app de verdade (menu da bandeja ou Arquivo -> Sair). */
function sair() {
  app.quit();
}

/**
 * Auto-update pelo GitHub Releases.
 *
 * Como funciona: o app pergunta ao release mais recente do repositorio
 * (`latest.yml`, alguns KB) se existe versao mais nova que a dele. Se houver,
 * baixa o instalador em segundo plano, confere o hash e avisa o usuario —
 * clicar no aviso instala e reabre o app. Nada de baixar instalador na mao.
 *
 * Detalhes que importam:
 *  - a verificacao e' silenciosa: falha de rede, repo fora do ar ou versao
 *    ainda nao publicada SO NAO ATUALIZAM. O app continua funcionando igual
 *    (atualizacao e' um extra, nunca uma dependencia);
 *  - `autoInstallOnAppQuit` deixa a instalacao para a proxima saida, sem
 *    interromper quem esta assistindo;
 *  - no app de DESENVOLVIMENTO (sem instalador) nao ha o que atualizar: a
 *    verificacao e' pulada, senao ela erraria a cada boot.
 */
/**
 * Registra o que o auto-updater faz.
 *
 * O `console` do processo principal nao vai a lugar nenhum num app empacotado:
 * sem isto, uma atualizacao que simplesmente nao acontece fica impossivel de
 * diagnosticar. A linha vai no mesmo server.log do servidor (e' o log que o
 * usuario sabe olhar).
 */
function logAutoUpdate(nivel, mensagem) {
  const linha = `[auto-update:${nivel}] ${String(mensagem).replace(/\n+/g, ' ')}\n`;
  anexarLog(userFile('server.log'), linha);
  if (nivel === 'error') console.error(linha.trim());
}

function ligarAutoUpdate() {
  const emDev = !app.isPackaged;
  if (emDev) return;

  // Requerido aqui (e nao no topo do arquivo) porque o modulo toca em APIs
  // do app que so existem depois do `whenReady`.
  const { autoUpdater } = require('electron-updater');

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (m) => logAutoUpdate('info', m),
    warn: (m) => logAutoUpdate('warn', m),
    error: (m) => logAutoUpdate('error', m),
    debug: () => {},
  };

  autoUpdater.on('error', (err) => {
    // Esperado e inofensivo: sem internet, ou release ainda nao publicada.
    logAutoUpdate('error', `nao foi possivel verificar: ${err && err.message}`);
  });

  autoUpdater.on('update-available', (info) => {
    logAutoUpdate('info', `versao ${info.version} disponivel; baixando...`);
  });

  autoUpdater.on('update-downloaded', (info) => {
    logAutoUpdate('info', `versao ${info.version} baixada; instala ao sair.`);
    // O aviso nativo do Windows: clicar instala e reabre o app.
    const { Notification } = require('electron');
    if (Notification.isSupported) {
      const aviso = new Notification({
        title: 'Nox Player atualizado',
        body: `A versão ${info.version} está pronta. Clique para instalar e reabrir.`,
      });
      aviso.on('click', () => autoUpdater.quitAndInstall());
      aviso.show();
    }
  });

  // Nao disputa banda com a playlist/EPG no boot: espera a interface estar de
  // pe e so' ai' pergunta ao GitHub. Usa `checkForUpdates` (e nao o
  // `checkForUpdatesAndNotify`): este ultimo dispara o proprio aviso EMBUTIDO
  // EM INGLES ("A new update is ready to install") quando o download termina,
  // duplicando o aviso nativo em portugues do `update-downloaded` acima.
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => { /* sem rede: ignora */ });
  }, 8000);
}

function createWindow() {
mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#09090d',
    title: 'Nox Player',
    icon: windowIcon(),
    autoHideMenuBar: true,
    // A barra de titulo nativa do Windows vem na cor do sistema (clara), que
    // destoa do app. Escondendo-a, os botoes (minimizar/maximizar/fechar)
    // passam a flutuar sobre a pagina e a faixa fica com a cor que a gente
    // escolher — a mesma do fundo do app.
    //
    // `titleBarOverlay` so vale no Windows 11; no Windows 10 a faixa some do
    // mesmo jeito e os botoes flutuam sobre o fundo escuro, apenas com o
    // desenho padrao do sistema.
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#09090d',
      symbolColor: '#f5f3fa',
      // A altura da faixa e' a altura dos BOTOES: cada um tem ~46 px de
      // largura, entao com 46 px eles ficam QUADRADOS (antes, com 62 px,
      // eram mais altos que largos). O icone vem centrado nessa altura, o que
      // tambem deixa os botoes mais proximos da linha do cabecalho do app.
      height: 46,
    },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Explícito: nada de conteudo remoto nao seguro; o renderer roda na
      // sandbox padrao do Electron.
      webSecurity: true,
      allowRunningInsecureContent: false,
      sandbox: true,
      // Inspecao do renderer fica para o modo de desenvolvimento.
      devTools: !app.isPackaged,
      // Player de video nao pode pausar quando a janela perde o foco.
      backgroundThrottling: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(baseUrl());

  // Avisa a pagina que ela vive dentro de uma janela com a barra de titulo
  // escondida: o CSS abre o espaco dos botoes (para nao cobrirem o cabecalho)
  // e transforma a faixa vazia em regiao de arrastar. Sem esse aviso a versao
  // web (Vercel) nao ganharia esse tratamento.
  mainWindow.webContents.on('did-finish-load', () => {
    // Marca a pagina como "app de mesa" (o CSS reserva a faixa dos botoes) e
    // entrega a versao do app — ela vem daqui porque so' o processo principal
    // sabe a versao real do executavel. No navegador (Vercel) a tela simply
    // nao mostra o numero, ja que nao ha build para reportar.
    const versao = app.getVersion();
    mainWindow.webContents.executeJavaScript(
      `document.body.classList.add("nox-desktop");`
      + `window.__noxVersao = ${JSON.stringify(versao)};`
      // A pagina pode ja' ter chamado a funcao antes de a versao existir.
      + `if (window.iptv) window.iptv.renderVersao?.();`,
      // O usuario pode fechar a janela antes de a pagina terminar de carregar:
      // executeJavaScript nessa hora rejeita, e nao ha nada a fazer.
    ).catch(() => {});
  });

  // A janela so navega para a propria origem do app (o servidor local).
  // Qualquer outra navegacao (link numa pagina de erro, redirecionamento
  // inesperado do provedor via EPG, etc.) e cancelada.
  const origemDoApp = new URL(baseUrl()).origin;
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin !== origemDoApp) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });

  // Link externo abre no navegador de verdade, nao dentro do app -- mas
  // somente http/https: file:, smb:, javascript: etc. ficam de fora.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const destino = new URL(url);
      if (destino.protocol === 'http:' || destino.protocol === 'https:') {
        shell.openExternal(destino.toString());
      }
    } catch { /* URL invalida: ignora */ }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  ligarAutoUpdate();

  // Padrao: subir escondido, sem roubar o foco de quem esta usando o PC.
  if (START_HIDDEN) {
    mainWindow.hide();
    avisarNaBandeja();
  }
}

// Uma instancia so: duas janelas brigariam pela porta 4300 e pelo cache.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) {
      createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // Antes de qualquer janela: o nome que o Windows mostra. Sem isto, o
  // Electron cairia no campo "name" do package.json (agora "nox-player") em
  // tudo que e do sistema — notificacoes, Gerenciador de Tarefas, nome do
  // processo. A pasta de dados ja esta resolvida (e migrada) la em cima.
  app.setName("Nox Player");

  app.whenReady().then(async () => {
    // Identidade da barra de tarefas/notificacoes no Windows: usa o mesmo
    // AppUserModelID do atalho instalado. Se o usuario fixou o app e uma
    // atualizacao manteve um atalho antigo (com outro ID), adotar o ID do
    // atalho evita que o pin perca o vinculo com a janela/icone.
    try {
      let aumid = APP_USER_MODEL_ID;
      if (process.platform === 'win32' && app.isPackaged) {
        const caminhos = caminhosAtalhosApp({
          appData: app.getPath('appData'),
          userProfile: app.getPath('home'),
          shortcutName: 'Nox Player',
        });
        const atalhos = [];
        for (const chave of ['pinned', 'startMenu', 'desktop']) {
          try {
            if (fs.existsSync(caminhos[chave])) {
              atalhos.push(shell.readShortcutLink(caminhos[chave]));
            }
          } catch { /* atalho ausente ou ilegivel: tenta o proximo */ }
        }
        aumid = escolherAppUserModelId(APP_USER_MODEL_ID, atalhos);
      }
      app.setAppUserModelId(aumid);
    } catch {
      app.setAppUserModelId(APP_USER_MODEL_ID);
    }

    buildMenu();
    createTray();
    try {
      await startServer();
    } catch (error) {
      dialog.showErrorBox(
        'Nox Player nao conseguiu iniciar o servidor local',
        `${error.message}\n\n${logTail.join('\n')}`,
      );
      app.quit();
      return;
    }
    createWindow();
    app.on('activate', () => showWindow());
  });

  app.on('window-all-closed', () => {
    // O "X" encerra o app de verdade (inclusive o servidor filho).
    app.quit();
  });

  app.on('before-quit', stopServer);
}