// EgriKaraoke on Cloudflare: sign-in, sessions (one Durable Object each, files in R2).
// Secret: APP_PASSWORD (the producer's password).
import { DurableObject } from 'cloudflare:workers';

const MAXFILE = 95e6; // Cloudflare refuses requests over 100 MB on the free plan
const MAXROWS = 600;
const MAXEXTRAS = 8; // more backing tracks beside the beat, such as a quiet sung version
const MONTH = 2592000;
// a row's "clips" are its pieces, as [from,to] song seconds; none means all of it. A third number says how far
// a piece has been moved from where it was recorded
const stretches = (list) => (Array.isArray(list) ? list : []).slice(0, 500)
  .filter((c) => Array.isArray(c) && c[0] >= 0 && c[1] > c[0]).map((c) => [+c[0], +c[1], ...(+c[2] ? [+c[2]] : [])]);
// a stretch that has just been sung is kept, whatever was deleted there before
const withStretch = (clips, [from, to]) => clips
  .flatMap(([a, b, ...moved]) => (b <= from || a >= to ? [[a, b, ...moved]] : [...(a < from ? [[a, from, ...moved]] : []), ...(b > to ? [[to, b, ...moved]] : [])]))
  .concat([[from, to]]).sort((x, y) => x[0] - y[0]);
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const enc = new TextEncoder();
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const hash = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode('srt-timer:' + s)));
const random = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const fail = (status, error) => Response.json({ error }, { status });
const cookie = (request, name) => (request.headers.get('cookie') || '').split(/;\s*/)
  .find((c) => c.startsWith(name + '='))?.slice(name.length + 1) || '';
const setCookie = (url, name, value) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MONTH}${url.protocol === 'https:' ? '; Secure' : ''}`;
const redirect = (location, setting) => new Response(null, { status: 303, headers: { location, 'set-cookie': setting } });

const page = (msg = '', status = 200) => new Response(
  `<!doctype html><html lang=hu><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Bejelentkezés</title>
<link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;600&display=swap" rel="stylesheet">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at 50% 20%,#33565e,#0b1215 55%,#000) #000;color:#f2f2f3;font:15px "Inter Tight",system-ui,sans-serif}
form{display:grid;gap:12px;width:min(320px,86vw);padding:28px 24px;border-radius:18px;border:1px solid #ffffff14;background:#1e2023d9}
h1{margin:0 0 4px;font-size:19px;text-align:center}input,button{padding:12px 14px;border-radius:10px;border:1px solid #ffffff14;background:#0008;color:inherit;font:inherit}
button{background:#ffc79c;color:#2a1204;border:0;font-weight:600;cursor:pointer}p{margin:0;color:#ff8078;min-height:1em;text-align:center}</style>
<form method=post action="/"><h1>EgriKaraoke</h1><input type=password name=password placeholder=Jelszó aria-label=Jelszó autofocus required><button>Belépés</button><p>${msg}</p></form>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

// What helps two browsers find each other for a call. The free STUN server is enough on most networks. With a TURN key
// of the account (secrets TURN_KEY_ID and TURN_API_TOKEN) calls also get through networks that block direct ones
const STUN = [{ urls: 'stun:stun.cloudflare.com:3478' }];
async function iceServers(env) {
  if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) return STUN;
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      { method: 'POST', headers: { authorization: 'Bearer ' + env.TURN_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 86400 }) });
    if (!res.ok) throw Error('status ' + res.status);
    const given = [(await res.json()).iceServers].flat();
    // browsers block port 53
    return given.map((s) => ({ ...s, urls: [s.urls].flat().filter((u) => !/:53(\?|$)/.test(u)) })).filter((s) => s.urls.length);
  } catch (e) {
    console.log('TURN credentials failed:', e.message);
    return STUN;
  }
}

