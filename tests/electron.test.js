import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  MAX_LOG_BYTES,
  redigirLog,
  rotacionarLog,
  anexarLog,
  criarColetorLog,
  portaLivre,
  escolherPortaLivre,
} = require('../electron/helpers.cjs');

function limparDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ok */ }
}

test('redigirLog mascara usuario/senha e query sensivel de URLs', () => {
  const texto = redigirLog(
    '[erro] GET http://user:segredo@painel.example:8080/get.php?username=joao&password=1234&type=m3u_plus falhou',
  );
  assert.doesNotMatch(texto, /segredo|joao|1234/);
  assert.match(texto, /username=\*\*\*&password=\*\*\*/);
  assert.match(texto, /painel\.example:8080/);
  assert.match(texto, /type=m3u_plus/);
});

test('redigirLog mascara credenciais no caminho Xtream e em URL percent-encoded', () => {
  const direta = redigirLog('proxy http://host:8080/live/joao/1234/99.ts');
  assert.doesNotMatch(direta, /joao|1234/);
  assert.match(direta, /\/live\/.+\/99\.ts/);

  const codificada = redigirLog(
    '/api/proxy?url=http%3A%2F%2Fhost%2Fget.php%3Fusername%3Djoao%26password%3D1234%26type%3Dm3u',
  );
  assert.doesNotMatch(codificada, /joao|1234/);
  assert.match(codificada, /type%3Dm3u/);

  const caminhoCodificado = redigirLog('url=http%3A%2F%2Fhost%2Flive%2Fjoao%2F1234%2F7.ts');
  assert.doesNotMatch(caminhoCodificado, /joao|1234/);
});

test('redigirLog preserva linhas comuns do servidor', () => {
  const linha = '[erro] fetch failed: connect ECONNREFUSED 127.0.0.1:8080';
  assert.equal(redigirLog(linha), linha);
});

test('rotacionarLog guarda o arquivo anterior como .1 ao passar do teto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nox-log-'));
  const log = path.join(dir, 'server.log');
  try {
    fs.writeFileSync(log, 'abc');
    assert.equal(rotacionarLog(log, 10), false);
    assert.equal(fs.readFileSync(log, 'utf8'), 'abc');

    fs.writeFileSync(log, '0123456789AB');
    assert.equal(rotacionarLog(log, 10), true);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.readFileSync(`${log}.1`, 'utf8'), '0123456789AB');

    // Uma nova rotacao substitui o .1 antigo.
    fs.writeFileSync(log, 'novo-conteudo-grande');
    assert.equal(rotacionarLog(log, 10), true);
    assert.equal(fs.readFileSync(`${log}.1`, 'utf8'), 'novo-conteudo-grande');
  } finally {
    limparDir(dir);
  }
});

test('anexarLog redige e rotaciona; coletor junta linha partida entre chunks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nox-log-'));
  const log = path.join(dir, 'server.log');
  try {
    assert.equal(
      anexarLog(log, 'erro em http://host/get.php?username=joao&password=1234&type=m3u\n', 1024),
      true,
    );
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /joao|1234/);

    const coletor = criarColetorLog(log, 1024);
    coletor.write(Buffer.from('linha http://host/live/jo'));
    coletor.write('ao/1234/9.ts\nsegunda linha\n');
    coletor.write('sem quebra');
    coletor.end();
    const conteudo = fs.readFileSync(log, 'utf8');
    assert.doesNotMatch(conteudo, /joao|1234/);
    assert.match(conteudo, /segunda linha/);
    assert.match(conteudo, /sem quebra/);

    // Estoura o teto: vira server.log.1 e o principal comeca limpo.
    fs.appendFileSync(log, 'x'.repeat(1025));
    anexarLog(log, 'depois da rotacao\n', 1024);
    assert.equal(fs.existsSync(`${log}.1`), true);
    assert.equal(fs.readFileSync(log, 'utf8'), 'depois da rotacao\n');
    assert.equal(MAX_LOG_BYTES, 5 * 1024 * 1024);
  } finally {
    limparDir(dir);
  }
});

test('portaLivre detecta porta ocupada e escolherPortaLivre acha a proxima', async () => {
  const ocupada = net.createServer();
  await new Promise((resolve) => ocupada.listen(0, '127.0.0.1', resolve));
  const porta = ocupada.address().port;
  try {
    assert.equal(await portaLivre('127.0.0.1', porta), false);
    const livre = await escolherPortaLivre('127.0.0.1', porta, 20);
    assert.notEqual(livre, porta);
    assert.ok(livre >= porta + 1 && livre <= porta + 20);
    assert.equal(await portaLivre('127.0.0.1', livre), true);
  } finally {
    await new Promise((resolve) => ocupada.close(resolve));
  }
});
