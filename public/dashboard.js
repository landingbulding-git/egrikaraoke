// The producer's dashboard: every session, to go back into, rename or delete, and a new one made from two files.
// It covers the studio until a session is made or the studio is asked for on its own.
{
const ALLOWANCE = 10e9; // R2's free storage

const length = s => s ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '–:––';
const size = b => b >= 1e9 ? (b / 1e9).toFixed(1).replace('.', ',') + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
function day(ms, now = new Date()) {
  if (!ms) return '–';
  const d = new Date(ms), start = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const ago = Math.round((start(now) - start(d)) / 864e5);
  if (!ago) return 'ma ' + d.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' });
  if (ago === 1) return 'tegnap';
  return d.toLocaleDateString('hu-HU', { ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }), month: 'short', day: 'numeric' });
}
const title = s => s.name || s.file || 'Névtelen munkamenet';
// ignores case and accents
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
function arranged(sessions, query, order) {
  const wanted = plain(query.trim());
  return sessions.filter(s => !wanted || plain(title(s)).includes(wanted))
    .sort(order === 'name' ? (a, b) => title(a).localeCompare(title(b), 'hu') : (a, b) => b.opened - a.opened);
}

/* ---------- artwork, drawn from the session's id so each keeps its own ---------- */
const LOOKS = [['#12272d', '#150e0b', '#f0a066', '#6fb4b4'], ['#241433', '#0e0a14', '#d78bf0', '#7d8cf0'], ['#2d1712', '#120a08', '#ff8d6b', '#f0c566'],
  ['#0f2a22', '#08110e', '#74e0b0', '#d9e07a'], ['#101d36', '#080b14', '#6ba8ff', '#8ee0f0'], ['#2b1020', '#10070c', '#ff7aa8', '#f0a066'], ['#22241a', '#0d0e09', '#e0d27a', '#9cc48a']];
function cover(id) {
  const cv = document.createElement('canvas'), W = cv.width = 900, H = cv.height = 360, c = cv.getContext('2d');
  const n = parseInt(id.slice(0, 6), 16) || 0, [top, bottom, one, two] = LOOKS[n % LOOKS.length];
  cv.setAttribute('aria-hidden', 'true');
  const base = c.createLinearGradient(0, 0, W * .4, H);
  base.addColorStop(0, top); base.addColorStop(1, bottom);
  c.fillStyle = base; c.fillRect(0, 0, W, H);
  const glow = (x, y, r, colour) => {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, colour + '55'); g.addColorStop(1, colour + '00');
    c.fillStyle = g; c.fillRect(0, 0, W, H);
  };
  glow(W * .85, H * .9, W * .5, one); glow(W * .15, 0, W * .45, two);
  const ribbon = (y, height, turns, shift, colour) => {
    c.strokeStyle = colour; c.lineWidth = 1.3;
    for (let line = 0; line < 24; line++) {
      const k = line / 23;
      c.globalAlpha = .08 + .42 * Math.sin(k * Math.PI);
      c.beginPath();
      for (let x = 0; x <= W; x += 6) {
        const u = x / W, swell = .25 + .75 * Math.sin(u * Math.PI) ** 2;
        const wave = Math.sin(u * turns + shift + k * 2.1) + .45 * Math.sin(u * turns * 2.3 - shift + k * 3.4);
        c[x ? 'lineTo' : 'moveTo'](x, y + wave * height * swell + (k - .5) * height * .9);
      }
      c.stroke();
    }
    c.globalAlpha = 1;
  };
  ribbon(H * (.5 + n % 3 * .08), 55, 6 + n % 5 * 1.7, n % 17 * 1.9, one);
  ribbon(H * (.36 + n % 2 * .2), 34, 10 + n % 4, n % 13 * 3.1, two);
  return cv;
}

/* ---------- the screen ---------- */
const el = (tag, className, ...children) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return n;
};
const button = (text, className, act) => {
  const b = el('button', className, text);
  b.type = 'button'; b.onclick = act;
  return b;
};
const link = (text, className, href) => { const a = el('a', className, text); a.href = href; return a; };

