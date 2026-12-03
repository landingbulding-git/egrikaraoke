// Shared session: the producer and the singer each play the beat from their own computer,
// and only commands travel between them, timed on the server's clock.
{
const LEAD = 600;      // ms between pressing play and both computers starting
const LISTEN = 1500;   // a shared take needs a moment to download first
const PING = 10000;

// samples: [{sent,received,server}] in ms. The quickest round trip gives the best estimate of server minus local time.
function clockOffset(samples) {
  const best = samples.reduce((a, b) => b.received - b.sent < a.received - a.sent ? b : a);
  return best.server - (best.sent + best.received) / 2;
}

// app: { au, rec, toast, data(), setData(data,name), name(), file(), loadAudio(file), vocal(firstBin,values), vocalClear(), download(name,data,type), clock(t) }
function sharedSession(app) {
  const { au, rec, toast } = app;
  const $ = id => document.getElementById(id);
  const local = () => performance.timeOrigin + performance.now();
  let id = new URLSearchParams(location.search).get('s'), key = '', producer = true, joined = false;
  let ws = null, retry = 0, pinger = 0, samples = [], offset = 0, pending = 0;
  let peers = {}, singerReady = false, singerPhase = 'off', recFrom = 0, takes = [], beat = null, stale = false;
  const now = () => local() + offset;
  const base = () => '/api/sessions/' + id;
  const online = () => ws?.readyState === 1;
  const shared = () => joined && online();
  const send = m => { if (online()) ws.send(JSON.stringify(m)); };

  async function api(path = '', options) {
    const res = await fetch(base() + path, options);
    if (res.ok) return res;
    const j = await res.json().catch(() => null);
    throw Object.assign(Error(res.status === 401 ? 'Your sign-in expired. Reload the page.' : j?.error || 'Server error ' + res.status), { status: res.status });
  }

  /* ---------- screen ---------- */
  const menu = $('sMenu'), status = $('sStat');
  const box = document.createElement('div');
  box.id = 'sTakes';
  box.innerHTML = '<div class="n-head">Shared takes</div><p class="s-up" role="status"></p><ul class="r-takes"></ul>';
  const list = box.querySelector('ul'), upText = box.querySelector('.s-up');
  const gate = document.createElement('div');
  gate.id = 'sGate';
  gate.innerHTML = '<div><p role="status">Loading the session…</p><button disabled>Join</button></div>';

  function show() {
    menu.querySelectorAll('[data-s]').forEach(b => b.hidden = (b.dataset.s === 'new') === !!id);
    const create = menu.querySelector('[data-s=new]');
    create.disabled = !(app.file() && app.data().words.length);
    create.title = create.disabled ? 'Upload the lyrics and the sound first' : '';
    if (!id || !joined) { status.textContent = ''; return; }
    status.textContent = !online() ? 'Reconnecting…'
      : !producer ? (peers.producer ? 'Producer is here' : 'Waiting for the producer')
      : !peers.singer ? 'Waiting for the singer'
      : singerPhase === 'rec' ? 'Singer is recording' : singerPhase === 'paused' ? 'Singer has paused the take' : singerReady ? 'Singer is ready to record' : 'Singer is here, microphone not ready';
    rec.remote(producer ? singerPhase : 'off');
  }

  function draw() {
    list.replaceChildren(...takes.map((t, i) => {
      const li = document.createElement('li');
      li.dataset.id = t.id;
      li.innerHTML = `<b>Take ${i + 1}</b><small>from ${app.clock(t.from)} · ${app.clock(t.length)} long</small>
        <div><button data-t="play">Play for both</button><button data-t="wav">Download WAV</button>${producer ? '<button data-t="del">Delete</button>' : ''}</div>`;
      return li;
    }).reverse());
    if (!takes.length) list.innerHTML = '<li><small>No shared takes yet.</small></li>';
  }

  /* ---------- playing together ---------- */
  function cancel() { clearTimeout(pending); pending = 0; }
  function startAt(at, pos) {
    cancel(); au.pause(); au.currentTime = pos;
    pending = setTimeout(() => {
      pending = 0;
      const late = (now() - at) / 1000;
      if (late > .05) au.currentTime = pos + late;
      au.play().catch(() => toast('The browser blocked playback. Press Play.'));
    }, Math.max(0, at - now()));
  }
  function play(pos) { const at = now() + LEAD; send({ type: 'play', at, pos }); startAt(at, pos); }
  function halt(pos) { cancel(); au.pause(); au.currentTime = pos; }
  const stopBoth = () => { send({ type: 'stop' }); rec.stop(); };

  async function listen(takeId, at) {
    const t = takes.find(x => x.id === takeId);
    if (!t) return;
    cancel();
    await rec.listenShared(async () => (await api('/takes/' + t.id)).arrayBuffer(), t.from, () => (at - now()) / 1000);
  }

  /* ---------- uploads ---------- */
  const queue = new Map();
  let uploading = false;
  function upload(take) {
    if (!id || take.session !== id) return;
    queue.set(take.id, { take });
    pump();
  }
  async function pump() {
    if (uploading) return;
    uploading = true;
    let wait = 2000;
    while (queue.size) {
      const [takeId, job] = queue.entries().next().value;
      upText.textContent = `Uploading ${queue.size === 1 ? 'a take' : queue.size + ' takes'}…`;
      try {
        const { data, from, length } = rec.wav(job.take);
        await api('/takes/' + takeId, { method: 'PUT', headers: { 'content-type': 'audio/wav', 'x-from': from, 'x-length': length }, body: new Blob([data]) });
        // a newer job means the delay changed while this one was on its way
        if (queue.get(takeId) === job) { queue.delete(takeId); await rec.sent(takeId); }
        wait = 2000;
      } catch (e) {
        if ([401, 404, 413].includes(e.status)) { queue.delete(takeId); toast('A take could not be uploaded: ' + e.message); continue; }
        upText.textContent = 'Upload failed, trying again. Keep this page open.';
        await new Promise(ok => setTimeout(ok, wait));
        wait = Math.min(30000, wait * 2);
      }
    }
    upText.textContent = '';
    uploading = false;
  }

  /* ---------- connection ---------- */
  const hello = () => { if (!producer) send({ type: 'hello', ready: rec.ready(), recording: rec.phase() }); };
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base()}/ws`);
    const mine = ws;
    mine.onopen = () => {
      samples = [];
      for (let i = 0; i < 5; i++) setTimeout(ping, i * 200);
      clearInterval(pinger); pinger = setInterval(ping, PING);
      // anything sent while we were away
      refresh().catch(e => toast(e.message));
      show();
    };
    mine.onmessage = e => receive(JSON.parse(e.data));
    mine.onclose = e => {
      clearInterval(pinger);
      if (e.code === 4000) { joined = false; halt(au.currentTime); status.textContent = 'This session was deleted'; return; }
      show();
      retry = setTimeout(connect, 2000);
    };
  }
  const ping = () => send({ type: 'ping', sent: local() });

  // ends a take that is being played back, but leaves a paused recording alone
  const quiet = () => { if (rec.phase() !== 'paused') rec.stop(); };
  const report = error => { if (error) send({ type: 'note', text: 'Singer: ' + error }); };

  function receive(m) {
    if (m.type === 'pong') {
      samples = [...samples.slice(-11), { sent: m.sent, received: local(), server: m.now }];
      offset = clockOffset(samples);
    } else if (m.type === 'peers') {
      peers = m;
      if (!m.singer) { singerReady = false; if (producer && singerPhase !== 'off') { singerPhase = 'off'; halt(recFrom); toast('The singer disconnected'); } }
      hello(); show();
    } else if (m.type === 'takes') { takes = m.takes; draw(); }
    else if (m.type === 'reload') { stale = true; reloadWhenIdle(); }
    else if (m.type === 'hello' && producer) { singerReady = !!m.ready; singerPhase = m.recording || 'off'; show(); }
    else if (m.type === 'note') toast(String(m.text));
    else if (m.type === 'rec' && producer) {
      singerPhase = m.phase; recFrom = m.pos; show();
      rec.stop();
      m.phase === 'rec' ? startAt(m.at, m.pos) : halt(m.pos);
    } else if (m.type === 'wave') {
      if (!producer) return;
      if (m.clear) app.vocalClear();
      else if (Array.isArray(m.v)) app.vocal(m.bin, m.v);
    } else if (m.type === 'stop') rec.stop();
    else if (m.type === 'recpause') { if (!producer) rec.pause(); }
    else if (m.type === 'resume') { if (!producer) { cancel(); rec.resume(m.pos).then(report); } }
    else if (rec.recording() && rec.locked()) return;
    else if (m.type === 'play') { quiet(); startAt(m.at, m.pos); }
    else if (m.type === 'pause' || m.type === 'seek') { quiet(); halt(m.pos); }
    else if (m.type === 'listen') listen(m.take, m.at);
    else if (m.type === 'record' && !producer) { cancel(); rec.record(m.pos).then(report); }
  }

  /* ---------- session content ---------- */
  // changed: the producer has just sent the song, even if its names look the same
  async function refresh(first, changed) {
    const s = await (await api()).json();
    producer = s.producer; key = s.key || key; takes = s.takes; draw();
    const stamp = JSON.stringify([s.name, s.beat, s.lyrics]);
    if (first) { await load(s); beat = stamp; }
    else if (!producer && (changed || stamp !== beat)) { await load(s); beat = stamp; toast('The producer sent a new version'); }
  }
  async function load(s) {
    if (s.lyrics) {
      app.setData(s.lyrics, s.name);
    }
    if (s.beat) {
      const blob = await (await api('/beat')).blob(), old = app.file();
      if (!old || old.name !== s.beat.name || old.size !== blob.size) await app.loadAudio(new File([blob], s.beat.name, { type: s.beat.type }));
    }
  }
  function reloadWhenIdle() {
    if (!stale || producer) return;
    if (rec.busy()) return setTimeout(reloadWhenIdle, 1000);
    stale = false;
    refresh(false, true).catch(e => { stale = true; toast(e.message); setTimeout(reloadWhenIdle, 3000); });
  }

  async function sendSong() {
    const file = app.file(), data = app.data();
    if (!file || !data.words.length) throw Error('Load the lyrics and the MP3 first');
    status.textContent = 'Uploading the song…';
    await api('/beat', { method: 'PUT', headers: { 'content-type': file.type || 'audio/mpeg', 'x-name': encodeURIComponent(file.name) }, body: file });
    // the lyrics go last: they tell the singer's page to fetch both
    await api('/lyrics', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: app.name(), data }) });
  }

  const link = () => `${location.origin}/join?s=${id}&k=${key}`;
  const copy = () => navigator.clipboard.writeText(link()).then(() => toast('Invite link copied'), () => prompt('Copy this link for the singer:', link()));

  async function enter() {
    joined = true;
    document.body.classList.add('in-session', producer ? 'is-producer' : 'is-singer');
    $('rec').append(box);
    connect();
    show();
    for (const take of await rec.pending(id).catch(() => [])) upload(take);
  }

  const actions = {
    async new() {
      if (!app.file() || !app.data().words.length) throw Error('Load the lyrics and the MP3 first');
      const res = await fetch('/api/sessions', { method: 'POST' });
      if (!res.ok) throw Error('Could not create the session');
      ({ id, key } = await res.json());
      try { await sendSong(); }
      catch (e) { await api('', { method: 'DELETE' }).catch(() => {}); id = null; show(); throw e; }
      history.replaceState(null, '', '/?s=' + id);
      draw();
      await enter();
      await copy();
    },
    async link() { await copy(); },
    async send() { await sendSong(); show(); toast('Sent to the session'); },
    async del() {
      if (!confirm("Delete this session with its beat, lyrics and shared takes? This can't be undone.")) return;
      await api('', { method: 'DELETE' });
      location.href = '/';
    },
  };
  let acting = false;
  menu.addEventListener('click', async e => {
    const b = e.target.closest('[data-s]');
    if (!b || acting) return;
    acting = true;
    try { await actions[b.dataset.s](); }
    catch (err) { show(); toast(err.message); }
    acting = false;
  });

  list.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (e.detail) b.blur();
    const takeId = +b.closest('li').dataset.id, n = takes.findIndex(t => t.id === takeId) + 1;
    if (singerPhase !== 'off' || rec.recording()) return toast('Stop the recording first');
    try {
      if (b.dataset.t === 'play') {
        const at = now() + LISTEN;
        send({ type: 'listen', take: takeId, at });
        await listen(takeId, at);
      } else if (b.dataset.t === 'wav') {
        app.download(`${app.name() || 'song'}.take${n}.wav`, await (await api('/takes/' + takeId)).arrayBuffer(), 'audio/wav');
      } else if (confirm(`Delete shared take ${n}? This can't be undone.`)) await api('/takes/' + takeId, { method: 'DELETE' });
    } catch (err) { toast(err.message); }
  });

  addEventListener('beforeunload', e => { if (queue.size) e.preventDefault(); });

  if (id) {
    // browsers only let a page make sound after a click, so both sides press Join
    document.body.append(gate);
    const text = gate.querySelector('p'), button = gate.querySelector('button');
    refresh(true).then(() => {
      text.textContent = producer ? 'Rejoin your session.' : 'Put on wired headphones, then join.';
      button.disabled = false;
    }).catch(e => { text.textContent = e.status === 404 ? 'This session does not exist any more.' : e.message; });
    button.onclick = () => { rec.unlock(); gate.remove(); enter(); };
  } else draw();
  show();

  return {
    singer: () => !!id && joined && !producer,
    id: () => id,
    // each of these returns true when the session has taken care of the action
    playPause() {
      if (!shared()) return false;
      if (producer && singerPhase === 'rec') { stopBoth(); return true; }
      if (rec.recording() && rec.locked()) return false;
      if (rec.locked()) { stopBoth(); return true; }
      if (pending || !au.paused) { send({ type: 'pause', pos: au.currentTime }); halt(au.currentTime); }
      else play(au.currentTime);
      return true;
    },
    seek() {
      if (!shared() || singerPhase === 'rec' || rec.locked()) return;
      if (pending || !au.paused) play(au.currentTime);
      else send({ type: 'seek', pos: au.currentTime });
    },
    // the producer's record button records on the singer's computer
    remoteRecord() {
      if (!joined || !producer) return false;
      if (singerPhase !== 'off' || rec.busy()) stopBoth();
      else if (!online() || !peers.singer) toast('The singer is not connected');
      else if (!singerReady) toast('The singer has to turn on the microphone and tick the headphones box first');
      else { cancel(); au.pause(); send({ type: 'record', pos: au.currentTime }); }
      return true;
    },
    remotePause() {
      if (!joined || !producer) return false;
      if (singerPhase === 'rec') send({ type: 'recpause' });
      else if (singerPhase === 'paused') { const pos = au.currentTime; cancel(); au.pause(); send({ type: 'resume', pos }); }
      return true;
    },
    recState(phase, pos, wait) { if (joined && !producer) { cancel(); send({ type: 'rec', phase, pos, at: now() + wait * 1000 }); hello(); } },
    vocal(bin, v) { if (joined && !producer) send({ type: 'wave', bin, v }); },
    vocalClear() { if (joined && !producer) send({ type: 'wave', clear: true }); },
    changed: hello,
    songChanged: show,
    take: upload,
    dropped: takeId => queue.delete(takeId),
  };
}

if (typeof module !== 'undefined') module.exports = { clockOffset };
else window.sharedSession = sharedSession;
}
