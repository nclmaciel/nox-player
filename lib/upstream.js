/**
 * Cliente HTTP do upstream.
 *
 * Por que nao usar `fetch` (undici)? No Node 24 o undici estoura um
 * AssertionError (`assert(!this.paused)` em Parser.finish) quando o body de
 * uma resposta e cancelado no meio do stream — exatamente o que acontece
 * quando o usuario troca de canal e o proxy solta a conexao. Esse assert
 * derrubava o servidor inteiro. O cliente nativo (node:http) nao tem esse
 * problema e ainda da controle total sobre redirects, Range e streaming.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Erro padrao de cancelamento (compativel com AbortController). */
export function createAbortError() {
  const err = new Error('Download cancelado.');
  err.name = 'AbortError';
  return err;
}

// Alguns provedores recusam QUALQUER User-Agent de navegador: eles
// respondem 404 a um pedido que parece vir de um Chrome, mas atendem
// quando o cliente nao se identifica (ou se identifica como curl/python).
// Sem isso, os canais do provedor nao tocam: o proxy so' ouve "404" e o
// player fica parado. Quando o provedor recusa assim, o pedido e' refeito
// sem o User-Agent — e' o jeito que ele atende.
const UA_RETRY_STATUS = new Set([403, 404]);

// Faixas bloqueadas por padrao (fail closed). O proxy busca o que o usuario
// pedir: sem este filtro, uma playlist (ou um canal) apontando para o router,
// um NAS ou os metadados da nuvem faria o servidor vazar a resposta para
// qualquer site aberto no navegador. Somente a playlist de demonstracao
// (veja isLocalDemoTarget) e os enderecos publicos passam.
const BLOCKED_HOSTS = new Set(['100.100.100.200', 'fd00:ec2::254', 'metadata.google.internal']);

// Faixas IPv4 proibidas: nao roteaveis, privadas (RFC1918), CGN, loopback,
// link-local, benchmarking, multicast e reservadas.
const IPV4_BLOCKED = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8
  [0x0a000000, 0x0affffff], // 10.0.0.0/8
  [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGN — inclui metadados de nuvens)
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local, metadados)
  [0xac100000, 0xac1fffff], // 172.16.0.0/12
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24
  [0xc0000200, 0xc00002ff], // 192.0.2.0/24 (documentacao)
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 (benchmark)
  [0xc6336400, 0xc63364ff], // 198.51.100.0/24 (documentacao)
  [0xcb007100, 0xcb0071ff], // 203.0.113.0/24 (documentacao)
  [0xe0000000, 0xefffffff], // 224.0.0.0/4 (multicast)
  [0xf0000000, 0xffffffff], // 240.0.0.0/4 (reservado)
];

/** Converte "a.b.c.d" em uint32, ou null quando nao e um IPv4 valido. */
function parseIpv4(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    acc = acc * 256 + n;
  }
  return acc >>> 0;
}

/** Testa um IPv4 (uint32) contra as faixas bloqueadas. */
function ipv4Blocked(n) {
  return IPV4_BLOCKED.some(([lo, hi]) => n >= lo && n <= hi);
}

/**
 * Divide um IPv6 (sem colchetes) em 8 hextetos, ou null quando invalido.
 * Aceita a forma comprimida ("::"), a forma com IPv4 embutido (::ffff:1.2.3.4)
 * e sufixo de zona ("%eth0"), que e descartado.
 */
