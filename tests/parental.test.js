/**
 * Testes do controle dos pais (bloqueio de categorias por PIN).
 *
 * Sobe o servidor de verdade com um config.json proprio (o de verdade nao
 * pode ser mexido) e uma playlist de teste. As categorias bloqueadas sao
 * escolhidas no cliente; o servidor recebe as chaves em `blocked`/`exclude`
 * e exige o PIN apenas para abrir a propria categoria bloqueada.
 *
 * Rodar: node --test tests/
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portaLivre } from './ajudante.js';
import { NOX_TEST_TOKEN, installAuthFetch } from './noxtoken.js';

installAuthFetch();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'server.js');
// Portas sorteadas pelo sistema operacional no `before`: duas execucoes deste
// arquivo (ou outro programa na maquina) nao brigam pela mesma porta fixa.
let PORT = 0;
let BASE = '';
let M3U_PORT = 0;
let PLAYLIST = '';
let PLAYLIST_MULTI = '';

// Playlist de teste: uma categoria normal e uma restrita ("Adultos").
const M3U = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="Canais | News",Canal de Noticias',
  'https://cdn.example.com/live/noticias.ts',
  '#EXTINF:-1 group-title="Canais | Adultos +18",Canal Adulto',
  'https://cdn.example.com/live/adulto.ts',
  '#EXTINF:-1 group-title="Filmes | Lancamentos",Filme Normal',
  'https://cdn.example.com/movie/u/p/1001.mp4',
  '',
].join('\n');

// Segunda playlist: DUAS categorias normais de filmes (mais uma restrita) e
// duas linhas na mesma categoria normal. E' o cenario que revela o "limit"
// padrao quebrado.
const M3U_MULTI = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="Filmes | Lancamentos",Filme Normal 1',
  'https://cdn.example.com/movie/u/p/2001.mp4',
  '#EXTINF:-1 group-title="Filmes | Lancamentos",Filme Normal 2',
  'https://cdn.example.com/movie/u/p/2002.mp4',
  '#EXTINF:-1 group-title="Filmes | Comedia",Filme Normal 3',
  'https://cdn.example.com/movie/u/p/2003.mp4',
  '#EXTINF:-1 group-title="Filmes | Adultos",Filme Restrito',
  'https://cdn.example.com/movie/u/p/2004.mp4',
  '',
].join('\n');

let server = null;
let m3uServer = null;
let configFile = '';

// O cache em disco do servidor (a pasta `.cache/`) fica fora do teste.
const CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nox-cache-'));

function startServer() {
  return spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NOX_CONFIG: configFile,
      NOX_TOKEN: NOX_TEST_TOKEN,
      // ALLOW_PRIVATE_TARGETS: o "provedor" ficticio dos testes fica em loopback.
      ALLOW_PRIVATE_TARGETS: '1',
      // O cache em disco do servidor (a pasta `.cache/`) fica fora do teste.
      NOX_CACHE_DIR: CACHE_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForServer(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('servidor nao respondeu a tempo');
}

before(async () => {
  configFile = path.join(os.tmpdir(), `nox-config-${process.pid}.json`);
  fs.writeFileSync(configFile, JSON.stringify({ parentalPin: '0000' }), 'utf8');
  // Duas portas livres: uma para o servidor de M3U de teste, outra para o
  // servidor do player.
  M3U_PORT = await portaLivre();
  PORT = await portaLivre();
  BASE = `http://127.0.0.1:${PORT}`;
  PLAYLIST = `http://127.0.0.1:${M3U_PORT}/demo.m3u`;
  PLAYLIST_MULTI = `http://127.0.0.1:${M3U_PORT}/multi.m3u`;
  m3uServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
    res.end(req.url.startsWith('/multi.m3u') ? M3U_MULTI : M3U);
  });
  await new Promise((resolve) => m3uServer.listen(M3U_PORT, '127.0.0.1', resolve));
  server = startServer();
  await waitForServer();
});

after(() => {
  if (server) server.kill();
  if (m3uServer) m3uServer.close();
  if (configFile) {
    for (const file of [configFile, `${configFile}.bak`]) {
      try { fs.unlinkSync(file); } catch { /* ja removido */ }
    }
  }
});

