'use strict';

/**
 * Utilitarios do processo principal do Electron.
 *
 * Ficam num modulo separado (sem depender de `electron`) para poderem ser
 * testados com `node --test`: escolha de porta livre, rotacao do server.log e
 * redacao de credenciais/URLs antes de qualquer linha ir para o disco.
 */

const fs = require('node:fs');
const net = require('node:net');

/** Tamanho maximo do server.log antes de rotacionar para server.log.1. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Chaves de query string cujo valor nunca deve aparecer no log. */
const CAMPOS_SENSIVEIS = 'username|user|password|pass|token|api_?key|auth|secret|pin|key';
const RE_QUERY_SENSIVEL = new RegExp(`[?&](?:${CAMPOS_SENSIVEIS})=`, 'i');
const RE_QUERY_PLAIN = new RegExp(`([?&](?:${CAMPOS_SENSIVEIS})=)[^&\\s"'<>]+`, 'gi');
const RE_QUERY_ENCODED = new RegExp(
  `(%3[Ff]|%26)((?:${CAMPOS_SENSIVEIS}))(%3[Dd])(.*?)(?=(?:%26|&|#|%23|\\s|$))`,
  'gi',
);
const RE_URL = /https?:\/\/[^\s"'<>`]+/gi;
const RE_XTREAM_PATH = /^\/(live|movie|series|timeshift)\/([^/]+)\/([^/]+)\//i;
const RE_XTREAM_PATH_ENCODED = /(%2F(?:live|movie|series|timeshift)%2F)[^%/\s"'<>]+(%2F)[^%/\s"'<>]+(%2F)/gi;
const RE_USERINFO_ENCODED = /(https?%3A%2F%2F)[^/\s"'<>%]+(?:%3A[^/\s"'<>%]*)?%40/gi;

/**
 * Sanitiza uma URL antes de ela ir para o log: remove usuario/senha, troca o
 * valor de parametros sensiveis por `***` e mascara o par usuario/senha que
 * o Xtream coloca no caminho (`/live/<user>/<pass>/<id>`).
 *
 * @param {string} valor URL absoluta
 * @returns {string} URL sanitizada (ou o proprio texto se nao for URL valida)
 */
function redigirUrl(valor) {
  try {
    const url = new URL(valor);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    const params = new URLSearchParams();
    for (const [chave, valor] of url.searchParams) {
      params.append(chave, RE_QUERY_SENSIVEL.test(`?${chave}=`) ? '***' : valor);
    }
    url.search = params.toString();
    url.pathname = url.pathname.replace(RE_XTREAM_PATH, '/$1/***/***/');
    return url.toString();
  } catch {
    return valor;
  }
}

/**
 * Redige credenciais de URLs/query strings de um texto livre de log.
 *
 * Cobre URLs em texto normal, URLs percent-encoding dentro de query
 * (`/api/proxy?url=http%3A%2F%2F...`) e o formato do Xtream. Texto sem
 * credenciais passa intacto para o diagnostico continuar util.
 *
 * @param {string} texto
 * @returns {string}
 */
function redigirLog(texto) {
  let saida = String(texto == null ? '' : texto);
  saida = saida.replace(RE_URL, (match) => redigirUrl(match));
  saida = saida.replace(RE_QUERY_PLAIN, '$1***');
  saida = saida.replace(RE_QUERY_ENCODED, '$1$2$3***');
  saida = saida.replace(
    RE_XTREAM_PATH_ENCODED,
    (_m, a, b, c) => `${a}***${b}***${c}`,
  );
  saida = saida.replace(RE_USERINFO_ENCODED, '$1***%40');
  return saida;
}

/**
 * Se o log passou do teto, guarda o arquivo atual como `<log>.1` e deixa o
 * caminho livre para o proximo. Falhas sao silenciosas: o app nao pode cair
 * por causa do log.
 *
 * @param {string} logPath
 * @param {number} [maxBytes]
 * @returns {boolean} true se rotacionou
 */
function rotacionarLog(logPath, maxBytes = MAX_LOG_BYTES) {
  let tamanho;
  try {
    tamanho = fs.statSync(logPath).size;
  } catch {
    return false;
  }
  if (tamanho < maxBytes) return false;
  const backup = `${logPath}.1`;
  try {
    fs.rmSync(backup, { force: true });
  } catch { /* sera sobrescrito pelo rename/truncate */ }
  try {
    fs.renameSync(logPath, backup);
    return true;
  } catch {
    try {
      fs.truncateSync(logPath, 0);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Anexa texto ja redigido ao log, rotacionando antes se preciso.
 *
 * @param {string} logPath
 * @param {string} texto
 * @param {number} [maxBytes]
 * @returns {boolean} true se gravou
 */
function anexarLog(logPath, texto, maxBytes = MAX_LOG_BYTES) {
  if (!texto) return false;
  try {
    rotacionarLog(logPath, maxBytes);
    fs.appendFileSync(logPath, redigirLog(texto));
    return true;
  } catch {
    return false;
  }
}

/**
 * Coletor de stdout/stderr do servidor filho para o arquivo de log.
 *
 * Junta pedacos por linha (uma URL pode chegar partida entre dois chunks),
 * redige cada linha e anexa com rotacao. Sem isso o `pipe` cru gravava as
 * credenciais da playlist no disco.
 *
 * @param {string} logPath
 * @param {number} [maxBytes]
 * @returns {{ write: (chunk: Buffer|string) => void, end: () => void }}
 */
function criarColetorLog(logPath, maxBytes = MAX_LOG_BYTES) {
  let pendente = '';
  const MAX_PENDENTE = 64 * 1024;

  const emitir = (linha) => {
    if (!linha) return;
    anexarLog(logPath, `${linha}\n`, maxBytes);
  };

  return {
    write(chunk) {
      pendente += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      const partes = pendente.split(/\r?\n/);
      pendente = partes.pop() || '';
      for (const linha of partes) emitir(linha);
      if (pendente.length > MAX_PENDENTE) {
        emitir(pendente);
        pendente = '';
      }
    },
    end() {
      if (pendente) emitir(pendente);
      pendente = '';
    },
  };
}

/**
 * Testa se uma porta TCP esta livre para bind no host informado.
 *
 * @param {string} host
 * @param {number} porta
 * @returns {Promise<boolean>}
 */
function portaLivre(host, porta) {
  return new Promise((resolve) => {
    const sonda = net.createServer();
    sonda.unref();
    sonda.once('error', () => resolve(false));
    sonda.listen({ port: porta, host, exclusive: true }, () => {
      sonda.close(() => resolve(true));
    });
  });
}

/**
 * Primeira porta livre a partir de `portaInicial` (4300..4309 por padrao).
 *
 * A porta fixa 4300 derrubava o app quando outro programa (ou uma instancia
 * antiga ainda fechando o socket) estava usando o mesmo numero.
 *
 * @param {string} host
 * @param {number} [portaInicial]
 * @param {number} [tentativas]
 * @returns {Promise<number>}
 */
async function escolherPortaLivre(host, portaInicial = 4300, tentativas = 10) {
  for (let i = 0; i < tentativas; i += 1) {
    const porta = portaInicial + i;
    if (await portaLivre(host, porta)) return porta;
  }
  const ultima = portaInicial + tentativas - 1;
  throw new Error(`Nenhuma porta livre entre ${portaInicial} e ${ultima} em ${host}.`);
}

module.exports = {
  MAX_LOG_BYTES,
  redigirUrl,
  redigirLog,
  rotacionarLog,
  anexarLog,
  criarColetorLog,
  portaLivre,
  escolherPortaLivre,
};