function parseIpv6(value) {
  let v6 = String(value);
  const zoneIdx = v6.indexOf('%');
  if (zoneIdx !== -1) v6 = v6.slice(0, zoneIdx);
  if (!v6.includes(':')) return null;
  // IPv4 embutido no fim ("::ffff:1.2.3.4"): vira dois hextetos.
  if (v6.includes('.')) {
    const lastColon = v6.lastIndexOf(':');
    const v4 = parseIpv4(v6.slice(lastColon + 1));
    if (v4 === null) return null;
    v6 = `${v6.slice(0, lastColon)}:${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = v6.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  if (halves.length === 1) {
    if (left.length !== 8) return null;
  }
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  // "::" precisa comprimir pelo menos um grupo (senao nao ha o que expandir).
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  const parts = [...left, ...new Array(fill).fill('0'), ...right];
  const hextets = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

// Quem precisar buscar stream de uma rede interna (NAS, camera, servidor de
// teste) pode desativar o filtro com ALLOW_PRIVATE_TARGETS=1.
// Lido a cada checagem (e nao na importacao) para os testes poderem alternar.
function allowPrivateTargets() {
  return /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE_TARGETS || '');
}

/**
 * Verdadeiro para destinos que o proprio servidor expõe de proposito:
 * a playlist de demonstracao (`/demo/*`) e o EPG dela, servidos pelo
 * proprio processo em 127.0.0.1. Nada alem disso no loopback passa.
 */
export function isLocalDemoTarget(url) {
  try {
    const u = new URL(url);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
      && port === String(Number(process.env.PORT || 4300))
      && u.pathname.startsWith('/demo/');
  } catch {
    return false;
  }
}

/** Verdadeiro quando o endereco e privado/reservado e nao pode ser buscado. */
export function isBlockedAddress(address) {
  if (!address || allowPrivateTargets()) return false;
  const value = String(address).toLowerCase();
  const stripped = value.replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTS.has(value) || BLOCKED_HOSTS.has(stripped)) return true;
  const ipv4 = parseIpv4(stripped);
  if (ipv4 !== null) return ipv4Blocked(ipv4);
  // Nome DNS: quem resolve e quem conecta e' o SO; o socket check reaplica
  // este filtro no IP real. Barrar pelo nome quebraria qualquer site.
  if (!stripped.includes(':')) return false;
  const v6 = parseIpv6(stripped);
  // Parece IPv6 mas nao parseia: fecha.
  if (!v6) return true;
  const [a, b, c, d, e, f, g, h] = v6;
  // ::a.b.c.d (compativel) e ::ffff:a.b.c.d (mapeado): o destino real e um
  // IPv4, julgado aqui pela mesma tabela (0.0.0.0/8 pega "::" e "::1").
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0 || f === 0xffff)) {
    return ipv4Blocked((g * 0x10000 + h) >>> 0);
  }
  const head = v6[0];
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA, inclui metadados)
  if ((head & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  return false;
}

/**
 * Abre uma conexao e devolve { req, res } sem seguir redirect.
 *
 * @param {URL} target destino
 * @param {object} [headers] headers extras
 * @param {string} [method] metodo HTTP
 * @param {number} [timeoutMs] tempo maximo
 * @param {{semUa?: boolean, familia?: 4|6}} [options] `semUa` omite o
 *   User-Agent; `familia` forca IPv4/IPv6 no hostname (ignorado em IP literal)
 */
export function openUpstream(target, headers = {}, method = 'GET', timeoutMs = 90_000, options = {}) {
  const url = target instanceof URL ? target : new URL(target);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error('Protocolo nao suportado (somente http/https).'));
  }
  if (isBlockedAddress(url.hostname) && !isLocalDemoTarget(url)) {
    return Promise.reject(new Error('Destino bloqueado (endereco nao publico).'));
  }
  const demoTarget = isLocalDemoTarget(url);
  // O `family` so' vale para nomes: o redirect do provedor costuma apontar
  // para um IP literal (a familia do literal e' a propria).
  const familia = options.familia && !net.isIP(url.hostname) ? options.familia : undefined;
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        family: familia,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          // Sem o User-Agent o provedor atende; com ele, alguns recusam.
          ...(options.semUa ? {} : { 'User-Agent': UA }),
          Accept: '*/*',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
          // Stream de video nao deve ser comprimido.
          'Accept-Encoding': 'identity',
          Host: url.host,
          ...headers,
        },
      },
      (res) => resolve({ req, res }),
    );
    req.on('error', reject);
    // O filtro de SSRF olha o IP real: um hostname pode resolver para
    // 169.254.169.254 mesmo sem "parecer" um endereco interno.
    req.on('socket', (socket) => {
      const check = () => {
        // A demo roda no mesmo processo (127.0.0.1:<porta>/demo/...): e o
        // unico alvo de loopback que o proxy alcanca.
        if (demoTarget) return;
        if (isBlockedAddress(socket.remoteAddress)) {
          req.destroy(new Error('Destino bloqueado (endereco nao publico).'));
        }
      };
      // Socket novo: ainda vai conectar (listener de uso unico). Socket
      // reaproveitado pelo keep-alive: ja esta conectado e nunca emite
      // 'connect' de novo — sem esta checagem, cada requisicao deixava um
      // listener pendurado no socket (vazamento de listeners).
      if (socket.connecting) socket.once('connect', check);
      else check();
    });
    // Cancelamento externo (o app abortou o download: playlist trocada,
    // cache limpo, tela fechada). Sem isto, o download de 90 MB continuava
    // rodando mesmo depois de ninguem mais querer o resultado.
    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(createAbortError());
        return;
      }
      options.signal.addEventListener('abort', () => {
        req.destroy(createAbortError());
      }, { once: true });
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('tempo de resposta esgotado'));
    });
    req.end();
  });
}

/**
 * Segue redirects manualmente e devolve a resposta final.
 *
 * Se o provedor recusar o User-Agent de navegador (403/404), o pedido
 * inteiro e' refeito sem o User-Agent: alguns provedores so' atendem
 * clientes que nao se identificam como navegador.
 *
 * @param {URL|string} target destino
 * @param {object} [headers] headers extras
 * @param {string} [method] metodo HTTP
 * @param {number} [timeoutMs] tempo maximo
 * @param {{semUa?: boolean, retrySemUa?: boolean, signal?: AbortSignal, familia?: 4|6}} [options]
 */
