// Vocal rows: the list beside the waveform, the card of the selected row, and a small preview of every row.
// Where rows are kept depends on the "store": this browser, or the shared session (see session.js).
{
const ROW_HEIGHT = 34;
const MAXBINS = 200000;

// the name of a row's downloaded file, with its number in front so files keep the order of the list
const rowFile = (number, name) => String(number).padStart(3, '0') + ' ' + (name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || 'row') + '.wav';

// app: { list, card, rec, toast, locked(), session() the session id or null, redraw() }
function vocalRows(app) {
  const { list, card, rec, toast } = app;
  let state = { rows: [], selected: null, takes: [] }, store = null, live = null;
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

  function render() {
    list.replaceChildren(...state.rows.map((r, i) => {
      const li = element('li', '', { id: r.id });
      li.classList.toggle('on', r.id === state.selected);
      li.title = r.name + ' (double-click to rename)';
      const remove = element('button', '×', { remove: '' });
      remove.title = 'Delete the row';
      li.append(element('small', String(i + 1)), element('span', r.name), remove);
      return li;
    }));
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

  function set(next) {
    const before = state.selected;
    state = { rows: next.rows || [], selected: next.selected ?? null, takes: next.takes || [] };
    if (!current()) state.selected = state.rows[0]?.id ?? null;
    for (const id of previews.keys()) if (!state.rows.some(r => r.id === id)) previews.delete(id);
    render();
    if (state.selected !== before) reveal();
    rec.rowChanged();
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
    if (take && from && p.v !== take.v && !p.loading && id !== live) {
      p.loading = true;
      const version = take.v;
      from.peaks(take)
        .then(found => { if (id !== live) { p.data = new Uint8Array(0); write(p, found.first, found.v); } })
        .catch(() => {}) // not tried again until the row changes
        .finally(() => { p.v = version; p.loading = false; app.redraw(); });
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
  function step(by) {
    const next = state.rows[state.rows.findIndex(r => r.id === state.selected) + by];
    if (next) select(next.id);
  }

  list.addEventListener('click', e => {
    const li = e.target.closest('li');
    if (!li) return;
    const button = e.target.closest('button');
    if (button) { button.blur(); return remove(+li.dataset.id); }
    // the list is redrawn when the row changes, so the second click of a double-click lands on the selected row
    select(+li.dataset.id);
  });
  list.addEventListener('dblclick', e => {
    const li = e.target.closest('li');
    if (li && !e.target.closest('button')) rename(+li.dataset.id);
  });
  card.addEventListener('click', e => {
    const b = e.target.closest('[data-card]'), row = current();
    if (!b || !row || !store) return;
    b.blur();
    const number = state.rows.indexOf(row) + 1;
    run(() => b.dataset.card === 'play' ? store.play(row.id) : store.download(row.id, rowFile(number, row.name)));
  });

  /* ---------- rows kept in this browser, outside a session ---------- */
  const remember = key => { try { localStorage.setItem(key, JSON.stringify({ rows: state.rows, selected: state.selected })); } catch (e) { toast('The browser could not store the rows'); } };
  const localStore = key => ({
    label: 'Selected row', playText: 'Play',
    add: () => remember(key), rename: () => remember(key), select: () => remember(key),
    remove: id => { remember(key); return rec.forget(id); },
    peaks: async take => ({ first: take.first, v: take.peaks }),
    play: id => rec.listen(id),
    download: (id, name) => rec.exportRow(id, name),
  });
  async function openLocal() {
    const song = rec.song(), key = 'karaoke-rows:' + song;
    store = null; previews.clear(); set({});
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
    current, entry, set, add, select, step, peaks,
    list: () => state.rows,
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

if (typeof module !== 'undefined') module.exports = { rowFile };
else Object.assign(window, { vocalRows, ROW_HEIGHT });
}
