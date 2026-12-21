// Shared session: the producer and the singer each play the beat from their own computer,
// and only commands travel between them, timed on the server's clock.
{
// ms from pressing play to the start: only enough to set it up. Whoever the message reaches later skips ahead to stay
// in step, so the one who pressed isn't kept waiting for the other computer
const LEAD = 80;
const PING = 10000;
const ANSWER = 60000;  // the longest wait for the singer's computer to load the vocals

// samples: [{sent,received,server}] in ms. The quickest round trip gives the best estimate of server minus local time.
function clockOffset(samples) {
  const best = samples.reduce((a, b) => b.received - b.sent < a.received - a.sent ? b : a);
  return best.server - (best.sent + best.received) / 2;
}

// app: { au, rec, rows, toast, data(), setData(data,name), name(), file(), loadAudio(file), download(name,data,type) }
function sharedSession(app) {
  const { au, rec, toast } = app;
  const $ = id => document.getElementById(id);
  const local = () => performance.timeOrigin + performance.now();
  let id = new URLSearchParams(location.search).get('s'), key = '', producer = true, joined = false;
  let ws = null, retry = 0, pinger = 0, samples = [], offset = 0, pending = 0;
  let peers = {}, singerDelay = '', singerReady = false, singerUploading = false, baking = false, singerPhase = 'off', recFrom = 0, beat = null, stale = false;
  const now = () => local() + offset;
  const base = () => '/api/sessions/' + id;
  const online = () => ws?.readyState === 1;
  const shared = () => joined && online();
  const send = m => { if (online()) ws.send(JSON.stringify(m)); };
  const otherHere = () => !!(producer ? peers.singer : peers.producer);
  let trip = null, ahead = false; // trip: ms to the server and back. ahead: the vocals have been wanted

  /* ---------- the vocals on both computers ---------- */
  // Each computer loads the rows itself. The start is agreed once both have them. n tells one playback from the next
  let duet = null;
  function duetLink(n) {
    let release;
    const answered = new Promise(ok => { release = ok; });
    const link = duet = {
      n, release,
      async start() {
        if (!producer) {
          send({ type: 'mixready', n });
          const at = await answered;
          return at ? (at - now()) / 1000 : 0;
        }
        const timer = setTimeout(release, ANSWER, 'late');
        const got = await answered;
        clearTimeout(timer);
        if (duet !== link) return 0;
        if (got !== 'ready') {
          toast(got === 'gone' ? 'Az énekes lecsatlakozott. Csak itt szól.' : got === 'busy' ? 'Az énekes gépe foglalt. Csak itt szól.' : 'Az énekes gépe nem válaszolt. Csak itt szól.');
          link.ended();
          return 0;
        }
        const at = now() + LEAD;
        send({ type: 'mixgo', n, at });
        return (at - now()) / 1000;
      },
      // stopped on this computer: the other one stops too
      ended() {
        release(null);
        if (duet !== link) return;
        duet = null;
        send({ type: 'mixstop', n, pos: au.currentTime });
      },
    };
    return link;
  }

  /* ---------- talking ---------- */
  const call = voiceCall({
    rec, toast, send,
    producer: () => producer,
    other: () => joined && !!(producer ? peers.singer : peers.producer),
    singerRecording: () => singerPhase === 'rec',
    ice: async () => { try { return (await (await api('/ice')).json()).iceServers; } catch (e) { return [{ urls: 'stun:stun.cloudflare.com:3478' }]; } },
  });

  async function api(path = '', options) {
    const res = await fetch(base() + path, options);
    if (res.ok) return res;
    const j = await res.json().catch(() => null);
    throw Object.assign(Error(res.status === 401 ? 'Lejárt a bejelentkezés. Töltsd újra az oldalt.' : j?.error || 'Szerverhiba ' + res.status), { status: res.status });
  }

  /* ---------- screen ---------- */
  const menu = $('sMenu'), status = $('sStat');
  const upText = document.createElement('p');
  upText.className = 's-up'; upText.setAttribute('role', 'status');
  const gate = document.createElement('div');
  gate.id = 'sGate';
  gate.innerHTML = '<div><p role="status">Munkamenet betöltése…</p><button disabled>Belépés</button></div>';

  function show() {
    menu.querySelectorAll('[data-s]').forEach(b => b.hidden = (b.dataset.s === 'new') === !!id);
    const create = menu.querySelector('[data-s=new]');
    create.disabled = !(app.file() && app.data().words.length);
    create.title = create.disabled ? 'Előbb töltsd fel a dalszöveget és a zenét' : '';
    if (!id || !joined) { status.textContent = ''; return; }
    status.textContent = !online() ? 'Újracsatlakozás…'
      : !producer ? (peers.producer ? 'A producer itt van' : 'Várakozás a producerre')
      : !peers.singer ? 'Várakozás az énekesre'
      : (singerPhase === 'rec' ? 'Az énekes felvesz' : singerReady ? 'Az énekes készen áll' : 'Az énekes itt van, a mikrofon még nincs kész') + (trip === null ? '' : ` · ${trip} ms`);
    status.classList.toggle('warn', !online() || (producer ? !peers.singer || !singerReady : !peers.producer));
    rec.remote(producer ? singerPhase : 'off');
  }

  /* ---------- playing together ---------- */
  function cancel() { clearTimeout(pending); pending = 0; }
  function startAt(at, pos) {
    cancel(); au.pause(); au.currentTime = pos;
    pending = setTimeout(() => {
      pending = 0;
      const late = (now() - at) / 1000;
      if (late > .05) au.currentTime = pos + late;
      au.play().catch(() => toast('A böngésző letiltotta a lejátszást. Nyomd meg a Lejátszás gombot.'));
    }, Math.max(0, at - now()));
  }
  function play(pos) { const at = now() + (otherHere() ? LEAD : 0); send({ type: 'play', at, pos }); startAt(at, pos); }
  function halt(pos) { cancel(); au.pause(); au.currentTime = pos; }
  const stopBoth = () => { send({ type: 'stop' }); rec.stop(); };

  async function listen(row, link) {
    const take = app.rows.track(row);
    if (!take) return;
    cancel();
    await rec.listenShared(take, link);
  }

  // recording over moved pieces waits until the row's audio has them in place
  async function prepare(command) {
    baking = true;
    rec.say('Az áthelyezett hang előkészítése…');
    try { await app.rows.bake(command.row); rec.say(''); send(command); }
    catch (e) { rec.say(''); toast('Az áthelyezett hangot nem sikerült előkészíteni: ' + e.message); }
    baking = false;
  }

  /* ---------- uploads ---------- */
  const queue = new Map();
  let uploading = false;
  function upload(take) {
    if (!id || take.session !== id) return;
    queue.set(take.id, { take });
    hello();
    pump();
  }
  async function pump() {
    if (uploading) return;
    uploading = true;
    let wait = 2000;
    while (queue.size) {
      const [takeId, job] = queue.entries().next().value;
      upText.textContent = queue.size === 1 ? 'Felvétel feltöltése…' : `${queue.size} felvétel feltöltése…`;
      try {
        // one left over from an earlier visit is only read now
        const take = job.take || await rec.load(takeId);
        if (!take) { queue.delete(takeId); continue; }
        const { data, from, length, peaks, sung } = rec.wav(take);
        await api(`/takes/${takeId}/peaks`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: new Blob([JSON.stringify(peaks)]) });
        const headers = { 'content-type': 'audio/wav', 'x-from': from, 'x-length': length, 'x-sung': JSON.stringify(sung.slice(-100)) };
        const res = await api('/takes/' + takeId, { method: 'PUT', headers, body: new Blob([data]) });
        const { v } = await res.json();
        // a newer job means the row was recorded again while this one was on its way
        if (queue.get(takeId) === job) { queue.delete(takeId); await rec.sent(takeId, v); }
        wait = 2000;
      } catch (e) {
        if ([401, 404, 413].includes(e.status)) { queue.delete(takeId); toast('Egy felvételt nem sikerült feltölteni: ' + e.message); continue; }
        upText.textContent = 'A feltöltés nem sikerült, újrapróbáljuk. Hagyd nyitva az oldalt.';
        await new Promise(ok => setTimeout(ok, wait));
        wait = Math.min(30000, wait * 2);
      }
    }
    upText.textContent = '';
    uploading = false;
    hello();
  }

  /* ---------- connection ---------- */
  const hello = () => { if (!producer) send({ type: 'hello', ready: rec.ready(), recording: rec.phase(), row: rec.row(), delay: rec.delay(), uploading: queue.size > 0 }); };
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
      if (e.code === 4000) { joined = false; call.stop(); halt(au.currentTime); status.textContent = 'Ezt a munkamenetet törölték'; return; }
      show();
      retry = setTimeout(connect, 2000);
    };
  }
  const ping = () => send({ type: 'ping', sent: local() });

  const report = error => { if (error) send({ type: 'note', text: 'Énekes: ' + error }); };

  function receive(m) {
    if (m.type === 'pong') {
      samples = [...samples.slice(-11), { sent: m.sent, received: local(), server: m.now }];
      offset = clockOffset(samples);
      trip = Math.round(Math.min(...samples.map(x => x.received - x.sent)));
      show();
    } else if (m.type === 'peers') {
      const arrived = producer && m.singer && !peers.singer;
      peers = m;
      if (arrived && ahead) send({ type: 'warm' });
      call.peers();
      if (producer && !m.singer) rec.showDelay(singerDelay = '');
      // only the producer can pause a recording, so it is saved if they leave
      if (!producer && !m.producer && rec.busy()) rec.stop();
      // a singer who has just come in starts at the producer's place in the song
      if (arrived && !pending && au.paused && au.currentTime) send({ type: 'seek', pos: au.currentTime });
      if (producer && !m.singer) duet?.release('gone');
      if (!m.singer) { singerReady = false; if (producer && singerPhase !== 'off') { singerPhase = 'off'; app.rows.live(null); halt(recFrom); toast('Az énekes lecsatlakozott'); } }
      hello(); show();
    } else if (m.type.startsWith('call')) call.receive(m);
    else if (m.type === 'warm') { if (!producer) rec.preload(); }
    else if (m.type === 'rows') apply(m);
    else if (m.type === 'reload') { stale = true; reloadWhenIdle(); }
    else if (m.type === 'hello' && producer) { rec.showDelay(singerDelay = m.delay ?? ''); singerReady = !!m.ready; singerUploading = !!m.uploading; singerPhase = m.recording || 'off'; app.rows.live(singerPhase === 'rec' ? m.row : null); show(); }
    else if (m.type === 'note') { toast(String(m.text)); if (producer) rec.say(String(m.text)); }
    else if (m.type === 'delay') { if (!producer) rec.applyDelay(m.ms).then(report); }
    else if (m.type === 'calibrate') { if (!producer) rec.measure().then(report); }
    else if (m.type === 'rec' && producer) {
      rec.say('');
      singerPhase = m.phase; recFrom = m.pos; app.rows.live(m.phase === 'rec' ? m.row : null); show();
      rec.stop();
      m.phase === 'rec' ? startAt(m.at, m.pos) : halt(m.pos);
    } else if (m.type === 'wave') {
      if (producer && Array.isArray(m.v)) app.rows.paint(m.row, m.bin, m.v);
    } else if (m.type === 'stop') rec.stop();
    else if (m.type === 'mixready') { if (producer && duet?.n === m.n) duet.release(m.busy ? 'busy' : 'ready'); }
    else if (m.type === 'mixgo') { if (!producer && duet?.n === m.n) duet.release(m.at); }
    else if (m.type === 'mixstop') { if (duet?.n === m.n) { duet = null; rec.stop(); halt(m.pos); } }
    else if (m.type === 'recpause') { if (!producer) rec.pause(); }
    else if (rec.recording()) return;
    else if (m.type === 'play') { rec.stop(); startAt(m.at, m.pos); }
    else if (m.type === 'pause' || m.type === 'seek') { rec.stop(); halt(m.pos); }
    else if (m.type === 'listen') listen(m.take, duetLink(m.n));
    else if (m.type === 'mixload' && !producer) {
      // a measurement, say, is not interrupted
      if (rec.holding() && !rec.mixing()) return send({ type: 'mixready', n: m.n, busy: true });
      rec.stop(); halt(m.pos); rec.mix(duetLink(m.n), { rows: m.rows !== false });
    }
    else if (m.type === 'record' && !producer) { cancel(); rec.record(m.pos, m.row).then(report); }
  }

  /* ---------- rows ---------- */
  function apply(s) {
    // the producer deleted these: the singer's copies go too
    if (!producer) for (const r of app.rows.all()) if (!s.rows.some(x => x.id === r.id)) rec.forget(r.id).catch(() => {});
    app.rows.set(s);
    if (!producer) rec.prepare(s.selected);
  }
  async function edit(path, method, body) {
    try { await api(path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); }
    catch (e) { refresh().catch(() => {}); throw e; }
  }
  const sharedRows = () => ({
    label: producer ? 'Kijelölt sáv' : 'Felvétel ide', playText: 'Lejátszás mindkettőtöknél',
    add: (row, name, after) => edit('/rows/' + row, 'PUT', { name, after }),
    rename: (row, name) => edit('/rows/' + row, 'PUT', { name }),
    remove: row => edit('/rows/' + row, 'DELETE'),
    select: row => edit('/selected', 'PUT', { row }),
    mix: rows => edit('/mix', 'PUT', { rows }),
    beat: mute => edit('/mix', 'PUT', { rows: [], beat: mute }),
    levels: rows => edit('/levels', 'PUT', { rows }),
    beatLevels: beat => edit('/levels', 'PUT', { rows: [], beat }),
    removeExtra: id => edit('/extras/' + id, 'DELETE'),
    clips: rows => edit('/clips', 'PUT', { rows }),
    colors: rows => edit('/colors', 'PUT', { rows }),
    markers: markers => edit('/markers', 'PUT', { markers }),
    // why audio can't be moved between rows just now, or nothing
    busy: () => producer && singerUploading ? 'Az énekes még tölt fel. Próbáld újra egy pillanat múlva' : '',
    // pieces of other rows are written into this one's recording. kept: its own pieces
    async place(row, take, kept, parts) {
      const files = new Map();
      const read = t => { if (!files.has(t.id)) files.set(t.id, api('/takes/' + t.id).then(r => r.arrayBuffer())); return files.get(t.id); };
      const own = take ? { take, data: await read(take) } : null, cut = [];
      for (const part of parts) cut.push({ ...part, data: await read(part.take) });
      const next = await rec.transplant(own, cut);
      await api(`/takes/${row}/peaks`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: new Blob([JSON.stringify(next.peaks)]) });
      const clips = [...kept, ...next.clips].sort((x, y) => x[0] - y[0]);
      const headers = { 'content-type': 'audio/wav', 'x-from': next.from, 'x-length': next.length, 'x-clips': JSON.stringify(clips) };
      await api('/takes/' + row, { method: 'PUT', headers, body: new Blob([next.data]) });
      await refresh();
      return next;
    },
    // the row's audio is replaced by one with its moved pieces written into place
    async bake(take, kept, flat) {
      const next = await rec.rearrange(await (await api('/takes/' + take.id)).arrayBuffer(), take, kept);
      await api(`/takes/${take.id}/peaks`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: new Blob([JSON.stringify(next.peaks)]) });
      const headers = { 'content-type': 'audio/wav', 'x-from': next.from, 'x-length': next.length, 'x-clips': JSON.stringify(flat) };
      await api('/takes/' + take.id, { method: 'PUT', headers, body: new Blob([next.data]) });
      await refresh();
      return next.peaks;
    },
    async peaks(take) {
      try { return await (await api(`/takes/${take.id}/peaks`)).json(); }
      catch (e) {
        // recordings from before there were previews
        if (e.status !== 404) throw e;
        const found = await rec.peaksOf(await (await api('/takes/' + take.id)).arrayBuffer());
        return take.trimmed ? { ...found, first: found.first + Math.floor(take.from * 50) } : found;
      }
    },
    async play(row) {
      if (!producer) return toast('A felvételt a producer irányítja');
      if (singerPhase !== 'off' || rec.recording()) return toast('Előbb szüneteltesd a felvételt');
      const link = shared() && peers.singer ? duetLink(Date.now()) : null;
      if (link) send({ type: 'listen', take: row, n: link.n });
      await listen(row, link);
    },
  });

  /* ---------- session content ---------- */
  // changed: the producer has just sent the song, even if its names look the same
  async function refresh(first, changed) {
    const s = await (await api()).json();
    producer = s.producer; key = s.key || key;
    const stamp = JSON.stringify([s.name, s.beat, s.lyrics]);
    if (first) { await load(s); beat = stamp; }
    else if (!producer && (changed || stamp !== beat)) { await load(s); beat = stamp; toast('A producer új változatot küldött'); }
    apply(s);
  }
  async function load(s) {
    if (s.lyrics) {
      app.setData(s.lyrics, s.name);
    }
    if (s.beat) {
      // read into memory: a blob response is written to disk first, which fails when the disk is nearly full
      const data = await (await api('/beat')).arrayBuffer(), old = app.file();
      if (!old || old.name !== s.beat.name || old.size !== data.byteLength) await app.loadAudio(new File([data], s.beat.name, { type: s.beat.type }));
      if (s.producer && !s.duration) sendDuration();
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
    if (!file || !data.words.length) throw Error('Előbb töltsd be a dalszöveget és az MP3-at');
    status.textContent = 'A dal feltöltése…';
    await api('/beat', { method: 'PUT', headers: { 'content-type': file.type || 'audio/mpeg', 'x-name': encodeURIComponent(file.name) }, body: file });
    // the lyrics go last: they tell the singer's page to fetch both
    await api('/lyrics', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: app.name(), data }) });
    await sendDuration();
  }
  // how long the song is, for the dashboard. Nothing depends on it arriving
  const sendDuration = () => app.duration() ? edit('/duration', 'PUT', { duration: app.duration() }).catch(() => {}) : undefined;

  const link = () => `${location.origin}/join?s=${id}&k=${key}`;
  const copy = () => navigator.clipboard.writeText(link()).then(() => toast('Meghívólink másolva'), () => prompt('Másold ki ezt a linket az énekesnek:', link()));

  async function enter() {
    joined = true;
    document.body.classList.add('in-session', producer ? 'is-producer' : 'is-singer');
    $('rec').append(upText);
    // the singer sets up the microphone there; for the producer it stays folded until needed
    $('cardRec').classList.toggle('open', !producer);
    app.rows.use(sharedRows());
    if (producer) rec.showDelay('');
    connect();
    call.start();
    rec.preload(); // the beat and the rows are read now, not at the first press
    show();
    // recordings that didn't get through last time
    for (const row of await rec.pending(id).catch(() => [])) if (!queue.has(row)) queue.set(row, {});
    pump();
    rec.tidy().catch(() => {}); // old copies of uploaded recordings, from this and earlier sessions
  }

  const actions = {
    async new() {
      if (!app.file() || !app.data().words.length) throw Error('Előbb töltsd be a dalszöveget és az MP3-at');
      const res = await fetch('/api/sessions', { method: 'POST' });
      if (!res.ok) throw Error('A munkamenetet nem sikerült létrehozni');
      ({ id, key } = await res.json());
      try { await sendSong(); }
      catch (e) { await api('', { method: 'DELETE' }).catch(() => {}); id = null; show(); throw e; }
      history.replaceState(null, '', '/?s=' + id);
      app.rows.set({});
      await enter();
      await copy();
    },
    async link() { await copy(); },
    async send() { await sendSong(); show(); toast('Elküldve a munkamenetbe'); },
    async del() {
      if (!confirm('Törlöd a munkamenetet az alappal, a dalszöveggel és a felvételekkel együtt? Ez nem vonható vissza.')) return;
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

  addEventListener('beforeunload', e => { if (queue.size) e.preventDefault(); });

  if (id) {
    // browsers only let a page make sound after a click, so both sides press Join
    document.body.append(gate);
    const text = gate.querySelector('p'), button = gate.querySelector('button');
    refresh(true).then(() => {
      text.textContent = producer ? 'Lépj vissza a munkamenetedbe.' : 'Vedd fel a vezetékes fejhallgatót, majd lépj be.';
      button.disabled = false;
    }).catch(e => { text.textContent = e.status === 404 ? 'Ez a munkamenet már nem létezik.' : e.message; });
    button.onclick = () => { rec.unlock(); gate.remove(); enter(); };
  }
  show();

  return {
    singer: () => !!id && joined && !producer,
    id: () => id,
    // makes a session of the song that is loaded, and enters it
    create: () => actions.new(),
    // each of these returns true when the session has taken care of the action
    playPause() {
      if (joined && !producer && rec.holding() && !rec.mixing()) { toast('A felvételt a producer irányítja'); return true; }
      if (!shared()) return false;
      if (producer && singerPhase === 'rec') { send({ type: 'recpause' }); return true; }
      if (rec.mixing()) { rec.stop(); return true; }
      if (rec.recording()) return false;
      if (rec.busy()) { stopBoth(); return true; }
      if (pending || !au.paused) { send({ type: 'pause', pos: au.currentTime }); halt(au.currentTime); }
      else play(au.currentTime);
      return true;
    },
    // a shared playback of the beat is paused before one with the vocals begins
    beforeMix() {
      if (joined && singerPhase === 'rec') { toast('Előbb szüneteltesd a felvételt'); return false; }
      if (shared() && (pending || !au.paused)) { send({ type: 'pause', pos: au.currentTime }); halt(au.currentTime); }
      return true;
    },
    // the vocals are about to be wanted: both computers read them in advance
    warm() { ahead = true; if (joined && producer) send({ type: 'warm' }); },
    // called as the producer starts the song with the vocals: the singer's computer plays it too. null when it can't
    together({ rows = true } = {}) {
      if (!shared() || !producer || !peers.singer) return null;
      const link = duetLink(Date.now());
      send({ type: 'mixload', n: link.n, pos: au.currentTime, rows });
      return link;
    },
    seek() {
      if (!shared() || singerPhase === 'rec' || rec.busy()) return;
      if (pending || !au.paused) play(au.currentTime);
      else send({ type: 'seek', pos: au.currentTime });
    },
    // the producer's record button records and pauses on the singer's computer. The singer has none
    remoteRecord() {
      if (!joined) return false;
      if (!producer) return true;
      if (rec.mixing()) rec.stop(); // recording starts from where the vocals had got to
      if (singerPhase === 'rec') send({ type: 'recpause' });
      else if (rec.busy()) stopBoth();
      else if (!online() || !peers.singer) toast('Az énekes nincs csatlakozva');
      else if (!singerReady) toast('Az énekesnek előbb be kell kapcsolnia a mikrofont, és ki kell pipálnia a fejhallgatót');
      else if (!app.rows.current()) toast('Előbb adj hozzá egy sávot');
      else if (baking || app.rows.placing()) toast('Még készül az áthelyezett hang');
      else {
        cancel(); au.pause();
        const command = { type: 'record', pos: au.currentTime, row: app.rows.selected() };
        if (!app.rows.moved(command.row)) { rec.say('Indítás az énekes gépén…'); send(command); }
        else if (singerUploading) toast('Az énekes még tölt fel. Próbáld újra egy pillanat múlva');
        else prepare(command);
      }
      return true;
    },
    // true on the producer's computer, where the delay shown is the singer's
    elsewhere: () => joined && producer,
    remoteDelay(ms) {
      if (!joined || !producer) return false;
      if (singerPhase === 'rec') toast('Előbb szüneteltesd a felvételt');
      else if (!online() || !peers.singer) toast('Az énekes nincs csatlakozva');
      else { send({ type: 'delay', ms }); return true; }
      rec.showDelay(singerDelay);
      return true;
    },
    remoteCalibrate() {
      if (!joined || !producer) return false;
      if (singerPhase === 'rec') toast('Előbb szüneteltesd a felvételt');
      else if (!online() || !peers.singer) toast('Az énekes nincs csatlakozva');
      else if (!singerReady) toast('Az énekesnek előbb be kell kapcsolnia a mikrofont, és ki kell pipálnia a fejhallgatót');
      else { send({ type: 'calibrate' }); rec.say('Mérés az énekes gépén 5 másodperc múlva. Az egyik fülhallgatót tartsa a mikrofonjához.'); }
      return true;
    },
    measured(text) { if (joined && !producer) send({ type: 'note', text: 'Énekes: ' + text }); },
    recState(phase, pos, wait) { call.update(); if (joined && !producer) { cancel(); send({ type: 'rec', phase, pos, at: now() + wait * 1000, row: rec.row() }); hello(); } },
    vocal(row, bin, v) { if (joined && !producer) send({ type: 'wave', row, bin, v }); },
    // true while the singer is recording, as seen from the producer's computer
    recording: () => joined && producer && (singerPhase === 'rec' || baking),
    changed: hello,
    songChanged: show,
    take: upload,
    // the session's rows and recordings as the server has them now, or null outside a session
    // kept current by the server's messages, so recording needn't wait to ask for them
    shared: async () => joined ? { rows: app.rows.all(), takes: app.rows.takes() } : null,
    fetchShared: async takeId => (await api('/takes/' + takeId)).arrayBuffer(),
    fetchExtra: async id => (await api('/extras/' + id)).arrayBuffer(),
    // another audio file heard with the beat, such as a quiet sung version
    addExtra: file => api('/extras/' + Date.now(), { method: 'PUT', headers: { 'content-type': file.type || 'audio/mpeg', 'x-name': encodeURIComponent(file.name) }, body: file }),
  };
}

if (typeof module !== 'undefined') module.exports = { clockOffset };
else window.sharedSession = sharedSession;
}