export async function fetchUpstream(target, headers = {}, method = 'GET', timeoutMs = 90_000, options = {}) {
  const inicial = target instanceof URL ? target : new URL(target);
  const { semUa = false, retrySemUa = true, signal, familia } = options;
  let url = inicial;
  for (let hop = 0; hop < 6; hop += 1) {
    const { req, res } = await openUpstream(url, headers, method, timeoutMs, { semUa, signal, familia });
    const status = res.statusCode || 0;
    const location = res.headers.location;
    if (REDIRECTS.has(status) && location) {
      res.resume();
      req.destroy();
      let proximo;
      try {
        proximo = new URL(location, url);
      } catch {
        throw new Error('Redirect para destino invalido.');
      }
      // Redirect nao pode trocar de protocolo (file:, gopher:, data:...) nem
      // virar loop infinito: cada salto passa pelas mesmas validacoes do
      // openUpstream (protocolo + faixa de endereco).
      if (proximo.protocol !== 'http:' && proximo.protocol !== 'https:') {
        throw new Error('Redirect para protocolo nao suportado.');
      }
      url = proximo;
      continue;
    }
    // O provedor recusou o User-Agent: repete do comeco, sem ele.
    if (retrySemUa && !semUa && UA_RETRY_STATUS.has(status)) {
      res.resume();
      req.destroy();
      return fetchUpstream(inicial, headers, method, timeoutMs, { ...options, semUa: true, retrySemUa: false });
    }
    return { req, res, url: url.toString() };
  }
  throw new Error('Excesso de redirecionamentos');
}

/** Le o body inteiro como texto, com limite de tamanho e de tempo. */
export function readText(res, maxBytes = 40 * 1024 * 1024, maxDurationMs = 5 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => {
      res.destroy();
      reject(new Error('Tempo total esgotado no download.'));
    }, maxDurationMs);
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        clearTimeout(timer);
        res.destroy();
        reject(new Error('Arquivo muito grande'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
    res.on('error', (err) => { clearTimeout(timer); reject(err); });
    res.on('aborted', () => { clearTimeout(timer); reject(new Error('Conexao interrompida pelo provedor')); });
  });
}

/**
 * Busca um JSON com o cliente nativo.
 *
 * Nao usa `fetch` (undici) de proposito: no Node 24, abortar o corpo no meio
 * do stream estoura um AssertionError que derruba o processo (veja o
 * comentario do topo do arquivo). Com o `res.json()` do undici, um timeout
 * no meio da leitura deixa a promessa pendurada para sempre — o pedido do
 * navegador nunca mais responde, e o painel fica girando sem explicacao.
 */
export async function fetchJson(target, headers = {}, timeoutMs = 20_000) {
  const { req, res } = await fetchUpstream(target, headers, 'GET', timeoutMs);
  if (res.statusCode >= 400) {
    req.destroy();
    const err = new Error(`O provedor respondeu HTTP ${res.statusCode}`);
    // O status separa "falha passageira" (5xx, timeout) de "definitiva"
    // (senha errada, 404): so a primeira vale a pena repetir.
    err.status = res.statusCode;
    throw err;
  }
  const text = await readText(res, 16 * 1024 * 1024);
  req.destroy();
  try {
    return JSON.parse(text);
  } catch {
    // Resposta vazia/HTML e' falha passageira do provedor (rajada, limite de
    // conexoes). Marcar como transiente faz o chamador repetir a consulta em
    // vez de mostrar o erro na tela de detalhes na primeira occurrence.
    const err = new Error('O provedor devolveu uma resposta que nao e JSON valido.');
    err.transient = true;
    err.status = res.statusCode;
    throw err;
  }
}

/** Le o body inteiro como Buffer, com progresso opcional. */
export function readBuffer(res, maxBytes = 300 * 1024 * 1024, onProgress = null, maxDurationMs = 5 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    // Deadline absoluto: um provedor que pinga 1 byte a cada minuto nunca
    // estouraria o timeout de inatividade do socket, mas tambem nunca terminaria.
    const timer = setTimeout(() => {
      res.destroy();
      reject(new Error('Tempo total esgotado no download.'));
    }, maxDurationMs);
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        clearTimeout(timer);
        res.destroy();
        reject(new Error('Arquivo muito grande'));
        return;
      }
      chunks.push(chunk);
      if (onProgress) onProgress(size);
    });
    res.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    res.on('error', (err) => { clearTimeout(timer); reject(err); });
    res.on('aborted', () => { clearTimeout(timer); reject(new Error('Conexao interrompida pelo provedor')); });
  });
}