/** Carrega a playlist de teste e devolve o resumo. */
async function carregarPlaylist() {
  const res = await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(PLAYLIST)}`);
  return res.json();
}

/** A chave da categoria cujo rotulo contem `rotulo` no tipo dado. */
async function chaveDaCategoria(rotulo, kind = 'live') {
  const data = await carregarPlaylist();
  const cat = (data.categories[kind] || []).find((item) => item.label.includes(rotulo));
  assert.ok(cat, `categoria "${rotulo}" nao encontrada`);
  return cat.key;
}

test('o resumo traz todas as categorias, sem marca automatica de bloqueio', async () => {
  const data = await carregarPlaylist();
  assert.equal(data.ok, true);
  assert.equal(data.parental.required, true);
  assert.equal(data.parental.unlocked, false);
  const adulta = (data.categories.live || []).find((cat) => cat.label.includes('Adultos'));
  const normal = (data.categories.live || []).find((cat) => cat.label.includes('News'));
  assert.ok(adulta);
  assert.ok(normal);
  // O bloqueio e' escolha do usuario (guardada no navegador), nao do servidor.
  for (const cat of [...(data.categories.live || []), ...(data.categories.movie || [])]) {
    assert.equal('locked' in cat, false);
    assert.equal('adult' in cat, false);
  }
});

test('categoria bloqueada sem PIN responde 403 pedindo o PIN', async () => {
  const key = await chaveDaCategoria('Adultos');
  const res = await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
  );
  const data = await res.json();
  assert.equal(res.status, 403);
  assert.equal(data.requiresPin, true);
});

test('a mesma categoria sem a marca de bloqueio abre normalmente', async () => {
  const key = await chaveDaCategoria('News');
  const res = await fetch(`${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.total, 1);
  assert.equal(data.items[0].name, 'Canal de Noticias');
});

test('PIN errado continua trancado', async () => {
  const key = await chaveDaCategoria('Adultos');
  const res = await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
    { headers: { 'X-Parental-Pin': '9999' } },
  );
  const data = await res.json();
  assert.equal(res.status, 403);
  assert.equal(data.requiresPin, true);
});

test('com o PIN certo a categoria bloqueada abre', async () => {
  const key = await chaveDaCategoria('Adultos');
  const res = await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
    { headers: { 'X-Parental-Pin': '0000' } },
  );
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.total, 1);
  assert.equal(data.items[0].name, 'Canal Adulto');
});

test('os itens nao carregam marca automatica de adulto', async () => {
  const key = await chaveDaCategoria('Adultos');
  const res = await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
    { headers: { 'X-Parental-Pin': '0000' } },
  );
  const data = await res.json();
  assert.equal('adult' in data.items[0], false);

  const normais = await (await fetch(`${BASE}/api/channels?type=movie`)).json();
  assert.ok(normais.items.length > 0);
  for (const item of normais.items) {
    assert.equal('adult' in item, false, item.name);
  }
});

test('exclude remove a categoria bloqueada da busca antes de paginar', async () => {
  const key = await chaveDaCategoria('Adultos');
  const semExcluir = await (await fetch(`${BASE}/api/channels?type=live&q=Canal`)).json();
  assert.equal(semExcluir.total, 2);

  const comExcluir = await (await fetch(
    `${BASE}/api/channels?type=live&q=Canal&exclude=${encodeURIComponent(key)}`,
  )).json();
  assert.equal(comExcluir.total, 1);
  assert.equal(comExcluir.items.length, 1);
  assert.equal(comExcluir.items[0].name, 'Canal de Noticias');

  // Excluir a categoria de CANAIS nao pode mexer na busca de filmes.
  const filmes = await (await fetch(
    `${BASE}/api/channels?type=movie&q=Filme&exclude=${encodeURIComponent(key)}`,
  )).json();
  assert.equal(filmes.total, 1);
});

test('historico por id esconde a categoria bloqueada mesmo com PIN', async () => {
  const key = await chaveDaCategoria('Adultos');
  const restritos = await (await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
    { headers: { 'X-Parental-Pin': '0000' } },
  )).json();
  const restrito = restritos.items[0];
  const normais = await (await fetch(`${BASE}/api/channels?type=live&q=Noticias`)).json();
  const normal = normais.items[0];

  const res = await fetch(`${BASE}/api/channels/ids`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Parental-Pin': '0000' },
    body: JSON.stringify({ ids: [normal.id, restrito.id], exclude: [key] }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].id, normal.id);
  assert.equal('excludedAdultIds' in data, false);
});

