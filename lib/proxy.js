/**
 * Proxy de streams.
 *
 * Motivo: o browser so consegue buscar o M3U e os streams se o servidor
 * remoto mandar `Access-Control-Allow-Origin`. Os provedores de IPTV quase
 * nunca mandam. O proxy busca no servidor (Node nao sofre com CORS) e
 * repassa para o browser.
 *
 * Detalhes importantes:
 *  - segue redirects (o provedor usa redirect com token para o CDN);
 *  - repassa o header Range (necessario para seek em MP4 de 2 GB);
 *  - reescreve as URIs internas de manifestos HLS para que os segmentos
 *    tambem passem pelo proxy;
 *  - reconecta streams MPEG-TS ao vivo: o provedor entrega o stream em
 *    rajadas e fecha a conexao (tipico de 15-40s). Sem reconectar, o
 *    navegador ve o fim do stream e o playback para;
 *  - solta a conexao do provedor quando o cliente troca de canal.
 *
 * O upstream usa node:http (nao fetch/undici) porque cancelar um body no
 * meio do stream no undici derruba o processo Node com AssertionError.
 */
import net from 'node:net';
import { fetchUpstream, readText } from './upstream.js';

// Familia de IP (4/6) que funcionou por ultimo em cada host do provedor.
// O portal de alguns provedores responde por IPv4 e IPv6 com backends
// diferentes: um deles pode apontar para um no de CDN fora do ar e o outro
// nao. Lembrar a que funcionou evita repetir o timeout a cada requisicao.
const familiaPorHost = new Map();
const FAMILIA_MAX = 256;

function lembrarFamilia(host, familia) {
  if (familiaPorHost.size >= FAMILIA_MAX && !familiaPorHost.has(host)) {
    familiaPorHost.delete(familiaPorHost.keys().next().value);
  }
  familiaPorHost.set(host, familia);
}

const LIVE_MAX_RECONNECTS = 1000;
const LIVE_RETRY_BASE = 400;
const LIVE_RETRY_MAX = 5000;

// Grade de pacotes do MPEG-TS: sync byte 0x47 + 188 bytes por pacote.
const TS_SYNC = 0x47;
const TS_PACKET_SIZE = 188;

function absolutize(uri, baseUrl) {
  if (!uri) return uri;
  if (/^data:/i.test(uri)) return uri;
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

function proxyUrl(absolute) {
  return `/api/proxy?url=${encodeURIComponent(absolute)}`;
}

/** Reescreve as URIs de um manifesto HLS para apontar para o proxy local. */
export function rewriteM3U8(text, baseUrl) {
  const lines = String(text).split(/\r?\n/);
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    // URIs "data:" ja vem embutidas no manifesto: nao ha nada para buscar no
    // servidor. Passar pelo proxy quebraria o segmento (o proxy so aceita
    // http/https e responderia 400).
    if (/^data:/i.test(trimmed)) return line;
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]*)"/gi, (_m, uri) => {
        if (/^data:/i.test(uri)) return `URI="${uri}"`;
        return `URI="${proxyUrl(absolutize(uri, baseUrl))}"`;
      });
    }
    return proxyUrl(absolutize(trimmed, baseUrl));
  });
  return out.join('\n');
}

