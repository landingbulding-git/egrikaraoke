// The producer's downloads: every row as its own file in a ZIP, and the whole song mixed into one file.
{
const LOUDEST = .999;

// little-endian fields given as [size in bytes, value]
const fields = (...list) => new Uint8Array(list.flatMap(([size, value]) => Array.from({ length: size }, (_, i) => value >>> 8 * i & 255)));

// Collects files into a ZIP, one at a time. They are compressed, so the silence in front of a row takes no room
function zipper(now = new Date()) {
  const parts = [], index = [];
  let offset = 0;
  const date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate();
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  return {
    async add(name, data) {
      // a gzip stream holds what a ZIP needs: after 10 bytes the compressed data, then its checksum and a length
      const gzip = await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const body = gzip.slice(10, -8), crc = new DataView(await gzip.slice(-8).arrayBuffer()).getUint32(0, true);
      const label = new TextEncoder().encode(name);
      // version 20, names in UTF-8, compressed with deflate
      const shared = [[2, 20], [2, 0x800], [2, 8], [2, time], [2, date], [4, crc], [4, body.size], [4, data.byteLength], [2, label.length], [2, 0]];
      const header = fields([4, 0x04034b50], ...shared);
      index.push(fields([4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), label);
      parts.push(header, label, body);
      offset += header.length + label.length + body.size;
      if (offset > 4e9) throw Error('The ZIP would be larger than 4 GB');
    },
    finish() {
      const size = index.reduce((sum, p) => sum + p.length, 0), count = index.length / 2;
      const end = fields([4, 0x06054b50], [2, 0], [2, 0], [2, count], [2, count], [4, size], [4, offset], [2, 0]);
      return new Blob([...parts, ...index, end], { type: 'application/zip' });
    },
  };
}

// Adds mono rows onto the beat. beat: the channels of the song
function mixer(beat, rate) {
  let out = [beat[0], beat[1] || beat[0]].map(channel => Float32Array.from(channel));
  return {
    // at: the song position where the samples begin, in seconds
    add(samples, at) {
      const start = Math.round(at * rate), length = start + samples.length;
      if (length > out[0].length) out = out.map(channel => { const longer = new Float32Array(length); longer.set(channel); return longer; });
      for (const channel of out) for (let i = 0; i < samples.length; i++) channel[start + i] += samples[i];
    },
    // the whole mix is turned down if its loudest point would clip
    finish() {
      let peak = 0;
      for (const channel of out) for (const x of channel) if (Math.abs(x) > peak) peak = Math.abs(x);
      if (peak > LOUDEST) for (const channel of out) for (let i = 0; i < channel.length; i++) channel[i] *= LOUDEST / peak;
      return out;
    },
  };
}

// app: { rows, rec, name() of the song, download(name,data,type), toast }
function downloads(app) {
  let working = false;
  async function run(job) {
    if (working) return app.toast('Still preparing the last download');
    working = true;
    try { await job(); }
    catch (e) { app.toast(e.message); }
    working = false;
  }
  const naming = (i, tracks) => app.toast(`Preparing row ${i + 1} of ${tracks.length}…`);
  return {
    // every recorded row, muted or not, each starting where the song starts
    allRows: () => run(async () => {
      const tracks = app.rows.tracks();
      if (!tracks.length) throw Error('Nothing is recorded yet');
      const zip = zipper();
      for (const [i, track] of tracks.entries()) {
        naming(i, tracks);
        try { await zip.add(track.file, await app.rec.rowData(track)); }
        catch (e) { throw Error(`“${track.file}” could not be added: ${e.message}`); }
      }
      app.download(`${app.name() || 'song'} rows.zip`, zip.finish(), 'application/zip');
    }),
    // the beat with the rows that are heard
    song: () => run(async () => {
      const tracks = app.rows.tracks().filter(t => t.audible);
      if (!tracks.length) throw Error('No recorded row is unmuted');
      app.toast('Mixing the song…');
      const data = await app.rec.songData(tracks, i => naming(i, tracks));
      app.download(`${app.name() || 'song'} full song.wav`, data, 'audio/wav');
    }),
  };
}

if (typeof module !== 'undefined') module.exports = { zipper, mixer };
else Object.assign(window, { downloads, mixer });
}
