/**
 * Parser de EPG no formato XMLTV.
 *
 * O provedor de teste entrega 1.013 canais e ~42 mil programas. Varios
 * elementos <channel> compartilham o mesmo id (variacoes FHD/HD/SD do mesmo
 * canal), e o `id` pode vir vazio. Por isso o indice guarda duas coisas:
 *   - byId:      id do canal -> lista de programas
 *   - idByName:  nome de exibicao normalizado -> id do canal
 * A ligacao com a playlist (que nao tem tvg-id) e feita pelo nome.
 */
import { decodeXmlEntities, normalizeText, stripQuality, tick } from './util.js';

/** Percorre blocos <tag>...</tag> sem montar arvore DOM. */
function forEachBlock(text, tag, callback) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let pos = 0;
  for (;;) {
    const start = text.indexOf(open, pos);
    if (start === -1) return;
    const gt = text.indexOf('>', start);
    if (gt === -1) return;
    const end = text.indexOf(close, gt);
    if (end === -1) return;
    callback(text.slice(start, gt + 1), text.slice(gt + 1, end));
    pos = end + close.length;
  }
}

/**
 * Versao assincrona de `forEachBlock`.
 *
 * O parser de XMLTV e sincrono: num arquivo de ~42 mil programas ele segura o
 * event loop por segundos, e o proxy de stream (que roda no MESMO processo)
 * deixa de responder no meio desse intervalo — o video engasga. Aqui o loop
 * cede a thread a cada `PAUSA_BLOCOS` blocos, mantendo o `/api/proxy` vivo.
 *
 * O callback pode devolver `true` para interromper a leitura.
 */
const PAUSA_BLOCOS = 2000;

async function forEachBlockAsync(text, tag, callback) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let pos = 0;
  let blocos = 0;
  for (;;) {
    const start = text.indexOf(open, pos);
    if (start === -1) return;
    const gt = text.indexOf('>', start);
    if (gt === -1) return;
    const end = text.indexOf(close, gt);
    if (end === -1) return;
    if (await callback(text.slice(start, gt + 1), text.slice(gt + 1, end))) return;
    pos = end + close.length;
    blocos += 1;
    if (blocos % PAUSA_BLOCOS === 0) await tick();
  }
}

const attrRes = new Map();
function attr(attrs, name) {
  let re = attrRes.get(name);
  if (!re) {
    re = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i');
    attrRes.set(name, re);
  }
  const match = re.exec(attrs);
  return match ? match[1] : '';
}

const tagTextRes = new Map();
function tagText(body, tag) {
  let re = tagTextRes.get(tag);
  if (!re) {
    re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
    tagTextRes.set(tag, re);
  }
  const match = re.exec(body);
  if (!match) return '';
  return decodeXmlEntities(match[1].replace(/<[^>]+>/g, '').trim());
}

/** Converte timestamp XMLTV (20261027212500 -0300) em Date. */
export function parseXmltvTime(value) {
  if (!value) return null;
  const raw = String(value).trim();
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4}|Z)?$/.exec(raw);
  if (!match) {
    const fallback = new Date(raw);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }
  const [, year, month, day, hour, minute, second, zone] = match;
  const y = +year;
  const mo = +month - 1;
  const d = +day;
  const h = +hour;
  const mi = +minute;
  const s = second ? +second : 0;
  if (!zone) return new Date(y, mo, d, h, mi, s);
  if (zone === 'Z') return new Date(Date.UTC(y, mo, d, h, mi, s));
  const sign = zone[0] === '-' ? -1 : 1;
  const offsetMinutes = sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5)));
  return new Date(Date.UTC(y, mo, d, h, mi, s) - offsetMinutes * 60000);
}