async function api(path, options) {
  const res = await fetch('/api/sessions' + path, options);
  if (res.ok) return res.headers.get('content-type')?.includes('json') ? res.json() : null;
  const j = await res.json().catch(() => null);
  throw Object.assign(Error(res.status === 401 ? 'Lejárt a bejelentkezés. Töltsd újra az oldalt.' : j?.error || 'Szerverhiba ' + res.status), { status: res.status });
}

// every session with its summary, a few at a time. failed: how many could not be read
async function load() {
  const { ids } = await api(''), sessions = [];
  let next = 0, failed = 0;
  await Promise.all([1, 2, 3, 4, 5, 6].map(async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try { sessions.push({ id, ...await api(`/${id}/summary`) }); }
      catch (e) { if (e.status !== 404) failed++; }
    }
  }));
  return { sessions, failed };
}

// app: { toast, create(lyricsFile, soundFile, name) makes a session and enters it, studio() the studio without one }
function dashboard(app) {
  let sessions = null, order = 'recent', loading = false, veil = null, busy = false;
  const covers = new Map();
  const art = id => covers.get(id) || covers.set(id, cover(id)).get(id);

  const root = el('div'), hero = el('div'), grid = el('div', 'd-grid'), count = el('span'), note = el('div', 'd-note');
  root.id = 'dash';
  const search = el('input');
  search.type = 'search'; search.placeholder = 'Keresés név szerint'; search.setAttribute('aria-label', search.placeholder);
  search.oninput = () => cards();
  const sorting = el('div', 'seg');
  for (const [key, text] of [['recent', 'Legutóbbi'], ['name', 'Név']]) {
    const b = button(text, key === order ? 'on' : '', () => { order = key; for (const x of sorting.children) x.classList.toggle('on', x === b); cards(); });
    sorting.append(b);
  }
  root.append(el('div', 'd-wrap',
    el('div', 'd-top', el('div', 'd-logo', el('i'), el('b', 'brand', 'EGRIPROD'), 'EgriKaraoke'),
      button('Stúdió munkamenet nélkül', 'd-btn', () => { close(); app.studio(); }),
      button('+ Új munkamenet', 'd-btn d-main', () => create()),
      link('Kijelentkezés', 'd-btn', '/logout')),
    hero,
    el('div', 'd-bar', el('h3', '', 'Munkamenetek', count), search, sorting),
    grid, note));

  const rejoin = s => '/?s=' + s.id;
  const invite = s => {
    const url = `${location.origin}/join?s=${s.id}&k=${s.key}`;
    navigator.clipboard.writeText(url).then(() => app.toast('Meghívólink másolva'), () => prompt('Másold ki ezt a linket az énekesnek:', url));
  };
  const closeMenu = () => root.querySelector('.d-menu')?.remove();

  function card(s) {
    const picture = el('div', 'd-art', art(s.id), s.singer ? el('span', 'd-badge d-live', 'Az énekes itt van') : !s.recorded && el('span', 'd-badge', 'Még nincs felvétel'));
    const open = link('▶', 'd-open', rejoin(s));
    open.title = 'Visszalépés'; open.setAttribute('aria-label', 'Visszalépés: ' + title(s));
    const more = button('⋯', 'd-more', e => {
      e.stopPropagation();
      const had = box.querySelector('.d-menu');
      closeMenu();
      if (had) return;
      box.append(el('div', 'd-menu',
        s.key && button('Meghívólink másolása', '', () => invite(s)),
        button('Átnevezés', '', () => rename(s)),
        button('Munkamenet törlése', 'd-warn', () => remove(s))));
    });
    more.title = 'További lehetőségek'; more.setAttribute('aria-label', more.title);
    const name = el('h4', '', title(s));
    name.title = title(s);
    const box = el('article', 'd-card', picture, more, open, el('div', 'd-info', name, el('p', '', s.file),
      el('div', 'd-stats', el('span', '', length(s.duration)), el('span', '', s.rows + ' sáv'), el('span', '', size(s.size)), el('span', '', day(s.opened)))));
    return box;
  }

  function cards() {
    if (!sessions) return;
    const found = arranged(sessions, search.value, order);
    const add = button('', 'd-new', () => create());
    add.append(el('i', '', '+'), 'Új munkamenet');
    grid.replaceChildren(...found.map(card), ...(found.length || !search.value ? [add] : [el('p', 'd-note', 'Nincs ilyen munkamenet.')]));
  }

  function render() {
    count.textContent = sessions.length;
    const last = arranged(sessions, '', 'recent')[0];
    const text = last
      ? el('div', 'd-text', el('span', 'd-kicker', 'Folytasd, ahol abbahagytad'), el('h2', '', title(last)),
        el('div', 'd-meta', last.singer && el('span', 'd-live', 'Az énekes itt van'), el('span', '', last.rows + ' sáv'),
          el('span', '', last.recorded + ' felvéve'), el('span', '', 'Utoljára megnyitva: ' + day(last.opened))),
        el('div', 'd-actions', link('▶ Visszalépés', 'd-btn d-main', rejoin(last)), last.key && button('Meghívólink másolása', 'd-btn', () => invite(last))))
      : el('div', 'd-text', el('span', 'd-kicker', 'Üdv!'), el('h2', '', 'Még nincs munkameneted'),
        el('div', 'd-meta', 'Tölts fel egy dalszöveget és egy zenét, és hívd meg az énekest.'),
        el('div', 'd-actions', button('+ Új munkamenet', 'd-btn d-main', () => create())));
    // a copy of the card's artwork, as one canvas can only be in one place
    const backdrop = cover(last?.id || '000000');
    hero.replaceChildren(el('div', 'd-hero', backdrop, text));
    cards();
    const used = sessions.reduce((sum, s) => sum + s.size, 0), bar = el('i');
    bar.style.width = Math.min(100, used / ALLOWANCE * 100) + '%';
    note.replaceChildren(el('span', '', 'Tárhely'), el('span', 'd-track', bar), el('span', '', `${size(used || 0)} a 10 GB ingyenes keretből (csak ez az alkalmazás)`));
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    if (!sessions) grid.replaceChildren(el('p', 'd-note', 'Munkamenetek betöltése…'));
    try {
      const found = await load();
      sessions = found.sessions;
      render();
      if (found.failed) app.toast(`${found.failed} munkamenetet nem sikerült betölteni`);
    } catch (e) {
      if (!sessions) grid.replaceChildren(el('p', 'd-note', e.message, button('Újra', 'd-btn', () => refresh())));
      else app.toast(e.message);
    }
    loading = false;
  }

  /* ---------- dialogs ---------- */
  function shut() { if (!busy) { veil?.remove(); veil = null; } }
  // a dialog with a form: submit() does the work, and what it throws is shown
  function dialog(heading, parts, action, className, submit) {
    shut(); closeMenu();
    const error = el('p', 'd-error'), go = el('button', 'd-btn ' + className, action), cancel = button('Mégse', 'd-btn', shut);
    error.setAttribute('role', 'alert');
    go.type = 'submit';
    const form = el('form', 'd-box', el('h3', '', heading), ...parts, error, el('div', 'd-end', cancel, go));
    form.onsubmit = async e => {
      e.preventDefault();
      if (busy || go.disabled) return;
      busy = true; error.textContent = ''; go.disabled = cancel.disabled = true; go.textContent = 'Folyamatban…';
      try { await submit(); busy = false; shut(); }
      catch (x) { busy = false; error.textContent = x.message; go.disabled = cancel.disabled = false; go.textContent = action; }
    };
    veil = el('div', 'd-veil', form);
    veil.setAttribute('role', 'dialog'); veil.setAttribute('aria-modal', 'true');
    root.append(veil);
    return go;
  }
  const field = (label, value = '') => {
    const input = el('input');
    input.value = value; input.maxLength = 200; input.autocomplete = 'off';
    return { input, box: el('label', 'd-field', label, input) };
  };

  function create() {
    const files = {}, name = field('A munkamenet neve');
    let go;
    const check = () => { go.disabled = !(files.lyrics && files.sound && name.input.value.trim()); };
    const picker = (key, heading, accept, fits, wrong) => {
      const input = el('input'), said = el('small', '', 'Húzd ide, vagy kattints');
      input.type = 'file'; input.accept = accept;
      const box = el('label', 'd-file', el('b', '', heading), said, input);
      const take = file => {
        if (!file || busy) return;
        if (!fits(file)) return app.toast(wrong);
        files[key] = file; said.textContent = '✓ ' + file.name; box.classList.add('ok');
        if (key === 'sound' && !name.input.value.trim()) name.input.value = file.name.replace(/\.[^.]+$/, '');
        check();
      };
      input.onchange = () => take(input.files[0]);
      box.ondragover = e => e.preventDefault();
      box.ondrop = e => { e.preventDefault(); take(e.dataTransfer.files[0]); };
      return box;
    };
    name.input.oninput = () => check();
    go = dialog('Új munkamenet', [
      el('p', '', 'Add hozzá mindkét fájlt. A munkamenet létrehozása után az énekes meghívólinkje a vágólapra kerül.'),
      el('div', 'd-files',
        picker('lyrics', 'Dalszöveg (SRT / JSON)', '.srt,.json', f => /\.(srt|json)$/i.test(f.name), 'A dalszöveg időzített SRT- vagy JSON-fájl legyen'),
        picker('sound', 'Zene (MP3)', 'audio/*,.mp3,.wav', f => f.type.startsWith('audio/') || /\.(mp3|wav)$/i.test(f.name), 'Ez nem hangfájl')),
      name.box,
    ], 'Munkamenet létrehozása', 'd-main', async () => {
      await app.create(files.lyrics, files.sound, name.input.value.trim());
      close();
    });
    check();
  }

  function rename(s) {
    const name = field('Új név', title(s));
    const go = dialog('Átnevezés', [name.box], 'Mentés', 'd-main', async () => {
      const next = name.input.value.trim();
      await api(`/${s.id}/name`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: next }) });
      s.name = next;
      render();
    });
    name.input.oninput = () => { go.disabled = !name.input.value.trim(); };
    name.input.select();
  }

  function remove(s) {
    const name = field('A megerősítéshez írd be a munkamenet nevét');
    name.input.placeholder = title(s);
    const go = dialog(`Törlöd ezt: „${title(s)}”?`, [
      el('p', '', `Az alap, a dalszöveg, ${s.rows} sáv és minden felvétel törlődik nálad és az énekesnél is. Ez nem vonható vissza.`), name.box,
    ], 'Munkamenet törlése', 'd-red', async () => {
      try { await api('/' + s.id, { method: 'DELETE' }); }
      catch (e) { if (e.status !== 404) throw e; }
      sessions = sessions.filter(x => x !== s);
      render();
      app.toast('A munkamenet törölve');
    });
    const check = () => { go.disabled = name.input.value.trim() !== title(s).trim(); };
    name.input.oninput = check;
    check();
    name.input.focus();
  }

  /* ---------- open and closed ---------- */
  const outside = e => { if (!e.target.closest?.('.d-menu')) closeMenu(); };
  const escape = e => { if (e.key === 'Escape') { closeMenu(); shut(); } };
  const again = () => { if (!veil) refresh(); };
  function close() {
    removeEventListener('click', outside); removeEventListener('keydown', escape); removeEventListener('focus', again);
    veil = null; busy = false;
    root.remove();
    document.body.classList.remove('dash');
  }
  document.body.classList.add('dash');
  document.body.append(root);
  addEventListener('click', outside); addEventListener('keydown', escape);
  // coming back to the tab shows who has joined and what has changed since
  addEventListener('focus', again);
  refresh();
}

if (typeof module !== 'undefined') module.exports = { length, size, day, arranged };
else window.dashboard = dashboard;
}
