// Load test against a deployed EgriKaraoke: makes a session of ROWS full-size rows, uploads them, downloads them
// the way a page does when it opens, and reports times. Deletes the session afterwards unless KEEP=1.
// EGRI_PASSWORD=... [EGRI_URL=https://...] [ROWS=50] [MINUTES=4] [FILL=1] [KEEP=1] [BIG=1] node loadtest/stress.mjs
const URL_ = (process.env.EGRI_URL || 'https://egrikaraoke.egrikaraoke.workers.dev').replace(/\/$/, '');
const PASSWORD = process.env.EGRI_PASSWORD;
const ROWS = +process.env.ROWS || 50, MINUTES = +process.env.MINUTES || 4, FILL = Math.min(1, +process.env.FILL || 1);
const RATE = 48000, PARALLEL = 4;
if (!PASSWORD) { console.error('Set EGRI_PASSWORD first'); process.exit(1); }

const seconds = MINUTES * 60, mb = n => (n / 1e6).toFixed(1) + ' MB';
const timers = [];
async function timed(label, f) {
  const t = performance.now();
  try { return await f(); } finally { const s = (performance.now() - t) / 1000; timers.push([label, s]); console.log(`${label}: ${s.toFixed(1)} s`); }
}
const wav = (secs, rate, bytes) => { // a 24-bit mono WAV of a quiet changing tone
  const frames = Math.round(secs * rate), size = frames * 3, buf = Buffer.alloc(44 + size);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + size, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 3, 28);
  buf.writeUInt16LE(3, 32); buf.writeUInt16LE(24, 34); buf.write('data', 36); buf.writeUInt32LE(size, 40);
  for (let i = 0, at = 44; i < frames; i++, at += 3) {
    const x = Math.round(Math.sin(i * (.02 + (i / rate % 7) * .004)) * 2e6);
    buf.writeIntLE(x, at, 3);
  }
  return buf;
};

let cookie = '', id = '', key = '';
const call = (path, options = {}) => fetch(URL_ + path, { ...options, headers: { cookie, ...options.headers }, redirect: 'manual' });
const api = async (path, options) => {
  const res = await call('/api/sessions/' + id + path, options);
  if (!res.ok) throw Error(`${options?.method || 'GET'} ${path} -> ${res.status} ${(await res.text()).slice(0, 120)}`);
  return res;
};
const json = body => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
// a few at a time
async function pool(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => { while (next < items.length) await work(items[next++]); }));
}

console.log(`${ROWS} rows, ${MINUTES} min song, ${Math.round(FILL * 100)}% of the song in each row, against ${URL_}`);
const login = await call('/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=' + encodeURIComponent(PASSWORD) });
cookie = (login.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).find(c => c.startsWith('auth=')) || '';
if (!cookie) { console.error('Sign-in failed: wrong password?'); process.exit(1); }

