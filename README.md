# Nox Player

Player de IPTV **para desktop** (Windows), feito em Electron. O usuário informa
a própria playlist **M3U/M3U_plus por URL** e o app baixa, indexa e toca os
canais — sem conta, sem conteúdo embutido e sem enviar nada para nenhum
servidor nosso.

```
npm install          # uma vez
npm run desktop      # abre o app
npm test             # 173 testes (node:test, sem framework)
npm run desktop:dist # gera o instalador em dist-electron/
```

## Por que é um app de mesa e não um site

Provedores de IPTV costumam **bloquear redes de datacenter** (Cloudflare,
Vercel/AWS): o pedido sai de lá e o painel responde `404`/`403` em vez do
conteúdo. Somando os outros dois bloqueios do navegador, um site publicado não
consegue falar com a maioria dos painéis:

| Barreira | No navegador | No app |
|---|---|---|
| Sem CORS no `get.php` (M3U) | o JS não lê a playlist | `node:http` lê normal |
| Playlist só em HTTP | *mixed content* dentro de página HTTPS | a tela local é HTTP |
| IP de datacenter bloqueado | 404/403 | sai pelo **IP residencial de quem assina** |

O app embala o mesmo player web (`public/`) e o mesmo servidor (`server.js`) —
a diferença é **quem faz a requisição**.

## Como funciona

```
electron/main.cjs   casca: sobe o servidor como processo filho e abre a janela
electron/helpers.cjs porta livre, rotação e redação do server.log (testável)
server.js           Node: baixa a playlist/EPG, indexa, expõe /api/* e faz o
                    proxy dos streams (CORS, Range, reconexão de MPEG-TS)
lib/                parser de M3U, categorias Xtream, VOD, EPG (XMLTV), proxy
public/             a interface (index.html, css/, js/, img/, vendor/)
tests/              node:test
```

- O servidor escuta em `127.0.0.1:4300` (se a 4300 estiver ocupada, tenta
  4301..4309; `PORT` fixa outra porta) — só na máquina de quem assina.
- O binário do Electron também roda como Node (`ELECTRON_RUN_AS_NODE`), então
  quem instala **não precisa ter o Node**.
- Cache e PIN ficam em `%APPDATA%\nox-player\` (`cache/`, `config.json`,
  `server.log`), nunca na pasta de instalação. O `server.log` rotaciona ao
  passar de 5 MB e mascara usuário/senha de URLs antes de gravar.
- Quem vem de uma versão antiga: até a 1.2.3 a pasta se chamava
  `%APPDATA%\iptv-player\` (o nome vinha do `package.json`). A primeira
  execução desta versão copia a pasta inteira para o nome novo — PIN, cache,
  favoritos e histórico — e a antiga **fica onde está, como backup**; só é
  segura apagar depois.

## Usando

1. Abra o app e clique na **engrenagem** (ao lado de *Séries*) para abrir as
   Configurações; no card **Playlists**, clique em **+** (Adicionar playlist).
2. Cole a URL do seu provedor, por exemplo
   `http://meuprovedor.com/get.php?username=USUARIO&password=SENHA&type=m3u_plus`.
3. **Usar**. A URL (com usuário e senha) fica **somente** no seu computador.

Para experimentar sem provedor nenhum, use a playlist de demonstração que o
próprio app gera (três canais públicos da internet, com EPG):

```
http://127.0.0.1:4300/demo/demo.m3u
http://127.0.0.1:4300/demo/epg.xml
```

A demo fica desligada no app instalado (`NOX_DEMO=0`); em `npm start` e
`npm run desktop` ela continua disponível.

**Controle dos pais:** as categorias adultas ficam trancadas. O PIN (4 dígitos)
é guardado como hash scrypt (com sal) em `%APPDATA%\nox-player\config.json`;
o padrão é `0000`. Se o `config.json` e o backup `.bak` estiverem corrompidos,
o controle dos pais bloqueia tudo (fail-closed) até o arquivo ser corrigido ou
removido.

**Fotos do elenco (opcional):** a API do provedor manda o elenco como texto.
Para ver os retratos dos atores nos detalhes de filmes e séries, configure uma
chave do [TMDB](https://www.themoviedb.org/) (conta gratuita → *Settings →
API*): cole a chave v3 (ou o read access token v4) em **Configurações → Fotos
do elenco**. A chave fica no `config.json` deste computador; a alternativa é a
variável `TMDB_API_KEY`. Sem chave, os detalhes continuam mostrando o elenco em
texto.

### Bandeja do sistema

O **X** da janela **encerra o app** (e o servidor local junto). Quem prefere
deixar o player na bandeja, com o servidor no ar, pode minimizar para lá pelo
menu **Ver → Minimizar para a bandeja** — aí o próximo play abre mais rápido.
Para reabrir: ícone da bandeja. Para sair de verdade: menu da bandeja → **Sair**,
ou **Arquivo → Sair** (Alt+F4).

Quem preferir que o app suba já escondido, em vez de abrir a janela:

```bash
npm run desktop -- --tray     # ou NOX_START_HIDDEN=1
```

