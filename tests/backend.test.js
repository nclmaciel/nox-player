/**
 * Testes de regressao do backend que sobem o servidor de verdade:
 * - fallback ao cache do dia quando o provedor falha no refresh=1 (stale);
 * - metodos HTTP explicitos (405 + Allow) e rota /api desconhecida (404 JSON);
 * - /demo/* desligado com NOX_DEMO=0 (app empacotado);
 * - teto de corpo JSON nas rotas POST.
 *
 * Rodar: node --test "tests/*.test.js"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portaLivre } from './ajudante.js';
import { NOX_TEST_TOKEN, installAuthFetch } from './noxtoken.js';

installAuthFetch();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'server.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nox-backend-'));
}

function limparDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch { /* melhor esforco no Windows */ }
}

async function parar(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function subirServidor(configFile, cacheDir, extraEnv = {}) {
  const port = await portaLivre();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      NOX_CONFIG: configFile,
      NOX_CACHE_DIR: cacheDir,
      NOX_TOKEN: NOX_TEST_TOKEN,
      ALLOW_PRIVATE_TARGETS: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`servidor saiu com codigo ${child.exitCode}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return { child, base };
    } catch { /* ainda subindo */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await parar(child);
  throw new Error('servidor nao respondeu a tempo');
}

async function esperarArquivos(dir, predicado, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let nomes = [];
    try { nomes = fs.readdirSync(dir); } catch { /* ainda nao existe */ }
    if (predicado(nomes)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`arquivos esperados nao apareceram em ${dir}`);
}

test('refresh=1 com o provedor falhando cai no cache do dia e marca stale (playlist e EPG)', async () => {
  const dir = tempDir();
  const cacheDir = path.join(dir, 'cache');
  const providerPort = await portaLivre();
  let falhar = false;
  const M3U = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="c1" group-title="Canais | Gerais",Canal Um',
    'https://cdn.example.com/live/1.ts',
    '',
  ].join('\n');
  const EPG = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv>',
    '  <channel id="c1"><display-name>Canal Um</display-name></channel>',
    '  <programme start="20200101000000 +0000" stop="20991231235959 +0000" channel="c1"><title>Programa</title></programme>',
    '</tv>',
    '',
  ].join('\n');
  const provider = http.createServer((req, res) => {
    if (falhar) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('fora do ar');
      return;
    }
    if (req.url.startsWith('/epg.xml')) {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(EPG);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8' });
    res.end(M3U);
  });
  await new Promise((resolve) => provider.listen(providerPort, '127.0.0.1', resolve));
  const playlistUrl = `http://127.0.0.1:${providerPort}/lista.m3u`;
  const epgUrl = `http://127.0.0.1:${providerPort}/epg.xml`;
  let srv = null;
  try {
    srv = await subirServidor(path.join(dir, 'config.json'), cacheDir);
    const pl1 = await (await fetch(`${srv.base}/api/playlist?url=${encodeURIComponent(playlistUrl)}`)).json();
    assert.equal(pl1.ok, true);
    assert.equal(pl1.total, 1);
    assert.equal(pl1.cached, false);
    assert.equal(pl1.stale, false);

    const epg1 = await (await fetch(`${srv.base}/api/epg?url=${encodeURIComponent(epgUrl)}`)).json();
    assert.equal(epg1.ok, true);
    assert.equal(epg1.channels, 1);
    assert.equal(epg1.stale, false);

    await esperarArquivos(path.join(cacheDir, 'playlist'), (nomes) => (
      nomes.some((n) => n.endsWith('.m3u')) && nomes.some((n) => n.endsWith('.json'))
    ));
    await esperarArquivos(path.join(cacheDir, 'epg'), (nomes) => (
      nomes.some((n) => n.endsWith('.xml')) && nomes.some((n) => n.endsWith('.json'))
    ));

    // Provedor responde 404 (falha definitiva, sem retry demorado): o
    // refresh=1 nao pode devolver 502 tendo o cache de hoje em disco.
    falhar = true;
    const pl2 = await (await fetch(`${srv.base}/api/playlist?url=${encodeURIComponent(playlistUrl)}&refresh=1`)).json();
    assert.equal(pl2.ok, true);
    assert.equal(pl2.total, 1);
    assert.equal(pl2.cached, true);
    assert.equal(pl2.stale, true);

    const epg2 = await (await fetch(`${srv.base}/api/epg?url=${encodeURIComponent(epgUrl)}&refresh=1`)).json();
    assert.equal(epg2.ok, true);
    assert.equal(epg2.channels, 1);
    assert.equal(epg2.cached, true);
    assert.equal(epg2.stale, true);

    // /api/epg/now continua respondendo com o EPG restaurado do cache.
    const now = await (await fetch(`${srv.base}/api/epg/now?group=__all__`)).json();
    assert.equal(now.ok, true);
    assert.equal(now.total, 1);
    assert.equal(now.items[0].channelId !== undefined, true);

    // Corpo JSON acima de 64 KB e' recusado em /api/channels/favorites.
    const gigante = JSON.stringify({ ids: ['x'.repeat(70 * 1024)] });
    const grande = await fetch(`${srv.base}/api/channels/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: gigante,
    });
    assert.equal(grande.status, 400);
  } finally {
    await parar(srv?.child);
    provider.close();
    limparDir(dir);
  }
});

test('headers malformados nao derrubam o servidor', async () => {
  const dir = tempDir();
  let srv = null;
  try {
    srv = await subirServidor(path.join(dir, 'config.json'), path.join(dir, 'cache'));
    const port = Number(new URL(srv.base).port);

    // Envia bytes crus: o fetch recusaria montar estes headers invalidos.
    const raw = (payload) => new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(payload));
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('error', () => resolve(data));
      socket.on('close', () => resolve(data));
      setTimeout(() => { socket.destroy(); resolve(data); }, 3000);
    });

    const cookieTorto = await raw(
      'GET /api/health HTTP/1.1\r\n'
      + 'Host: 127.0.0.1\r\n'
      + 'Cookie: nox_session=%E0%A4%A\r\n'
      + `X-Nox-Token: ${NOX_TEST_TOKEN}\r\n`
      + 'Connection: close\r\n\r\n',
    );
    assert.match(cookieTorto, /^HTTP\/1\.1 200/);

    const hostTorto = await raw(
      'GET /api/health HTTP/1.1\r\n'
      + 'Host: [\r\n'
      + `X-Nox-Token: ${NOX_TEST_TOKEN}\r\n`
      + 'Connection: close\r\n\r\n',
    );
    assert.match(hostTorto, /^HTTP\/1\.1 400/);

    assert.equal(srv.child.exitCode, null, 'o servidor nao pode ter encerrado');
    const health = await fetch(`${srv.base}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});

test('metodos explicitos (405), rota /api desconhecida (404 JSON), teto de corpo e NOX_DEMO=0', async () => {
  const dir = tempDir();
  let srv = null;
  try {
    srv = await subirServidor(path.join(dir, 'config.json'), path.join(dir, 'cache'), { NOX_DEMO: '0' });

    // Rotas de demonstracao somem no app empacotado.
    assert.equal((await fetch(`${srv.base}/demo/demo.m3u`)).status, 404);
    assert.equal((await fetch(`${srv.base}/demo/epg.xml`)).status, 404);

    // Metodo errado numa rota existente: 405 com Allow.
    const postPlaylist = await fetch(`${srv.base}/api/playlist`, { method: 'POST' });
    assert.equal(postPlaylist.status, 405);
    assert.match(postPlaylist.headers.get('allow') || '', /GET/);
    assert.equal((await postPlaylist.json()).ok, false);

    const deleteChannels = await fetch(`${srv.base}/api/channels`, { method: 'DELETE' });
    assert.equal(deleteChannels.status, 405);
    assert.match(deleteChannels.headers.get('allow') || '', /GET/);

    const getCheck = await fetch(`${srv.base}/api/parental/check`);
    assert.equal(getCheck.status, 405);
    assert.match(getCheck.headers.get('allow') || '', /POST/);

    const getFavs = await fetch(`${srv.base}/api/channels/favorites`);
    assert.equal(getFavs.status, 405);
    assert.match(getFavs.headers.get('allow') || '', /POST/);

    const postPin = await fetch(`${srv.base}/api/parental/pin`, { method: 'GET' });
    assert.equal(postPin.status, 405);

    // Rota desconhecida sob /api/ devolve JSON, nao o 404 de estatico.
    const desconhecida = await fetch(`${srv.base}/api/nao-existe`);
    assert.equal(desconhecida.status, 404);
    assert.match(desconhecida.headers.get('content-type') || '', /application\/json/);
    assert.equal((await desconhecida.json()).ok, false);

    // Teto de corpo JSON (64 KB): declarado acima do limite nem e' aceito.
    const gigante = JSON.stringify({ pin: 'x'.repeat(70 * 1024) });
    const grande = await fetch(`${srv.base}/api/parental/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: gigante,
    });
    assert.equal(grande.status, 400);

    // A pagina do app nao pode ser embutida em iframe de terceiros: o
    // cabecalho HTTP traz frame-ancestors/X-Frame-Options (o <meta> nao vale
    // para frame-ancestors).
    const home = await fetch(`${srv.base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(home.headers.get('x-frame-options'), 'DENY');

    assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});