try {
  ({ id, key } = await (await call('/api/sessions', { method: 'POST' })).json());
  console.log('session', id);

  const beat = wav(seconds, 44100), words = Array.from({ length: 200 }, (_, i) => ({ text: 'szó' + i, s: i * seconds / 200, e: (i + .8) * seconds / 200 }));
  await timed(`upload beat (${mb(beat.length)})`, async () => {
    await api('/beat', { method: 'PUT', headers: { 'content-type': 'audio/wav', 'x-name': 'stress.wav' }, body: beat });
    await api('/lyrics', json({ name: 'Stress teszt', data: { lines: [], words } }));
  });

  const take = wav(seconds * FILL, RATE), ids = Array.from({ length: ROWS }, (_, i) => Date.now() + i);
  console.log(`one take: ${mb(take.length)}, all: ${mb(take.length * ROWS)}`);
  await timed('create rows', async () => { for (const [i, row] of ids.entries()) await api('/rows/' + row, json({ name: `Sáv ${i + 1}`, after: ids[i - 1] })); });

  const peaks = JSON.stringify({ first: 0, v: Array.from({ length: Math.round(seconds * FILL * 50) }, (_, i) => (i * 7) % 100) });
  const lag = [];
  await timed(`upload ${ROWS} takes (${PARALLEL} at a time)`, () => pool(ids, async row => {
    const t = performance.now();
    await api(`/takes/${row}/peaks`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: peaks });
    await api('/takes/' + row, { method: 'PUT', headers: { 'content-type': 'audio/wav', 'x-from': 0, 'x-length': seconds * FILL, 'x-sung': JSON.stringify([[0, seconds * FILL]]) }, body: take });
    lag.push((performance.now() - t) / 1000);
  }));
  lag.sort((a, b) => a - b); console.log(`  per take: median ${lag[lag.length >> 1].toFixed(1)} s, slowest ${lag.at(-1).toFixed(1)} s`);

  // half the rows are cut into pieces, as after editing
  await timed('cut half the rows', () => api('/clips', json({ rows: ids.filter((_, i) => i % 2).map(row => ({ id: row, clips: Array.from({ length: 20 }, (_, k) => [k * seconds / 20, (k + .8) * seconds / 20]) })) })));
  await timed('levels + colours + markers', async () => {
    await api('/levels', json({ rows: ids.map((row, i) => ({ id: row, vol: 50 + i, pan: (i % 21) * 10 - 100 })) }));
    await api('/colors', json({ rows: ids.map((row, i) => ({ id: row, color: i % 10 + 1 })) }));
    await api('/markers', json({ markers: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, t: i, name: 'jelölő ' + i })) }));
  });

  const state = await (await api('')).json();
  console.log(`session state: ${mb(JSON.stringify(state).length)}, ${state.rows.length} rows, ${state.takes.length} takes`);

  let got = 0;
  await timed(`open the session: fetch ${ROWS} takes + previews`, () => pool(ids, async row => {
    const size = (await (await api('/takes/' + row)).arrayBuffer()).byteLength; got += size;
    await (await api(`/takes/${row}/peaks`)).text();
  }));
  console.log(`  downloaded ${mb(got)}`);

  // the beat as Chrome asks for it: the page reads it first thing when a session opens
  for (const encoding of ['gzip, deflate, br, zstd', 'identity']) {
    try {
      const res = await api('/beat', { headers: { 'accept-encoding': encoding } }), bytes = (await res.arrayBuffer()).byteLength;
      console.log(`beat with accept-encoding "${encoding}": status ${res.status}, content-encoding ${res.headers.get('content-encoding')}, content-length ${res.headers.get('content-length')}, received ${bytes}`);
    } catch (e) { console.log(`beat with accept-encoding "${encoding}" FAILED: ${e.message} ${e.cause?.message || ''}`); }
  }

  try {
    const ws = new WebSocket(URL_.replace(/^http/, 'ws') + `/api/sessions/${id}/ws`, { headers: { cookie } });
    const trips = [];
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(Error('websocket failed')); setTimeout(() => no(Error('websocket timeout')), 8000); });
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      await new Promise(ok => { ws.onmessage = e => { if (JSON.parse(e.data).type === 'pong') ok(); }; ws.send(JSON.stringify({ type: 'ping', sent: Date.now() })); });
      trips.push(performance.now() - t);
    }
    ws.close();
    trips.sort((a, b) => a - b);
    console.log(`websocket ping: median ${trips[10].toFixed(0)} ms, worst ${trips.at(-1).toFixed(0)} ms`);
  } catch (e) { console.log('websocket check skipped:', e.message); }

  if (process.env.BIG) {
    const res = await call(`/api/sessions/${id}/takes/${ids[0]}`, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: Buffer.alloc(96e6) });
    console.log(`96 MB upload answered ${res.status} (expected 413)`);
  }
  console.log('\nSummary:'); timers.forEach(([l, s]) => console.log(`  ${s.toFixed(1).padStart(7)} s  ${l}`));
  if (process.env.KEEP) console.log(`\nKept. Open ${URL_}/?s=${id} in the browser, signed in as producer. Delete it from the dashboard afterwards.`);
} finally {
  if (id && !process.env.KEEP) { const res = await api('', { method: 'DELETE' }).catch(e => ({ ok: false, status: e.message })); console.log(res.ok ? 'session deleted' : 'DELETE FAILED ' + res.status + ' - delete session ' + id + ' on the dashboard'); }
}