## Configuração

| Variável | Efeito |
|---|---|
| `PORT` | porta do servidor local (padrão: primeira livre entre `4300` e `4309`; define para forçar uma porta) |
| `HOST` | interface de escuta (padrão `127.0.0.1`) |
| `NOX_DEMO` | `0` desliga a playlist/EPG de demonstração (automático no app instalado) |
| `NOX_CACHE_DIR` | onde ficam as playlists baixadas (padrão `.cache/`) |
| `NOX_CONFIG` | caminho do `config.json` |
| `NOX_TOKEN` | token de sessão da API local (gerado sozinho no primeiro uso, salvo no `config.json`) |
| `TMDB_API_KEY` | chave v3 ou read access token v4 do TMDB: liga as fotos do elenco nos detalhes (opcional; tem prioridade sobre a chave salva) |
| `ALLOW_PRIVATE_TARGETS` | `1` desliga o filtro anti-SSRF (permite stream em IPs privados, p.ex. um NAS) |

## Segurança da API local

O servidor só escuta em `127.0.0.1` e exige, em toda rota `/api/*`, um token de
sessão (cookie `SameSite=Strict`, gerado no primeiro uso e guardado no
`config.json`). Páginas de terceiros abertas no navegador **não** conseguem
ler nem disparar a API — nem mesmo sabendo a porta. Para `HOST=0.0.0.0`
(acessar de outro aparelho na rede) o mesmo mecanismo vale: quem não abriu o
app não tem o cookie. Ainda assim, prefira redes confiáveis: o PIN parental é
de 4 dígitos (com limite de 5 tentativas por minuto) e o tráfego não é
criptografado.

Exemplo (porta diferente, acesso pela rede de casa):

```bash
PORT=4301 HOST=0.0.0.0 npm run desktop
```

## Publicar para outras pessoas

```bash
npm run desktop:dir    # só gera a pasta dist-electron/win-unpacked (teste)
npm run desktop:dist   # gera o instalador (NSIS) em dist-electron/
npm run release        # bump -> testes -> tag -> build -> publica a release no GitHub
```

**Caminho recomendado — release pela CI.** Todo push para `main` roda os testes
(`.github/workflows/ci.yml`). Para publicar:

1. Atualize `version` no `package.json` (ex.: `1.2.6`) e faça commit na `main`.
2. Crie e envie a tag: `git tag v1.2.6 && git push origin v1.2.6`.
3. O workflow `release.yml` roda os testes e publica a release no GitHub com o
   `GITHUB_TOKEN` do próprio Actions (instalador NSIS + `latest.yml`, com os
   nomes que o auto-update espera).

**Alternativa local — `npm run release`**: mesma sequência na sua máquina.
Confere a árvore limpa, roda os testes, cria/envia a tag e publica. O token do
GitHub vem do Git Credential Manager — o mesmo do `git push` — e não é salvo em
lugar nenhum.

**Assinatura de código e aviso do SmartScreen.** Hoje as builds saem sem
certificado de assinatura, então o Windows pode exibir "O Windows protegeu o
seu PC" / editor desconhecido. É esperado: clique em **Mais informações →
Executar assim mesmo**. Para conferir a integridade do instalador baixado,
calcule o SHA-256 no PowerShell e compare com o hash divulgado junto da
release (o `latest.yml` da release também traz o sha512 usado pelo auto-update):

```powershell
Get-FileHash .\Nox-Player-Setup.exe -Algorithm SHA256
```

Se um dia houver certificado, adicione `CSC_LINK` (o `.pfx`/`.p12` em base64) e
`CSC_KEY_PASSWORD` com a senha dele nos secrets do repositório; o
`electron-builder` passa a assinar automaticamente, sem mudar o código. Sem
certificado, prefira sempre a release via CI (build limpo e reproduzível) em
vez de builds manuais.

**Limite que o app não resolve:** a maioria dos painéis libera **1 conexão
simultânea por conta** (`max_connections`). Cada pessoa precisa da **própria**
playlist; duas pessoas assistindo ao mesmo tempo derruba uma da outra — isso é
do provedor, não do app. Se o painel amarrou a conta ao IP de quem a criou, o
app instalado em outra casa vai tomar o mesmo `404`: peça a liberação ao
provedor.

## Quando algo não abre

1. Olhe `%APPDATA%\nox-player\server.log` — se o servidor não subiu, o motivo
   está ali (as mensagens mascaram credenciais de URL). A porta padrão é a
   primeira livre entre `4300` e `4309`; `PORT=4301` força uma específica.
2. `npm test` precisa estar verde: são 173 testes do servidor, do parser, do
   player e dos utilitários do Electron.
3. Provedor fora do ar: o carregamento falha com o motivo do erro e o app
   continua utilizável. A playlist e o EPG baixados ficam em cache no disco
   (com checksum); se o provedor estiver indisponível, o app reaproveita o
   cache válido do dia e avisa que os dados podem estar desatualizados.
4. Se o servidor do app cair depois de iniciado, o Electron o recoloca no ar
   sozinho e recarrega a janela; se não conseguir, mostra o caminho do log.