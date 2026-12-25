/**
 * Testes das rotas TMDB (configuracao da chave e validacao do elenco).
 *
 * O servidor sobe de verdade, com config.json temporario. Nenhuma consulta ao
 * TMDB e' feita: os testes cobrem estado, gravacao da chave e validacao dos
 * parametros da rota de fotos.
 *
 * Rodar: node --test "tests/*.test.js"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portaLivre } from './ajudante.js';
import { NOX_TEST_TOKEN, installAuthFetch } from './noxtoken.js';

installAuthFetch();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'server.js');
const CHAVE_V3 = 'a'.repeat(32);

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nox-tmdb-'));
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

async function subirServidor(configFile, cacheDir) {
  const port = await portaLivre();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      NOX_CONFIG: configFile,
      NOX_CACHE_DIR: cacheDir,
      NOX_TOKEN: NOX_TEST_TOKEN,
      ALLOW_PRIVATE_TARGETS: '1',
      // Nunca consultar o TMDB de verdade nestes testes.
      TMDB_API_KEY: '',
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

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('/api/tmdb grava, remove e valida a chave do TMDB', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    srv = await subirServidor(configFile, cacheDir);

    const antes = await (await fetch(`${srv.base}/api/tmdb`)).json();
    assert.deepEqual(antes, { ok: true, configurado: false, origem: '' });

    const invalida = await postJson(`${srv.base}/api/tmdb`, { chave: 'errada' });
    assert.equal(invalida.status, 400);
    assert.equal((await invalida.json()).ok, false);

    const salva = await postJson(`${srv.base}/api/tmdb`, { chave: CHAVE_V3 });
    assert.equal(salva.status, 200);
    assert.deepEqual(await salva.json(), { ok: true, configurado: true });

    const gravado = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(gravado.tmdbApiKey, CHAVE_V3);

    const depois = await (await fetch(`${srv.base}/api/tmdb`)).json();
    assert.deepEqual(depois, { ok: true, configurado: true, origem: 'config' });

    const removida = await postJson(`${srv.base}/api/tmdb`, { chave: '' });
    assert.equal(removida.status, 200);
    assert.deepEqual(await removida.json(), { ok: true, configurado: false });
    const semChave = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(semChave.tmdbApiKey, undefined);
  } finally {
    if (srv) await parar(srv.child);
    limparDir(dir);
  }
});

test('/api/vod/cast valida tipo e id antes de consultar o TMDB', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  let srv = null;
  try {
    srv = await subirServidor(configFile, cacheDir);

    const semId = await fetch(`${srv.base}/api/vod/cast?tipo=movie`);
    assert.equal(semId.status, 400);

    const idRuim = await fetch(`${srv.base}/api/vod/cast?tipo=movie&tmdb=abc`);
    assert.equal(idRuim.status, 400);

    const tipoRuim = await fetch(`${srv.base}/api/vod/cast?tipo=canal&tmdb=123`);
    assert.equal(tipoRuim.status, 400);

    // Sem chave configurada a rota explica o que falta (503 + codigo), sem
    // sair para a internet.
    const semChave = await fetch(`${srv.base}/api/vod/cast?tipo=movie&tmdb=123`);
    assert.equal(semChave.status, 503);
    const corpo = await semChave.json();
    assert.equal(corpo.ok, false);
    assert.equal(corpo.codigo, 'tmdb_sem_chave');

    const metodo = await fetch(`${srv.base}/api/vod/cast`, { method: 'POST' });
    assert.equal(metodo.status, 405);
  } finally {
    if (srv) await parar(srv.child);
    limparDir(dir);
  }
});

test('config.json com chave TMDB invalida entra em modo bloqueado', async () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const cacheDir = path.join(dir, 'cache');
  fs.writeFileSync(configFile, JSON.stringify({ tmdbApiKey: 'nao-valida' }), 'utf8');
  let srv = null;
  try {
    srv = await subirServidor(configFile, cacheDir);
    const status = await (await fetch(`${srv.base}/api/tmdb`)).json();
    assert.equal(status.configurado, false);
    // O servidor continua de pe (o elenco em texto funciona); so' a gravacao
    // da chave fica bloqueada junto com o resto do config.
    const salvar = await postJson(`${srv.base}/api/tmdb`, { chave: CHAVE_V3 });
    assert.equal(salvar.status, 423);
  } finally {
    if (srv) await parar(srv.child);
    limparDir(dir);
  }
});