const stub = (env, id) => env.SESSION.get(env.SESSION.idFromName(id));
// asks a session something on behalf of this request; who is asking travels in headers only the worker sets
function forward(env, id, path, request, producer, key) {
  const headers = new Headers(request.headers);
  headers.set('x-session', id);
  headers.set('x-producer', producer ? '1' : '');
  headers.set('x-key', key);
  return stub(env, id).fetch(new Request('https://session' + path, { method: request.method, headers, body: request.body }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (!env.APP_PASSWORD) return new Response('APP_PASSWORD is not set', { status: 500 });
    // another website must not be able to act with a signed-in visitor's cookies
    const origin = request.headers.get('origin');
    if (origin && new URL(origin).host !== url.host && (request.method !== 'GET' || request.headers.get('upgrade')))
      return fail(403, 'Hibás eredet');
    const token = await hash(env.APP_PASSWORD);
    const producer = cookie(request, 'auth') === token;

    // the singer's invite link: it opens one session and nothing else
    if (path === '/join') {
      const id = url.searchParams.get('s') || '', key = url.searchParams.get('k') || '';
      if (!/^[0-9a-f]{16}$/.test(id) || !/^[0-9a-f]{32}$/.test(key)) return new Response('Ez a meghívólink nem érvényes', { status: 404 });
      const ok = (await forward(env, id, '/check', new Request(url), false, key)).ok;
      if (!ok) return new Response('Ez a meghívólink már nem érvényes', { status: 404 });
      return redirect('/?s=' + id, setCookie(url, 'singer', id + '.' + key));
    }
    if (path === '/' && request.method === 'POST') {
      const given = (await request.formData()).get('password') || '';
      if ((await hash(String(given))) !== token) return page('Hibás jelszó', 401);
      return redirect('/', setCookie(url, 'auth', token));
    }
    if (path === '/logout') return redirect('/', setCookie(url, 'auth', '').replace(/Max-Age=\d+/, 'Max-Age=0'));

    const [singerId, singerKey = ''] = cookie(request, 'singer').split('.');
    const m = path.match(/^\/api\/sessions\/([0-9a-f]{16})(\/.*)?$/);
    if (m) {
      const [, id, rest = ''] = m;
      if (!producer && singerId !== id) return fail(401, 'Nem vagy bejelentkezve ebbe a munkamenetbe');
      return forward(env, id, rest || '/', request, producer, singerId === id ? singerKey : '');
    }
    // the producer's sessions: each one has its files under its own id, so storage itself is the list
    if (path === '/api/sessions' && request.method === 'GET') {
      if (!producer) return fail(401, 'A munkameneteket csak a producer láthatja');
      const ids = [];
      let cursor;
      do {
        const listed = await env.FILES.list({ delimiter: '/', cursor });
        ids.push(...listed.delimitedPrefixes.map((p) => p.slice(0, -1)).filter((p) => /^[0-9a-f]{16}$/.test(p)));
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      return Response.json({ ids }, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/api/sessions' && request.method === 'POST') {
      if (!producer) return fail(401, 'Munkamenetet csak a producer hozhat létre');
      const id = random(8), key = random(16);
      await forward(env, id, '/create', new Request(url, { method: 'POST' }), true, key);
      return Response.json({ id, key });
    }
    if (path.startsWith('/api/')) return fail(404, 'Nem található');

    if (producer) return env.ASSETS.fetch(request);
    if (singerId && (path.endsWith('.js') || (path === '/' && url.searchParams.get('s') === singerId))
        && (await forward(env, singerId, '/check', new Request(url), false, singerKey)).ok)
      return env.ASSETS.fetch(request);
    return page();
  },
};

// One session: lyrics, beat, vocal rows with their recordings, and the two connected browsers.
export class Session extends DurableObject {
  async fetch(request) {
    const { pathname: path } = new URL(request.url), method = request.method, h = request.headers;
    const store = this.ctx.storage, files = this.env.FILES;
    const id = h.get('x-session'), producer = h.get('x-producer') === '1', key = h.get('x-key');
    let meta = await this.meta();
    if (path === '/create') {
      await store.put('meta', { keyHash: await hash(key), key, name: '', beat: null, rows: [], selected: null, takes: [], created: Date.now() });
      return new Response('ok');
    }
    if (!meta) return fail(404, 'Ez a munkamenet nem létezik');
    if (!producer && (await hash(key)) !== meta.keyHash) return fail(401, 'Nem vagy bejelentkezve ebbe a munkamenetbe');
    const prefix = id + '/';
    const save = () => store.put('meta', meta);
    const tooBig = () => !(Number(h.get('content-length')) > 0 && Number(h.get('content-length')) <= MAXFILE);
    const rows = () => ({ rows: meta.rows, selected: meta.selected, takes: meta.takes, markers: meta.markers || [], beatMute: !!meta.beatMute, extras: meta.extras || [], beatVol: meta.beatVol ?? 100, beatPan: meta.beatPan ?? 0 });
    const info = () => ({ name: meta.name, beat: meta.beat, duration: meta.duration, ...rows(), producer, key: producer ? meta.key : undefined });
    const stored = async () => {
      const objects = [];
      let cursor;
      do {
        const listed = await files.list({ prefix, cursor });
        objects.push(...listed.objects);
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      return objects;
    };
    // saves, and tells both browsers how the rows look now
    const changed = async () => { await save(); this.send({ type: 'rows', ...rows() }); };
    const file = async (name, type) => {
      const o = await files.get(prefix + name);
      return o ? new Response(o.body, { headers: { 'content-type': type, 'content-length': String(o.size), 'cache-control': 'no-store' } })
        : fail(404, 'A fájl nem található');
    };

    if (path === '/check') return new Response('ok');
    if (path === '/ice' && method === 'GET') return Response.json({ iceServers: await iceServers(this.env) }, { headers: { 'cache-control': 'no-store' } });
    if (path === '/ws') {
      if (h.get('upgrade') !== 'websocket') return fail(426, 'WebSocket-kapcsolat szükséges');
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [producer ? 'producer' : 'singer']);
      this.peers();
      if (producer) { meta.opened = Date.now(); await save(); }
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === '/' && method === 'GET') return Response.json({ ...info(), lyrics: (await store.get('lyrics')) || null });
    if (path === '/' && method === 'DELETE') {
      if (!producer) return fail(403, 'Munkamenetet csak a producer törölhet');
      // everything under the session's id, so nothing is left to show up in the list again
      const names = (await stored()).map((o) => o.key);
      while (names.length) await files.delete(names.splice(0, 1000));
      this.ctx.getWebSockets().forEach((ws) => ws.close(4000, 'Session deleted'));
      await store.deleteAll();
      return new Response('ok');
    }
    // what the dashboard shows of a session. Sessions from before dates were noted take them from their files
    if (path === '/summary' && method === 'GET') {
      if (!producer) return fail(403, 'A munkameneteket csak a producer láthatja');
      const objects = await stored(), times = objects.map((o) => o.uploaded.getTime());
      const created = meta.created || (times.length ? Math.min(...times) : 0);
      return Response.json({
        name: meta.name, file: meta.beat?.name || '', rows: meta.rows.length, recorded: meta.takes.length, duration: meta.duration || 0,
        size: objects.reduce((sum, o) => sum + o.size, 0), created, opened: meta.opened || Math.max(created, ...times),
        singer: this.ctx.getWebSockets('singer').length > 0, key: meta.key,
      }, { headers: { 'cache-control': 'no-store' } });
    }
    if ((path === '/name' || path === '/duration') && method === 'PUT') {
      if (!producer) return fail(403, 'A munkamenetet csak a producer módosíthatja');
      const body = await request.json().catch(() => null);
      meta = await this.meta();
      if (path === '/duration') meta.duration = Math.max(0, +body?.duration || 0);
      else {
        const name = String(body?.name || '').trim().slice(0, 200);
        if (!name) return fail(400, 'A munkamenetnek nevet kell adni');
        meta.name = name;
      }
      await save();
      return new Response('ok');
    }
    if (path === '/lyrics' && method === 'PUT') {
      if (!producer) return fail(403, 'A dalszöveget csak a producer módosíthatja');
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.data?.words)) return fail(400, 'Hiányzik a dalszöveg');
      await store.put('lyrics', body.data);
      meta.name = String(body.name || '').slice(0, 200); await save();
      this.send({ type: 'reload' });
      return new Response('ok');
    }
    if (path === '/beat') {
      if (method === 'GET') return file('beat', meta.beat?.type || 'audio/mpeg');
      if (method !== 'PUT') return fail(405, 'PUT kérés szükséges');
      if (!producer) return fail(403, 'Az alapot csak a producer módosíthatja');
      if (tooBig()) return fail(413, 'Az alap túl nagy');
      await files.put(prefix + 'beat', request.body);
      meta = await this.meta();
      meta.beat = { name: decodeURIComponent(h.get('x-name') || 'beat.mp3').slice(0, 200), type: h.get('content-type') || 'audio/mpeg' };
      await save();
      return new Response('ok');
    }
    // more backing tracks, heard with the beat: each is a file of its own, with its own mute, volume and pan
    const extra = path.match(/^\/extras\/(\d{1,16})$/);
    if (extra) {
      const extraId = +extra[1], name = 'extra-' + extraId;
      if (method === 'GET') return file(name, (meta.extras || []).find((x) => x.id === extraId)?.type || 'audio/mpeg');
      if (!producer) return fail(403, 'A kísérősávokat csak a producer módosíthatja');
      if (method === 'PUT') {
        if (tooBig()) return fail(413, 'A fájl túl nagy');
        if (!(meta.extras || []).some((x) => x.id === extraId) && (meta.extras || []).length >= MAXEXTRAS) return fail(400, 'Túl sok kísérősáv van');
        await files.put(prefix + name, request.body);
        meta = await this.meta();
        const list = meta.extras || [], old = list.find((x) => x.id === extraId);
        const entry = { ...old, id: extraId, name: decodeURIComponent(h.get('x-name') || 'audio').slice(0, 200), type: h.get('content-type') || 'audio/mpeg', v: Date.now() };
        meta.extras = old ? list.map((x) => (x === old ? entry : x)) : [...list, entry];
        await changed();
        return Response.json({ v: entry.v });
      }
      if (method === 'DELETE') {
        await files.delete(prefix + name);
        meta = await this.meta();
        meta.extras = (meta.extras || []).filter((x) => x.id !== extraId);
        await changed();
        return new Response('ok');
      }
    }
    const row = path.match(/^\/rows\/(\d{1,16})$/);
    if (row) {
      if (!producer) return fail(403, 'A sávokat csak a producer módosíthatja');
      const rowId = +row[1];
      if (method === 'PUT') {
        // creates the row, below `after`, or renames it
        const body = await request.json().catch(() => null);
        const name = String(body?.name || '').trim().slice(0, 100);
        if (!name) return fail(400, 'A sávnak nevet kell adni');
        meta = await this.meta();
        const found = meta.rows.find((r) => r.id === rowId);
        if (found) found.name = name;
        else {
          if (meta.rows.length >= MAXROWS) return fail(400, 'Túl sok sáv van a munkamenetben');
          const at = meta.rows.findIndex((r) => r.id === body.after);
          meta.rows.splice(at < 0 ? meta.rows.length : at + 1, 0, { id: rowId, name });
          meta.selected = rowId;
        }
        await changed();
        return new Response('ok');
      }
      if (method === 'DELETE') {
        await files.delete([prefix + 'take-' + rowId, prefix + 'peaks-' + rowId]);
        meta = await this.meta();
        const at = meta.rows.findIndex((r) => r.id === rowId);
        if (at >= 0) meta.rows.splice(at, 1);
        meta.takes = meta.takes.filter((t) => t.id !== rowId);
        if (meta.selected === rowId) meta.selected = meta.rows[Math.min(at, meta.rows.length - 1)]?.id ?? null;
        await changed();
        return new Response('ok');
      }
    }
    // which rows are heard, and whether the beat is
    if (path === '/mix' && method === 'PUT') {
      if (!producer) return fail(403, 'Sávot csak a producer némíthat');
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.rows)) return fail(400, 'Hiányoznak a sávok');
      meta = await this.meta();
      if (typeof body.beat === 'boolean') meta.beatMute = body.beat;
      for (const change of body.rows) {
        const found = meta.rows.find((r) => r.id === change?.id);
        if (found) Object.assign(found, { mute: !!change.mute, solo: !!change.solo });
        else { const extra = (meta.extras || []).find((x) => x.id === change?.id); if (extra) extra.mute = !!change.mute; }
      }
      await changed();
      return new Response('ok');
    }
    // the colour of rows, 1 to 10, or none
    if (path === '/colors' && method === 'PUT') {
      if (!producer) return fail(403, 'Sávot csak a producer színezhet');
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.rows)) return fail(400, 'Hiányoznak a sávok');
      meta = await this.meta();
      for (const change of body.rows) {
        const found = meta.rows.find((r) => r.id === change?.id);
        if (!found) continue;
        if (Number.isInteger(change.color) && change.color >= 1 && change.color <= 10) found.color = change.color;
        else delete found.color;
      }
      await changed();
      return new Response('ok');
    }
    // the volume of rows in percent (0 to 200) and their place between left and right (-100 to 100)
    if (path === '/levels' && method === 'PUT') {
      if (!producer) return fail(403, 'Sávot csak a producer keverhet');
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.rows)) return fail(400, 'Hiányoznak a sávok');
      meta = await this.meta();
      const within = (x, low, high, rest) => (Number.isFinite(x) ? Math.round(Math.min(high, Math.max(low, x))) : rest);
      // the beat has the same two, kept beside the rows
      if (body.beat && typeof body.beat === 'object') {
        const vol = within(body.beat.vol, 0, 200, 100), pan = within(body.beat.pan, -100, 100, 0);
        if (vol === 100) delete meta.beatVol; else meta.beatVol = vol;
        if (pan) meta.beatPan = pan; else delete meta.beatPan;
      }
      for (const change of body.rows) {
        const found = meta.rows.find((r) => r.id === change?.id) || (meta.extras || []).find((x) => x.id === change?.id);
        if (!found) continue;
        const vol = within(change.vol, 0, 200, 100), pan = within(change.pan, -100, 100, 0);
        if (vol === 100) delete found.vol; else found.vol = vol;
        if (pan) found.pan = pan; else delete found.pan;
      }
      await changed();
      return new Response('ok');
    }
    // named places in the song; the whole list is sent each time
    if (path === '/markers' && method === 'PUT') {
      if (!producer) return fail(403, 'Jelölőt csak a producer módosíthat');
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.markers)) return fail(400, 'Hiányoznak a jelölők');
      meta = await this.meta();
      meta.markers = body.markers.slice(0, 200).filter((m) => m && Number.isSafeInteger(m.id) && m.t >= 0)
        .map((m) => ({ id: m.id, t: +m.t, name: String(m.name || '').slice(0, 60) }));
      await changed();
      return new Response('ok');
    }
    // what the producer's edits have left of the rows
    if (path === '/clips' && method === 'PUT') {
      if (!producer) return fail(403, 'Sávot csak a producer szerkeszthet');
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.rows)) return fail(400, 'Hiányoznak a sávok');
      meta = await this.meta();
      for (const change of body.rows) {
        const found = meta.rows.find((r) => r.id === change?.id);
        if (!found) continue;
        if (Array.isArray(change.clips)) found.clips = stretches(change.clips);
        else delete found.clips;
      }
      await changed();
      return new Response('ok');
    }
    if (path === '/selected' && method === 'PUT') {
      if (!producer) return fail(403, 'Sávot csak a producer választhat ki');
      const body = await request.json().catch(() => null);
      meta = await this.meta();
      if (!meta.rows.some((r) => r.id === body?.row)) return fail(404, 'Ezt a sávot törölték');
      meta.selected = body.row;
      await changed();
      return new Response('ok');
    }
    // a row's recording: the audio from where it starts in the song, and a small preview of it
    const take = path.match(/^\/takes\/(\d{1,16})(\/peaks)?$/);
    if (take) {
      const takeId = +take[1], name = (take[2] ? 'peaks-' : 'take-') + takeId;
      if (method === 'GET') return file(name, take[2] ? 'application/json' : 'audio/wav');
      if (method === 'PUT') {
        if (tooBig()) return fail(413, 'A felvétel túl nagy');
        if (!meta.rows.some((r) => r.id === takeId)) return fail(404, 'Ezt a sávot törölték');
        await files.put(prefix + name, request.body);
        // read again: the rows may have changed while this was arriving
        meta = await this.meta();
        if (!meta || !meta.rows.some((r) => r.id === takeId)) { await files.delete(prefix + name); return fail(404, 'Ezt a sávot törölték'); }
        if (take[2]) return new Response('ok');
        const entry = { id: takeId, from: Math.max(0, +h.get('x-from') || 0), length: Math.max(0, +h.get('x-length') || 0), v: Date.now(), trimmed: true };
        meta.takes = [...meta.takes.filter((t) => t.id !== takeId), entry];
        const row = meta.rows.find((r) => r.id === takeId);
        // x-clips comes with a file whose moved pieces have been written into place
        if (h.get('x-clips')) row.clips = stretches(parsed(h.get('x-clips')));
        else if (row.clips) row.clips = stretches(parsed(h.get('x-sung'))).reduce(withStretch, row.clips);
        await changed();
        return Response.json({ v: entry.v });
      }
    }
    return fail(404, 'Nem található');
  }

  // sessions made before rows existed get one row for each recording, the newest first
  async meta() {
    const meta = await this.ctx.storage.get('meta');
    if (!meta || meta.rows) return meta;
    meta.rows = [...meta.takes].reverse().map((t, i) => ({ id: t.id, name: (i + 1) + '. sáv' }));
    meta.selected = meta.rows[0]?.id ?? null;
    await this.ctx.storage.put('meta', meta);
    return meta;
  }

  send(message, except) {
    const text = JSON.stringify(message);
    this.ctx.getWebSockets().forEach((ws) => { if (ws !== except) try { ws.send(text); } catch {} });
  }
  peers(gone) {
    const roles = this.ctx.getWebSockets().filter((ws) => ws !== gone).map((ws) => this.ctx.getTags(ws)[0]);
    this.send({ type: 'peers', producer: roles.includes('producer'), singer: roles.includes('singer') }, gone);
  }
  // commands are passed on to the other browser; pings give both the same clock
  webSocketMessage(ws, text) {
    if (typeof text !== 'string' || text.length > 20000) return; // a call's description is a few thousand
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.type === 'ping') return ws.send(JSON.stringify({ type: 'pong', sent: m.sent, now: Date.now() }));
    if (['play', 'pause', 'seek', 'record', 'recpause', 'stop', 'rec', 'wave', 'listen', 'note', 'hello', 'delay', 'calibrate', 'mixload', 'mixready', 'mixgo', 'mixstop', 'callask', 'calloffer', 'callanswer', 'callice', 'calltalk', 'warm'].includes(m.type))
      this.send({ ...m, by: this.ctx.getTags(ws)[0] }, ws);
  }
  webSocketClose(ws) { this.peers(ws); }
  webSocketError(ws) { this.peers(ws); }
}
