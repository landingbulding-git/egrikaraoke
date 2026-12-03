// EgriKaraoke on Cloudflare: sign-in, sessions (one Durable Object each, files in R2) and "Fit with AI".
// Secrets: APP_PASSWORD (the producer's password) and ELEVENLABS_API_KEY.
import { DurableObject } from 'cloudflare:workers';

const MAXFILE = 95e6; // Cloudflare refuses requests over 100 MB on the free plan
const MONTH = 2592000;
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
  `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Sign in</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c0e;color:#e8e8e8;font:15px Inter,system-ui,sans-serif}
form{display:grid;gap:12px;width:260px}input,button{padding:10px 12px;border-radius:8px;border:1px solid #333;background:#16181c;color:inherit;font:inherit}
button{background:#2dd4bf;color:#04201c;border:0;font-weight:600;cursor:pointer}p{margin:0;color:#f87171;min-height:1em}</style>
<form method=post action="/"><input type=password name=password placeholder=Password autofocus required><button>Enter</button><p>${msg}</p></form>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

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
      return fail(403, 'Wrong origin');
    const token = await hash(env.APP_PASSWORD);
    const producer = cookie(request, 'auth') === token;

    // the singer's invite link: it opens one session and nothing else
    if (path === '/join') {
      const id = url.searchParams.get('s') || '', key = url.searchParams.get('k') || '';
      if (!/^[0-9a-f]{16}$/.test(id) || !/^[0-9a-f]{32}$/.test(key)) return new Response('This invite link is not valid', { status: 404 });
      const ok = (await forward(env, id, '/check', new Request(url), false, key)).ok;
      if (!ok) return new Response('This invite link is not valid any more', { status: 404 });
      return redirect('/?s=' + id, setCookie(url, 'singer', id + '.' + key));
    }
    if (path === '/' && request.method === 'POST') {
      const given = (await request.formData()).get('password') || '';
      if ((await hash(String(given))) !== token) return page('Wrong password', 401);
      return redirect('/', setCookie(url, 'auth', token));
    }

    const [singerId, singerKey = ''] = cookie(request, 'singer').split('.');
    const m = path.match(/^\/api\/sessions\/([0-9a-f]{16})(\/.*)?$/);
    if (m) {
      const [, id, rest = ''] = m;
      if (!producer && singerId !== id) return fail(401, 'Not signed in to this session');
      return forward(env, id, rest || '/', request, producer, singerId === id ? singerKey : '');
    }
    if (path === '/api/sessions' && request.method === 'POST') {
      if (!producer) return fail(401, 'Only the producer can create a session');
      const id = random(8), key = random(16);
      await forward(env, id, '/create', new Request(url, { method: 'POST' }), true, key);
      return Response.json({ id, key });
    }
    if (path === '/api/align') return producer ? align(request, env) : fail(401, 'Not signed in');
    if (path.startsWith('/api/')) return fail(404, 'Not found');

    if (producer) return env.ASSETS.fetch(request);
    if (singerId && (path.endsWith('.js') || (path === '/' && url.searchParams.get('s') === singerId))
        && (await forward(env, singerId, '/check', new Request(url), false, singerKey)).ok)
      return env.ASSETS.fetch(request);
    return page();
  },
};

// One session: lyrics, beat, takes and the two connected browsers.
export class Session extends DurableObject {
  async fetch(request) {
    const { pathname: path } = new URL(request.url), method = request.method, h = request.headers;
    const store = this.ctx.storage, files = this.env.FILES;
    const id = h.get('x-session'), producer = h.get('x-producer') === '1', key = h.get('x-key');
    let meta = await store.get('meta');
    if (path === '/create') {
      await store.put('meta', { keyHash: await hash(key), key, name: '', beat: null, takes: [] });
      return new Response('ok');
    }
    if (!meta) return fail(404, 'This session does not exist');
    if (!producer && (await hash(key)) !== meta.keyHash) return fail(401, 'Not signed in to this session');
    const prefix = id + '/';
    const save = () => store.put('meta', meta);
    const tooBig = () => !(Number(h.get('content-length')) > 0 && Number(h.get('content-length')) <= MAXFILE);
    const info = () => ({ name: meta.name, beat: meta.beat, takes: meta.takes, producer, key: producer ? meta.key : undefined });
    const file = async (name, type) => {
      const o = await files.get(prefix + name);
      return o ? new Response(o.body, { headers: { 'content-type': type, 'content-length': String(o.size), 'cache-control': 'no-store' } })
        : fail(404, 'File not found');
    };

    if (path === '/check') return new Response('ok');
    if (path === '/ws') {
      if (h.get('upgrade') !== 'websocket') return fail(426, 'Expected a WebSocket');
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [producer ? 'producer' : 'singer']);
      this.peers();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === '/' && method === 'GET') return Response.json({ ...info(), lyrics: (await store.get('lyrics')) || null });
    if (path === '/' && method === 'DELETE') {
      if (!producer) return fail(403, 'Only the producer can delete a session');
      await files.delete([prefix + 'beat', ...meta.takes.map((t) => prefix + 'take-' + t.id)]);
      this.ctx.getWebSockets().forEach((ws) => ws.close(4000, 'Session deleted'));
      await store.deleteAll();
      return new Response('ok');
    }
    if (path === '/lyrics' && method === 'PUT') {
      if (!producer) return fail(403, 'Only the producer can change the lyrics');
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.data?.words)) return fail(400, 'Lyrics are missing');
      await store.put('lyrics', body.data);
      meta.name = String(body.name || '').slice(0, 200); await save();
      this.send({ type: 'reload' });
      return new Response('ok');
    }
    if (path === '/beat') {
      if (method === 'GET') return file('beat', meta.beat?.type || 'audio/mpeg');
      if (method !== 'PUT') return fail(405, 'Use PUT');
      if (!producer) return fail(403, 'Only the producer can change the beat');
      if (tooBig()) return fail(413, 'The beat is too large');
      await files.put(prefix + 'beat', request.body);
      meta = await store.get('meta');
      meta.beat = { name: decodeURIComponent(h.get('x-name') || 'beat.mp3').slice(0, 200), type: h.get('content-type') || 'audio/mpeg' };
      await save();
      return new Response('ok');
    }
    const take = path.match(/^\/takes\/(\d{1,16})$/);
    if (take) {
      const takeId = +take[1];
      if (method === 'GET') return file('take-' + takeId, 'audio/wav');
      if (method === 'PUT') {
        if (tooBig()) return fail(413, 'The take is too large');
        await files.put(prefix + 'take-' + takeId, request.body);
        // read again: another upload may have finished while this one was arriving
        meta = await store.get('meta');
        const entry = { id: takeId, from: Math.max(0, +h.get('x-from') || 0), length: Math.max(0, +h.get('x-length') || 0) };
        meta.takes = [...meta.takes.filter((t) => t.id !== takeId), entry].sort((a, b) => a.id - b.id);
        await save();
        this.send({ type: 'takes', takes: meta.takes });
        return new Response('ok');
      }
      if (method === 'DELETE') {
        if (!producer) return fail(403, 'Only the producer can delete shared takes');
        await files.delete(prefix + 'take-' + takeId);
        meta.takes = meta.takes.filter((t) => t.id !== takeId); await save();
        this.send({ type: 'takes', takes: meta.takes });
        return new Response('ok');
      }
    }
    return fail(404, 'Not found');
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
    if (typeof text !== 'string' || text.length > 4000) return;
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.type === 'ping') return ws.send(JSON.stringify({ type: 'pong', sent: m.sent, now: Date.now() }));
    if (['play', 'pause', 'seek', 'record', 'stop', 'rec', 'listen', 'note', 'hello'].includes(m.type))
      this.send({ ...m, by: this.ctx.getTags(ws)[0] }, ws);
  }
  webSocketClose(ws) { this.peers(ws); }
  webSocketError(ws) { this.peers(ws); }
}

// "Fit with AI": forwards the audio and lyrics to ElevenLabs forced alignment.
async function align(request, env) {
  if (request.method !== 'POST') return fail(405, 'Use POST');
  const key = env.ELEVENLABS_API_KEY;
  if (!key) return fail(500, 'ELEVENLABS_API_KEY is not set in Cloudflare');
  let form;
  try { form = await request.formData(); } catch { return fail(400, 'Could not read the upload'); }
  const file = form.get('file'), text = form.get('text');
  if (!file || typeof file === 'string' || !text) return fail(400, 'Audio file and text are required');
  const body = new FormData();
  body.append('file', file, file.name || 'audio.mp3');
  body.append('text', text);
  const res = await fetch('https://api.elevenlabs.io/v1/forced-alignment', { method: 'POST', headers: { 'xi-api-key': key }, body });
  if (!res.ok) return fail(502, `ElevenLabs error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const { words } = await res.json();
  return Response.json({ words: words.map(({ text, start, end }) => ({ text, start, end })) });
}