/** Parseia o XMLTV completo, cedendo o event loop de tempos em tempos. */
export async function parseEpg(text) {
  const byId = new Map();
  const idByName = new Map();
  const idByBaseName = new Map();
  // Nome de cada id do XMLTV: usado para rejeitar tvg-ids errados da M3U
  // (o provedor as vezes coloca o id de um canal infantil num canal de esporte).
  const nameById = new Map();
  let channelCount = 0;
  let programmeCount = 0;

  // <channel>: pouco numeroso (1.013 no provedor de teste), leitura sincrona.
  forEachBlock(text, 'channel', (attrs, body) => {
    channelCount += 1;
    const id = attr(attrs, 'id');
    const name = tagText(body, 'display-name');
    if (!name) return;
    const key = normalizeText(name);
    if (id && !idByName.has(key)) idByName.set(key, id);
    const base = stripQuality(name);
    if (id && base && !idByBaseName.has(base)) idByBaseName.set(base, id);
    if (id && !nameById.has(id)) nameById.set(id, { nome: key, base });
  });

  // <programme>: ~42 mil no provedor real — aqui o loop cede a thread, senao
  // o proxy de stream para de responder durante o parse.
  await forEachBlockAsync(text, 'programme', (attrs, body) => {
    const channel = attr(attrs, 'channel');
    if (!channel) return false;
    const start = parseXmltvTime(attr(attrs, 'start'));
    if (!start) return false;
    const stop = parseXmltvTime(attr(attrs, 'stop'));
    const title = tagText(body, 'title') || 'Sem titulo';
    const desc = tagText(body, 'desc');
    const list = byId.get(channel) || [];
    list.push({ start: start.getTime(), stop: stop ? stop.getTime() : null, title, desc });
    byId.set(channel, list);
    programmeCount += 1;
    return false;
  });

  for (const list of byId.values()) list.sort((a, b) => a.start - b.start);

  return {
    byId,
    idByName,
    idByBaseName,
    nameById,
    channelCount,
    programmeCount,
    bytes: text.length,
  };
}

/** O tvg-id da M3U e' confiavel? Alguns canais vem com id de outro canal. */
function tvgIdCondiz(epg, id, nomeCanal) {
  const info = epg.nameById && epg.nameById.get(id);
  if (!info || !nomeCanal) return true;
  const nome = normalizeText(nomeCanal);
  const base = stripQuality(nomeCanal);
  if (info.nome === nome || info.base === base) return true;
  if (info.nome.includes(nome) || nome.includes(info.nome)) return true;
  const tokensEpg = new Set(info.base.split(' ').filter(Boolean));
  const tokensCanal = new Set(base.split(' ').filter(Boolean));
  let comuns = 0;
  for (const token of tokensCanal) if (tokensEpg.has(token)) comuns += 1;
  return comuns / Math.max(1, Math.min(tokensEpg.size, tokensCanal.size)) >= 0.5;
}

/** Descobre o id de EPG de um canal da playlist (por tvg-id ou por nome). */
export function epgIdFor(epg, channel) {
  if (!epg || !channel) return null;
  if (channel.tvgId && epg.byId.has(channel.tvgId) && tvgIdCondiz(epg, channel.tvgId, channel.name)) {
    return channel.tvgId;
  }
  const exact = epg.idByName.get(normalizeText(channel.name));
  if (exact) return exact;
  const base = stripQuality(channel.name);
  if (base) {
    const loose = epg.idByBaseName.get(base);
    if (loose) return loose;
  }
  return null;
}

/** Programa em andamento e o proximo de um canal. */
export function programmesFor(epg, channel, at = Date.now()) {
  const id = epgIdFor(epg, channel);
  if (!id) return { id: null, now: null, next: null, timeline: [] };
  const list = epg.byId.get(id) || [];
  let now = null;
  let next = null;
  // Janela em torno de "agora": 2h para tras, 12h para frente, limitada a 60
  // itens. Sem isso, a linha do tempo so mostraria programas do passado.
  const from = at - 2 * 60 * 60 * 1000;
  const to = at + 12 * 60 * 60 * 1000;
  const timeline = [];
  for (const programme of list) {
    const stop = programme.stop === null ? programme.start + 60_000 : programme.stop;
    if (stop < from) continue;
    if (programme.start > to) break;
    if (programme.start <= at && (programme.stop === null || programme.stop > at)) {
      now = programme;
    } else if (programme.start > at && !next) {
      next = programme;
    }
    timeline.push(programme);
    if (timeline.length >= 60) break;
  }
  return { id, now, next, timeline };
}