function looksLikeManifest(contentType, url) {
  if (/mpegurl/i.test(contentType)) return true;
  return /\.m3u8?($|\?)/i.test(url);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function proxyRequest(req, res, rawTarget, options = {}) {
  let target;
  try {
    target = new URL(rawTarget);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('URL invalida.');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Protocolo nao suportado (use http/https).');
  }

  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;

  let clientGone = false;
  let activeReq = null;
  res.on('close', () => {
    clientGone = true;
    // Fecha a conexao do provedor (node:http: seguro abortar assim).
    if (activeReq) activeReq.destroy();
  });

  let upstream;
  let erroUpstream = null;
  let familiaConectada;
  // Hostname com IPv4 e IPv6: tenta a familia preferida e, se falhar, a
  // outra. IP literal (o redirect do provedor) nao tem escolha de familia.
  const hostChave = target.hostname;
  const conclusivo = (message) => /bloqueado|protocolo|redirect|excesso/i.test(String(message || ''));
  const preferida = familiaPorHost.get(hostChave);
  const candidatas = net.isIP(hostChave)
    ? [undefined]
    : (preferida ? [preferida, preferida === 4 ? 6 : 4] : [4, 6]);
  for (const familia of candidatas) {
    if (clientGone) return undefined;
    try {
      upstream = await fetchUpstream(
        target,
        headers,
        'GET',
        undefined,
        familia ? { familia } : {},
      );
      erroUpstream = null;
      if (familia && !net.isIP(hostChave)) {
        lembrarFamilia(hostChave, familia);
        familiaConectada = familia;
      }
      break;
    } catch (err) {
      erroUpstream = err;
      if (familia && !net.isIP(hostChave)) familiaPorHost.delete(hostChave);
      if (conclusivo(err && err.message)) break;
    }
  }
  if (!upstream) {
    if (clientGone) return undefined;
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    console.warn('[proxy] falha ao buscar o recurso:', erroUpstream && erroUpstream.message);
      return res.end('Falha ao buscar o recurso do provedor.');
  }
  if (clientGone) {
    upstream.req.destroy();
    return undefined;
  }

  const { req: upReq, res: upRes, url: finalUrl } = upstream;
  activeReq = upReq;
  const contentType = upRes.headers['content-type'] || '';

  if (looksLikeManifest(contentType, finalUrl) || looksLikeManifest(contentType, target.toString())) {
    let text;
    try {
      text = await readText(upRes);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      console.warn('[proxy] falha ao ler o manifesto:', err && err.message);
        return res.end('Falha ao ler o manifesto do provedor.');
    }
    if (upRes.statusCode >= 400) {
      res.writeHead(upRes.statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(text || `Erro ${upRes.statusCode} do provedor.`);
    }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(rewriteM3U8(text, finalUrl));
  }

  const contentLength = upRes.headers['content-length'];
  const isMpegTs = /video\/mp2t/i.test(contentType);
  const wantsLive = options.live === true || (isMpegTs && !contentLength);

  const outHeaders = {
    'Cache-Control': 'no-store',
  };
  for (const key of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upRes.headers[key];
    if (value) outHeaders[key] = value;
  }
  // Tamanho do arquivo (VOD/segmento HLS): o <video> usa isso para saber o
  // quanto pode ir baixando e para dimensionar o buffer nativo. Em stream ao
  // vivo nao entra: um Content-Length de uma rajada nao e' o tamanho do fluxo.
  if (!wantsLive && upRes.headers['content-length']) {
    outHeaders['content-length'] = upRes.headers['content-length'];
  }
  res.writeHead(upRes.statusCode, outHeaders);

  if (req.method === 'HEAD') {
    upReq.destroy();
    return res.end();
  }

  /** Copia o upstream para a resposta sem encerra-la. */
  const pump = async (upstreamRes) => {
    await new Promise((resolve, reject) => {
      upstreamRes.on('end', resolve);
      upstreamRes.on('error', (err) => (clientGone ? resolve() : reject(err)));
      upstreamRes.on('aborted', () => (clientGone ? resolve() : reject(new Error('Conexao interrompida pelo provedor'))));
      upstreamRes.pipe(res, { end: false });
    });
  };

  if (wantsLive) {
    // Relay com reconexao: o provedor fecha a conexao a cada rajada.
    let reconnects = 0;
    let failures = 0;
    let currentReq = upReq;
    let currentRes = upRes;

    /* ---------------------------------------------------------------- */
    /* alinhamento MPEG-TS                                               */
    /* ---------------------------------------------------------------- */
    //
    // O provedor entrega o MPEG-TS em rajadas e fecha a conexao no meio de
    // um pacote. Se a cauda incompleta for repassada, a rajada seguinte
    // (que comeca com um PAT novo) entra deslocada na grade de 188 bytes e
    // o demuxer do navegador perde o alinhamento: o console enche de
    // "sync_byte = X, not 0x47" e os quadros lidos ficam errados.
    //
    // Aqui so saem pacotes completos (188 bytes) e a cauda de cada rajada e
    // descartada, mantendo a grade intacta para a rajada seguinte.
    const ts = { mode: null, pending: Buffer.alloc(0) };

    /** Escreve no cliente mantendo o stream MPEG-TS na grade de pacotes. */
    const writeStream = (chunk) => {
      if (ts.mode === null) {
        // Stream MPEG-TS comeca com o sync byte; qualquer outra coisa
        // (por exemplo um MP4 servido em URL .ts) passa direto.
        ts.mode = chunk.length && chunk[0] === TS_SYNC ? 'ts' : 'raw';
      }
      if (ts.mode === 'raw') {
        if (!res.write(chunk) && currentRes) currentRes.pause();
        return;
      }

      let buffer = ts.pending.length ? Buffer.concat([ts.pending, chunk]) : chunk;
      if (buffer.length >= TS_PACKET_SIZE) {
        const usable = Math.floor(buffer.length / TS_PACKET_SIZE) * TS_PACKET_SIZE;
        const rest = buffer.subarray(usable);
        if (rest.length && rest[0] !== TS_SYNC) {
          // Perdeu o alinhamento no meio do fluxo: procura o proximo sync.
          const next = rest.indexOf(TS_SYNC);
          ts.pending = next === -1 ? Buffer.alloc(0) : rest.subarray(next);
        } else {
          ts.pending = rest;
        }
        buffer = buffer.subarray(0, usable);
        if (!res.write(buffer) && currentRes) currentRes.pause();
      } else {
        ts.pending = buffer;
      }
    };

    /** Copia a rajada atual para a resposta, sem encerra-la. */
    const pumpLive = async (upstreamRes) => {
      await new Promise((resolve, reject) => {
        upstreamRes.on('data', (chunk) => writeStream(chunk));
        upstreamRes.on('end', resolve);
        upstreamRes.on('error', (err) => (clientGone ? resolve() : reject(err)));
        upstreamRes.on('aborted', () => (clientGone ? resolve() : reject(new Error('Conexao interrompida pelo provedor'))));
      });
    };

    // Backpressure: quando o cliente demora, pausa o upstream.
    res.on('drain', () => {
      if (currentRes) currentRes.resume();
    });

    // Fonte morta (404/401/403) ou erro do provedor (5xx) nao voltam:
    // insistir deixaria o browser esperando um stream que nao existe.
    if (currentRes.statusCode >= 400) {
      let detail = '';
      try { detail = (await readText(currentRes)).slice(0, 300); } catch { /* ignora */ }
      currentReq.destroy();
      if (!res.writableEnded) res.end(detail || `O provedor respondeu HTTP ${currentRes.statusCode} para este canal.`);
      return undefined;
    }

    while (!clientGone && reconnects < LIVE_MAX_RECONNECTS) {
      try {
        await pumpLive(currentRes);
        failures = 0;
      } catch {
        if (clientGone) break;
        failures += 1;
        if (failures >= 5) break;
      }
      if (clientGone) break;

      // Fim da rajada: descarta a cauda incompleta (o proximo burst comeca
      // com um PAT novo e precisa entrar na mesma grade de 188 bytes).
      ts.pending = Buffer.alloc(0);

      reconnects += 1;
      // Backoff: o provedor tambem limita conexoes simultaneas.
      await sleep(Math.min(LIVE_RETRY_BASE * Math.min(failures + 1, 8), LIVE_RETRY_MAX));
      if (clientGone) break;

      try {
        // Mantem a familia de IP que funcionou na conexao inicial: sem isso
        // cada rajada voltava a arriscar o backend quebrado da outra familia.
        const next = await fetchUpstream(
          target,
          headers,
          'GET',
          undefined,
          familiaConectada ? { familia: familiaConectada } : {},
        );
        if (clientGone) {
          next.req.destroy();
          break;
        }
        if (next.res.statusCode >= 400) {
          next.req.destroy();
          break; // fonte morta ou erro do provedor
        }
        if (!next.res.readable) {
          next.req.destroy();
          failures += 1;
          if (failures >= 5) break;
          continue;
        }
        currentReq = next.req;
        currentRes = next.res;
        activeReq = next.req;
        failures = 0;
      } catch {
        failures += 1;
        if (failures >= 5) break;
      }
    }
    if (activeReq) activeReq.destroy();
    if (!res.writableEnded) res.end();
    return undefined;
  }

  // Arquivo discreto (MP4, segmento HLS, imagem): repassa uma unica vez.
  try {
    await pump(upRes);
  } catch (err) {
    upReq.destroy();
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      console.warn('[proxy] falha ao processar o recurso:', err && err.message);
        return res.end('Falha ao processar o recurso do provedor.');
    }
    res.destroy();
    return undefined;
  }
  upReq.destroy();
  if (!res.writableEnded) res.end();
  return undefined;
}