test('favoritos tambem respeitam exclude', async () => {
  const key = await chaveDaCategoria('Adultos');
  const lista = await (await fetch(
    `${BASE}/api/channels?group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`,
    { headers: { 'X-Parental-Pin': '0000' } },
  )).json();
  const restrito = lista.items[0];

  const bloqueado = await (await fetch(`${BASE}/api/channels/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Parental-Pin': '0000' },
    body: JSON.stringify({ ids: [restrito.id], exclude: [key] }),
  })).json();
  assert.deepEqual(bloqueado.items, []);

  const liberado = await (await fetch(`${BASE}/api/channels/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [restrito.id] }),
  })).json();
  assert.equal(liberado.items.length, 1);
  assert.equal('adult' in liberado.items[0], false);
});

test('/api/parental/check confere o PIN', async () => {
  const ok = await fetch(`${BASE}/api/parental/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '0000' }),
  });
  assert.equal(ok.status, 200);
  const errado = await fetch(`${BASE}/api/parental/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '1234' }),
  });
  assert.equal(errado.status, 403);
});

test('trocar o PIN exige o atual, grava no config e libera o novo', async () => {
  // Sem o PIN atual (ou com o PIN atual errado) a troca e' recusada.
  const semAtual = await fetch(`${BASE}/api/parental/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ atual: '9999', novo: '1234' }),
  });
  assert.equal(semAtual.status, 403);

  const troca = await fetch(`${BASE}/api/parental/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ atual: '0000', novo: '1234' }),
  });
  const data = await troca.json();
  assert.equal(troca.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.padrao, false);

  // O PIN novo vale (e o antigo nao).
  const key = await chaveDaCategoria('Adultos');
  const query = `group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`;
  const comNovo = await fetch(`${BASE}/api/channels?${query}`, {
    headers: { 'X-Parental-Pin': '1234' },
  });
  assert.equal(comNovo.status, 200);
  const comAntigo = await fetch(`${BASE}/api/channels?${query}`, {
    headers: { 'X-Parental-Pin': '0000' },
  });
  assert.equal(comAntigo.status, 403);

  // O PIN novo ficou gravado no config.json como hash scrypt (nunca em texto
  // claro), e o backup `.bak` guarda o mesmo ultimo arquivo bom.
  const texto = fs.readFileSync(configFile, 'utf8');
  const gravado = JSON.parse(texto);
  assert.equal(gravado.parentalPin, undefined);
  assert.match(gravado.parentalPinHash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!texto.includes('"1234"'), 'o PIN nao pode aparecer em texto claro no config');
  const backup = JSON.parse(fs.readFileSync(`${configFile}.bak`, 'utf8'));
  assert.equal(backup.parentalPinHash, gravado.parentalPinHash);
  assert.equal(backup.parentalPin, undefined);

  // Volta ao padrao (o arquivo e' temporario, mas o servidor precisa do PIN
  // padrao de novo para os testes seguintes).
  const volta = await fetch(`${BASE}/api/parental/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ atual: '1234', novo: '0000' }),
  });
  assert.equal(volta.status, 200);
});

/* ------------------------------------------------------------------ */
/* regressoes                                                         */
/* ------------------------------------------------------------------ */

test('sem "limit" o servidor usa a janela padrao (nao devolve 1 item)', async () => {
  await fetch(`${BASE}/api/playlist?url=${encodeURIComponent(PLAYLIST_MULTI)}`);
  const key = 'movie:m3u:Filmes | Lancamentos';

  const semLimit = await fetch(`${BASE}/api/channels?group=${encodeURIComponent(key)}&type=movie`);
  const semLimitData = await semLimit.json();
  assert.equal(semLimit.status, 200);
  assert.equal(semLimitData.limit, 200);
  assert.equal(semLimitData.items.length, 2);
  assert.equal(semLimitData.total, 2);
});

test('PIN errado pelo header X-Parental-Pin conta para o freio de forca bruta', async () => {
  const key = await chaveDaCategoria('Adultos');
  const query = `group=${encodeURIComponent(key)}&type=live&blocked=${encodeURIComponent(key)}`;

  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${BASE}/api/channels?${query}`, {
      headers: { 'X-Parental-Pin': String(1000 + i) },
    });
    assert.equal(res.status, 403, `tentativa ${i + 1} deveria ser 403`);
  }

  // Depois de 5 erros o caminho do header tambem fica trancado (nao adianta
  // testar mais PINs por /api/channels enquanto durar o bloqueio).
  const bloqueado = await fetch(`${BASE}/api/channels?${query}`, {
    headers: { 'X-Parental-Pin': '0000' },
  });
  const data = await bloqueado.json();
  assert.equal(bloqueado.status, 429);
  assert.equal(bloqueado.headers.get('retry-after'), '60');
  assert.equal(data.ok, false);
});
