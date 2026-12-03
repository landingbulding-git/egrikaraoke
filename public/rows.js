// Vocal rows: the list beside the waveform, the card of the selected row, and a small preview of every row.
// Where rows are kept depends on the "store": this browser, or the shared session (see session.js).
{
const ROW_HEIGHT = 34;
const MAXBINS = 200000;

// the name of a row's downloaded file, with its number in front so files keep the order of the list
const rowFile = (number, name) => String(number).padStart(3, '0') + ' ' + (name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || 'row') + '.wav';

// ignores case and accents, so "ref" finds "Refrén"
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const matching = (rows, query) => { const wanted = plain(query.trim()); return wanted ? rows.filter(r => plain(r.name).includes(wanted)) : rows; };

// with any row soloed only the soloed ones are heard, otherwise all that aren't muted
const heard = rows => { const solo = rows.some(r => r.solo); return r => !!(solo ? r.solo : !r.mute); };

// app: { list, search (input), muteAll (button), card, rec, toast, download(name,data,type), locked(), session() the session id or null, redraw() }
function vocalRows(app) {
  const { list, search, muteAll, card, rec, toast } = app;
  let state = { rows: [], selected: null, takes: [] }, store = null, live = null;
  let shown = [], fetching = 0; // shown: the rows that match the search
  const previews = new Map(); // row id -> { v: version drawn, data, loading }

  const current = () => state.rows.find(r => r.id === state.selected);
  const entry = id => state.takes.find(t => t.id === id);
  const clock = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
  const run = f => Promise.resolve().then(f).catch(e => toast(e.message));

  const element = (tag, text, data) => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    Object.assign(n.dataset, data);
    return n;
  };

  function renderList() {
    shown = matching(state.rows, search.value);
    const audible = heard(state.rows);
    muteAll.textContent = allMuted() ? 'Unmute all' : 'Mute all';
    muteAll.disabled = !state.rows.length;
    search.placeholder = state.rows.length === 1 ? 'Search 1 row' : `Search ${state.rows.length} rows`;
    const numbers = new Map(state.rows.map((r, i) => [r.id, i + 1]));
    list.replaceChildren(...shown.map(r => {
      const li = element('li', '', { id: r.id });
      li.classList.toggle('on', r.id === state.selected);
      li.title = r.name + ' (double-click to rename)';
      const mute = element('button', 'M', { mix: 'mute' }), solo = element('button', 'S', { mix: 'solo' });
      const remove = element('button', '×', { remove: '' });
      mute.title = 'Mute'; solo.title = 'Solo'; remove.title = 'Delete the row';
      mute.setAttribute('aria-pressed', !!r.mute); solo.setAttribute('aria-pressed', !!r.solo);
      li.classList.toggle('quiet', !audible(r));
      li.append(element('small', String(numbers.get(r.id))), element('span', r.name), mute, solo, remove);
      return li;
    }));
    if (state.rows.length && !shown.length) { const none = element('li', 'No row matches'); none.className = 'none'; list.append(none); }
  }
  const allMuted = () => state.rows.length > 0 && state.rows.every(r => r.mute && !r.solo);
  function render() { renderList(); renderCard(); }
  function renderCard() {
    const row = current(), take = row && entry(row.id);
    const label = store?.label || 'Selected row';
    if (!row) return card.replaceChildren(element('small', label), element('small', label === 'Recording into' ? 'The producer has to add a row first.' : 'No row yet. Add one with “+ Row”.'));
    const buttons = element('div');
    if (take && store) buttons.append(element('button', store.playText, { card: 'play' }), element('button', 'Download WAV', { card: 'wav' }));
    card.replaceChildren(element('small', label), element('b', row.name),
      element('small', take ? `from ${clock(take.from)} to ${clock(take.from + take.length)}` : 'Nothing recorded yet'), buttons);
  }

  // keeps the selected row visible in a long list
  function reveal() {
    const li = list.querySelector('.on');
    if (!li) return;
    if (li.offsetTop < list.scrollTop) list.scrollTop = li.offsetTop;
    else if (li.offsetTop + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = li.offsetTop + ROW_HEIGHT - list.clientHeight;
  }

  // the selected row and the version of its recording
  const shownRecording = () => state.selected + ':' + entry(state.selected)?.v;
  function set(next) {
    const before = state.selected, recording = shownRecording();
    state = { rows: next.rows || [], selected: next.selected ?? null, takes: next.takes || [] };
    if (!current()) state.selected = state.rows[0]?.id ?? null;
    for (const id of previews.keys()) if (!state.rows.some(r => r.id === id)) previews.delete(id);
    render();
    if (state.selected !== before) reveal();
    // reads the recording, so only when there is something new to show
    if (shownRecording() !== recording) rec.rowChanged();
    rec.mixChanged();
    app.redraw();
  }

  /* ---------- previews: 50 values a second, counted from the start of the song ---------- */
  const preview = id => {
    if (!previews.has(id)) previews.set(id, { v: null, data: new Uint8Array(0), loading: false });
    return previews.get(id);
  };
  function write(p, first, values) {
    const end = Math.min(MAXBINS, first + values.length);
    if (end > p.data.length) { const more = new Uint8Array(end + 500); more.set(p.data); p.data = more; }
    values.forEach((x, i) => { if (first + i >= 0 && first + i < end) p.data[first + i] = +x || 0; });
  }
  // what to draw for a row. Fetches it first if the row has been recorded again since
  function peaks(id) {
    const p = preview(id), take = entry(id), from = store;
    // a few at a time: scrolling a long list asks for many at once, and each finished one asks for the next
    if (take && from && p.v !== take.v && !p.loading && id !== live && fetching < 4) {
      p.loading = true; fetching++;
      const version = take.v;
      from.peaks(take)
        .then(found => { if (id !== live) { p.data = new Uint8Array(0); write(p, found.first, found.v); } })
        .catch(() => {}) // not tried again until the row changes
        .finally(() => { p.v = version; p.loading = false; fetching--; app.redraw(); });
    }
    return p.data;
  }

  /* ---------- changing rows ---------- */
  function allowed() {
    if (!store) toast('Load the lyrics and the sound first');
    else if (app.locked()) toast('Pause the recording first');
    else return true;
    return false;
  }
  function askName(question, old = '') {
    const given = prompt(question, old);
    if (given === null) return null;
    if (!given.trim()) { toast('A row needs a name'); return null; }
    return given.trim().slice(0, 100);
  }
  // changes show at once; the store keeps them
  function add() {
    if (!allowed()) return;
    const name = askName('Name the new row');
    if (!name) return;
    search.value = ''; // the new row has to be in view
    const id = Date.now(), after = state.selected, rows = [...state.rows];
    const at = rows.findIndex(r => r.id === after);
    rows.splice(at < 0 ? rows.length : at + 1, 0, { id, name });
    set({ ...state, rows, selected: id });
    run(() => store.add(id, name, after));
  }
  function rename(id) {
    if (!store) return;
    const row = state.rows.find(r => r.id === id), name = row && askName('Rename the row', row.name);
    if (!name || name === row.name) return;
    set({ ...state, rows: state.rows.map(r => r.id === id ? { ...r, name } : r) });
    run(() => store.rename(id, name));
  }
  function remove(id) {
    if (!allowed()) return;
    const at = state.rows.findIndex(r => r.id === id);
    if (at < 0 || !confirm(`Delete the row “${state.rows[at].name}” and its recording? This can't be undone.`)) return;
    const rows = state.rows.filter(r => r.id !== id);
    const selected = state.selected === id ? rows[Math.min(at, rows.length - 1)]?.id : state.selected;
    set({ rows, selected, takes: state.takes.filter(t => t.id !== id) });
    run(() => store.remove(id));
  }
  function select(id) {
    if (id === state.selected || !allowed()) return;
    set({ ...state, selected: id });
    run(() => store.select(id));
  }
  // up and down move through the rows that are shown
  function step(by) {
    const at = shown.findIndex(r => r.id === state.selected);
    const next = shown[at < 0 ? 0 : at + by];
    if (next) select(next.id);
  }

  /* ---------- mute and solo ---------- */
  function mix(changes) {
    if (!store) return toast('Load the lyrics and the sound first');
    const by = new Map(changes.map(c => [c.id, c]));
    set({ ...state, rows: state.rows.map(r => by.has(r.id) ? { ...r, ...by.get(r.id) } : r) });
    run(() => store.mix(changes));
  }
  function toggle(id, field) {
    const r = state.rows.find(x => x.id === id);
    if (r) mix([{ id, mute: !!r.mute, solo: !!r.solo, [field]: !r[field] }]);
  }
  const toggleAll = () => { const mute = !allMuted(); mix(state.rows.map(r => ({ id: r.id, mute, solo: false }))); };
  // every recording, with its file name and whether it is to be heard
  function tracks() {
    const audible = heard(state.rows);
    return state.rows.map((r, i) => entry(r.id) && { ...entry(r.id), file: rowFile(i + 1, r.name), audible: audible(r) }).filter(Boolean);
  }

  /* ---------- search ---------- */
  function filter() {
    renderList();
    list.scrollTop = 0;
    if (!search.value) reveal();
    app.redraw();
  }
  const clearSearch = () => { if (search.value) { search.value = ''; filter(); } };
  search.addEventListener('input', filter);
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); clearSearch(); search.blur(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (!shown.length) return toast('No row matches');
      select(shown[0].id);
      search.blur(); // so Space and the arrows work again
    }
  });

  list.addEventListener('click', e => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const button = e.target.closest('button');
    if (button) { button.blur(); return button.dataset.mix ? toggle(+li.dataset.id, button.dataset.mix) : remove(+li.dataset.id); }
    // the list is redrawn when the row changes, so the second click of a double-click lands on the selected row
    select(+li.dataset.id);
  });
  list.addEventListener('dblclick', e => {
    const li = e.target.closest('li[data-id]');
    if (li && !e.target.closest('button')) rename(+li.dataset.id);
  });
  card.addEventListener('click', e => {
    const b = e.target.closest('[data-card]'), row = current();
    if (!b || !row || !store) return;
    b.blur();
    const number = state.rows.indexOf(row) + 1;
    run(async () => b.dataset.card === 'play' ? store.play(row.id)
      : app.download(rowFile(number, row.name), await rec.rowData(entry(row.id)), 'audio/wav'));
  });

  /* ---------- rows kept in this browser, outside a session ---------- */
  const remember = key => { try { localStorage.setItem(key, JSON.stringify({ rows: state.rows, selected: state.selected })); } catch (e) { toast('The browser could not store the rows'); } };
  const localStore = key => ({
    label: 'Selected row', playText: 'Play',
    add: () => remember(key), rename: () => remember(key), select: () => remember(key), mix: () => remember(key),
    remove: id => { remember(key); return rec.forget(id); },
    peaks: async take => ({ first: take.first, v: take.peaks }),
    play: id => rec.listen(id),
  });
  async function openLocal() {
    const song = rec.song(), key = 'karaoke-rows:' + song;
    store = null; previews.clear(); search.value = ''; set({});
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch (e) {}
    const takes = await rec.infos(!saved);
    if (song !== rec.song() || app.session()) return;
    // recordings made before there were rows get one each, the newest first
    saved ||= { rows: [...takes].sort((a, b) => b.id - a.id).map((t, i) => ({ id: t.id, name: 'Row ' + (i + 1) })) };
    store = localStore(key);
    set({ ...saved, takes });
    remember(key);
  }

  render();

  return {
    current, entry, set, add, select, step, peaks, clearSearch, toggleAll, tracks,
    audible: id => { const r = state.rows.find(x => x.id === id); return !!r && heard(state.rows)(r); },
    all: () => state.rows,
    // the rows in view order, narrowed by the search
    list: () => shown,
    selected: () => state.selected,
    use: next => { store = next; previews.clear(); render(); app.redraw(); },
    openLocal: () => run(openLocal),
    // a recording was saved on this computer
    saved: () => { if (!app.session()) run(async () => set({ ...state, takes: await rec.infos() })); },
    // the row being recorded, drawn as it is sung
    live: id => { live = id; },
    paint: (id, first, values) => {
      if (!state.rows.some(r => r.id === id)) return;
      write(preview(id), first, values);
      app.redraw();
    },
  };
}

if (typeof module !== 'undefined') module.exports = { rowFile, matching, heard };
else Object.assign(window, { vocalRows, ROW_HEIGHT });
}
