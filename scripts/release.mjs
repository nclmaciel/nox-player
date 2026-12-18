#!/usr/bin/env node
/**
 * Publica uma nova release no GitHub a partir da versao do package.json.
 *
 *   1. confere que nao ha alteracoes nao commitadas;
 *   2. roda a suite de testes;
 *   3. cria a tag v<version> (se nao existir) e envia ao GitHub;
 *   4. build (NSIS) + upload para a release, com os nomes de arquivo que o
 *      electron-updater espera (latest.yml incluso). O token do GitHub vem do
 *      Git Credential Manager — o mesmo usado pelo `git push` — e nunca e
 *      gravado em disco nem impresso.
 *
 * Uso (depois de dar o bump de versao no package.json e commitar):
 *
 *   npm run release
 *
 * A release sai com o tag da versao, ex.: v1.2.6. Os assets sao o instalador
 * NSIS, o .blockmap e o latest.yml (necessarios para o auto-update).
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, opts = {}) => execSync(cmd, { cwd: root, stdio: 'inherit', shell: true, ...opts });
const out = (cmd) => execSync(cmd, { cwd: root, encoding: 'utf8', shell: true }).trim();
const falha = (msg) => { console.error(`\nERRO: ${msg}`); process.exit(1); };

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tag = `v${pkg.version}`;
console.log(`>> Publicando ${tag} (repo: nclmaciel/nox-player)`);

// 1. Arvore de trabalho limpa: a release precisa sair de um commit conhecido.
const sujo = out('git status --porcelain');
if (sujo) falha(`ha alteracoes nao commitadas:\n${sujo}\nCommite antes de publicar.`);

// 2. Testes precisam passar antes de qualquer coisa ir para as ruas.
console.log('>> Rodando os testes...');
try {
  run('npm test');
} catch {
  falha('os testes falharam; nada foi publicado.');
}

// 3. Tag local + remota (se ja existir, segue o fluxo).
const tagsLocais = out('git tag --list').split(/\r?\n/).filter(Boolean);
if (!tagsLocais.includes(tag)) {
  console.log(`>> Criando tag ${tag}`);
  run(`git tag ${tag}`);
}
const remotas = out('git ls-remote --tags origin');
if (!remotas.includes(`refs/tags/${tag}`)) {
  console.log(`>> Enviando tag ${tag} para o GitHub`);
  run(`git push origin ${tag}`);
}

// 4. Token do GitHub via Git Credential Manager (o mesmo do git push).
let token = '';
try {
  const cred = execSync('git credential fill', {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    shell: true,
  });
  token = (cred.match(/^password=(.+)$/m) || [null, ''])[1].trim();
} catch { /* git fora do PATH ou sem credencial salva */ }
if (!token) {
  falha('nao foi possivel obter o token do GitHub via "git credential fill".\nFaca um "git push" antes (o Git Credential Manager guarda a credencial)\nou defina GH_TOKEN no ambiente.');
}

// 5. Build + publish. O electron-builder publica no GitHub configurado em
//    package.json ("build.publish") e nomeia os assets como o latest.yml manda.
console.log('>> Build + upload (isso leva alguns minutos)...');
run('electron-builder --publish always', { env: { ...process.env, GH_TOKEN: token } });

console.log(`\nPublicado: https://github.com/nclmaciel/nox-player/releases/tag/${tag}`);
