/**
 * Testes do config.json robusto: escrita atomica, backup `.bak`, fail-closed
 * quando principal e backup estao invalidos, e PIN guardado como hash scrypt
 * (com migracao transparente do formato legado em texto claro).
 *
 * Cada teste sobe o servidor de verdade com um config.json temporario.
 *
 * Rodar: node --test "tests/*.test.js"
 */
import test from 'node:test';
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
const PIN_HASH_RE = /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nox-config-'));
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

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('instalacao nova: PIN padrao vira hash no arquivo, backup existe e a troca nao grava texto claro', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    srv = await subirServidor(configFile, cacheDir);
    const status = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(status.ok, true);
    assert.equal(status.padrao, true);
    assert.equal(status.bloqueado, false);

    const check = await postJson(`${srv.base}/api/parental/check`, { pin: '0000' });
    assert.equal(check.status, 200);

    // A migracao gravou o hash e o backup, sem texto claro e sem temporarios.
    const gravado = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(gravado.parentalPin, undefined);
    assert.match(gravado.parentalPinHash, PIN_HASH_RE);
    assert.ok(fs.existsSync(`${configFile}.bak`));
    assert.deepEqual(fs.readdirSync(dir).filter((nome) => nome.endsWith('.tmp')), []);

    const troca = await postJson(`${srv.base}/api/parental/pin`, { atual: '0000', novo: '1234' });
    assert.equal(troca.status, 200);
    const data = await troca.json();
    assert.equal(data.ok, true);
    assert.equal(data.padrao, false);

    const texto = fs.readFileSync(configFile, 'utf8');
    const novo = JSON.parse(texto);
    assert.equal(novo.parentalPin, undefined);
    assert.match(novo.parentalPinHash, PIN_HASH_RE);
    assert.notEqual(novo.parentalPinHash, gravado.parentalPinHash, 'cada hash usa sal novo');
    assert.ok(!texto.includes('"1234"'), 'o PIN nao pode aparecer em texto claro no config');
    const bak = JSON.parse(fs.readFileSync(`${configFile}.bak`, 'utf8'));
    assert.equal(bak.parentalPinHash, novo.parentalPinHash);
    assert.equal(bak.parentalPin, undefined);
    assert.deepEqual(fs.readdirSync(dir).filter((nome) => nome.endsWith('.tmp')), []);

    const statusDepois = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(statusDepois.padrao, false);
    assert.equal(statusDepois.bloqueado, false);
    const certo = await postJson(`${srv.base}/api/parental/check`, { pin: '1234' });
    assert.equal(certo.status, 200);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});

test('config legado com parentalPin em texto claro e migrado para hash no boot', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    fs.writeFileSync(configFile, JSON.stringify({ parentalPin: '2468' }), 'utf8');
    srv = await subirServidor(configFile, cacheDir);

    const texto = fs.readFileSync(configFile, 'utf8');
    const gravado = JSON.parse(texto);
    assert.equal(gravado.parentalPin, undefined);
    assert.match(gravado.parentalPinHash, PIN_HASH_RE);
    assert.ok(!texto.includes('"2468"'));

    const status = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(status.padrao, false);
    assert.equal(status.bloqueado, false);

    const certo = await postJson(`${srv.base}/api/parental/check`, { pin: '2468' });
    assert.equal(certo.status, 200);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});

test('config principal corrompido e recuperado do backup .bak', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    fs.writeFileSync(configFile, JSON.stringify({ parentalPin: '1357' }), 'utf8');
    srv = await subirServidor(configFile, cacheDir);
    assert.ok(fs.existsSync(`${configFile}.bak`), 'o primeiro boot grava o backup');
    await parar(srv.child);
    srv = null;

    // Corrompe so' o principal: o backup tem o ultimo arquivo bom.
    fs.writeFileSync(configFile, '{ isto nao e json', 'utf8');
    srv = await subirServidor(configFile, cacheDir);

    const status = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(status.bloqueado, false);
    assert.equal(status.padrao, false);
    const certo = await postJson(`${srv.base}/api/parental/check`, { pin: '1357' });
    assert.equal(certo.status, 200);

    // O principal foi reescrito com o conteudo bom do backup.
    const restaurado = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.match(restaurado.parentalPinHash, PIN_HASH_RE);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});

test('principal corrompido sem backup: fail-closed (nem 0000 abre o controle dos pais)', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  let m3uServer = null;
  try {
    fs.writeFileSync(configFile, '{ isto nao e json', 'utf8');
    srv = await subirServidor(configFile, cacheDir);

    const status = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(status.ok, true);
    assert.equal(status.bloqueado, true);
    assert.equal(status.padrao, false, 'bloqueado nao pode anunciar PIN padrao');

    const check = await postJson(`${srv.base}/api/parental/check`, { pin: '0000' });
    assert.equal(check.status, 423);
    const checkData = await check.json();
    assert.equal(checkData.ok, false);
    assert.equal(checkData.bloqueado, true);

    const troca = await postJson(`${srv.base}/api/parental/pin`, { atual: '0000', novo: '1111' });
    assert.equal(troca.status, 423);

    // O arquivo corrompido nao e' sobrescrito no boot, e nao surge backup.
    assert.equal(fs.readFileSync(configFile, 'utf8'), '{ isto nao e json');
    assert.equal(fs.existsSync(`${configFile}.bak`), false);

    // Conteudo adulto continua trancado mesmo mandando o PIN padrao no header.
    const m3uPort = await portaLivre();
    m3uServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXTINF:-1 group-title="Canais | Adultos +18",Canal Adulto',
        'http://127.0.0.1:1/live/adulto.ts',
        '',
      ].join('\n'));
    });
    await new Promise((resolve) => m3uServer.listen(m3uPort, '127.0.0.1', resolve));
    const playlistUrl = `http://127.0.0.1:${m3uPort}/demo.m3u`;
    const resumo = await (await fetch(`${srv.base}/api/playlist?url=${encodeURIComponent(playlistUrl)}`)).json();
    assert.equal(resumo.ok, true);
    assert.equal(resumo.parental.bloqueado, true);
    let key = '';
    for (const kind of ['live', 'movie', 'series']) {
      for (const cat of resumo.categories[kind] || []) {
        if (cat.locked) key = cat.key;
      }
    }
    assert.ok(key, 'a categoria adulta deveria estar trancada no resumo');
    const canais = await fetch(`${srv.base}/api/channels?group=${encodeURIComponent(key)}&type=live`, {
      headers: { 'X-Parental-Pin': '0000' },
    });
    assert.equal(canais.status, 403);
    const canaisData = await canais.json();
    assert.equal(canaisData.requiresPin, true);
  } finally {
    await parar(srv?.child);
    m3uServer?.close();
    limparDir(dir);
  }
});

test('estrutura invalida no principal e backup invalido tambem bloqueiam', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    fs.writeFileSync(configFile, JSON.stringify({ parentalPin: '12', apiToken: 'curto' }), 'utf8');
    fs.writeFileSync(`${configFile}.bak`, JSON.stringify({ parentalPin: 'tambem-invalido' }), 'utf8');
    srv = await subirServidor(configFile, cacheDir);

    const status = await (await fetch(`${srv.base}/api/parental`)).json();
    assert.equal(status.bloqueado, true);
    assert.equal(status.padrao, false);
    const check = await postJson(`${srv.base}/api/parental/check`, { pin: '0000' });
    assert.equal(check.status, 423);
  } finally {
    await parar(srv?.child);
    limparDir(dir);
  }
});
