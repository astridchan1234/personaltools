// node tests/backupstream.cjs: backups written and read as a stream (src/backupzip.ts, src/backupplace.ts, src/backup.ts),
// on a made-up library (some 240 books of 400 KB, covers, a book's translations, a font; nothing real, no network):
//  - the web's way: the backups folder is a folder the browser writes (File System Access; here an origin-private one
//    stands for the folder picked) — a full backup made into it opens with JSZip (another reader) and holds every
//    book byte for byte; restored into an emptied library, every book comes back byte for byte (and its cover, its
//    translations, the font);
//  - stopped mid-way: a backup leaves no file in the folder, a restore leaves no book in the library;
//  - never the whole archive in memory: no piece handed to the destination is larger than CHUNK, and the most the
//    writer held at once is a few pieces, not the archive;
//  - the phone's way, through a stand-in for the native plugin (KurokawaPlugin.java backup*): the page's bytes in
//    bounded pieces, one call at a time (each waited for: back-pressure), the linked books copied by the "phone"
//    itself (their bytes never cross the bridge), stopped → backupAbort; restored from the phone's folder by ranges;
//  - the folder setting, the list (newest first, kind, size), Delete, and the automatic backups written there too,
//    the last N kept (and a full one when asked for);
//  - no credential in any of them (tests/helpers/backupleaks.cjs, backupsafe's check);
//  - the speed: the new way at least 3× as fast as the old one (JSZip's whole Blob) on the same library — both printed.
const { chromium } = require('playwright'); const http = require('http'); const path = require('path'); const fs = require('fs'); const os = require('os');
const esbuild = require('esbuild');
const { leaks, SETTINGS, LOCAL_SECRETS } = require('./helpers/backupleaks.cjs');
let fails = 0; const ok = (n, c, x) => { console.log((c ? 'ok   ' : 'FAIL ') + n + (c || x === undefined ? '' : '  ' + JSON.stringify(x).slice(0, 900))); if (!c) fails++; };
const SRC = path.resolve(__dirname, '../src');
const N = Number(process.env.KR_BK_BOOKS || 240), KB = Number(process.env.KR_BK_KB || 400);
const entry = path.join(SRC, '.kr-backupstream-entry.ts');
fs.writeFileSync(entry, `import * as db from './db'; import * as B from './backup'; import * as P from './backupplace'; import * as Z from './backupzip'; import JSZip from 'jszip';\n(window as any).T = { db, B, P, Z, JSZip };\n`);
let code;
try { code = esbuild.buildSync({ entryPoints: [entry], bundle: true, format: 'iife', write: false, platform: 'browser', logLevel: 'error', define: { 'import.meta.url': '"http://127.0.0.1/"' } }).outputFiles[0].text; } finally { fs.rmSync(entry, { force: true }); }
const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><meta charset="utf-8"><body>'); });

// (In the page: the library made, each book's SHA-256 kept by its file name.)
const MAKE = async ([N, KB]) => {
  const { db } = T.db; const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const hashes = {}; const seed = new Uint8Array(65536); crypto.getRandomValues(seed);
  for (let i = 0; i < N; i++) {
    const bytes = new Uint8Array(KB * 1024 + (i % 7) * 333); for (let o = 0; o < bytes.length; o += 65536) bytes.set(seed.subarray(0, Math.min(65536, bytes.length - o)), o);
    bytes[0] = 80; bytes[1] = 75; bytes[100] = i & 255; bytes[101] = i >> 8; bytes[bytes.length - 1] = (i * 13) & 255;
    const id = 'b' + i, fileName = `كتاب ${i}.epub`; const file = new File([bytes], fileName);
    await db.putBook({ id, title: 'Book ' + i, format: 'epub', fileName, size: bytes.length, addedAt: 1 + i, bookmarks: [{ id: 'm' + i, label: 'here', locator: { bookId: id, pct: 0.5 }, createdAt: 5 }], highlights: [], ...(i % 10 === 0 ? { cover: new Blob([new Uint8Array([137, 80, 78, 71, i & 255])], { type: 'image/png' }) } : {}) });
    await db.putFile(id, file); hashes[fileName] = await hex(file);
  }
  // a book's translations, large enough to be deflated; a font
  const tr = {}; for (let k = 0; k < 3000; k++) tr['c' + k] = 'ترجمة الفصل ' + k + ' — '.repeat(10);
  await db.setMeta('tr:b3', tr);
  await db.putFile('font:f1', new File([new Uint8Array(30000).fill(7)], 'font.ttf')); await db.setMeta('fonts', [{ id: 'f1', name: 'Mine', family: 'Mine', script: 'latin', addedAt: 1 }]);
  return hashes;
};

(async () => {
  await new Promise((r) => server.listen(0, r)); const port = server.address().port;
  const b = await chromium.launch(); const errors = [];
  const fresh = async (init) => {
    const ctx = await b.newContext(); const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message));
    if (init) await p.addInitScript(init);
    await p.goto(`http://127.0.0.1:${port}/`);
    await p.evaluate((l) => { for (const [k, v] of Object.entries(l)) localStorage.setItem(k, v); }, { ...LOCAL_SECRETS, 'kr.visual': JSON.stringify(SETTINGS), 'kr.lang': 'en' });
    await p.addScriptTag({ content: code }); await p.waitForFunction(() => !!window.T);
    return p;
  };

  /* ================= the web: a folder the browser writes ================= */
  const A = await fresh();
  const hashes = await A.evaluate(MAKE, [N, KB]);
  const MB = Object.keys(hashes).length * KB / 1024;
  ok(`0: a made-up library of ${N} books (${MB.toFixed(0)} MB)`, Object.keys(hashes).length === N);
  await A.evaluate(async () => { const root = await navigator.storage.getDirectory(); const d = await root.getDirectoryHandle('Backups', { create: true }); await T.P.setWebFolderForTests(d); navigator.canShare = () => true; navigator.share = async ({ files }) => { window.__shared = files[0]; }; });

  // ---- the folder setting
  const set = await A.evaluate(async () => { const f = T.P.backupFolder(); await T.P.resetBackupFolder(); const none = T.P.backupFolder(); const ready = T.P.folderReady(); const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups'); await T.P.setWebFolderForTests(d); return { f, none, ready, again: T.P.backupFolder(), way: T.P.backupWay() }; });
  ok('1: the backups folder set (its name shown), reset to downloads (none on the web), set again', set.f?.name === 'Backups' && set.none === null && set.ready === false && set.again?.name === 'Backups' && set.way === 'web', set);

  // ---- speed: the old way (JSZip, the whole archive one Blob) and the new (a stream), on the same library
  const speed = await A.evaluate(async () => {
    // (The old backupFull, step for step: its manifest looked up each book's Anki and audio entries, the loop each
    // book's translations, one after another; then JSZip made the whole archive one Blob.)
    const old = async () => { const t = performance.now(); const { db } = T.db; const m = await T.B.backupManifest(true); for (const bk of await db.allBooks()) { await db.getMeta(`anki:${bk.id}`); await db.getMeta(`audio:${bk.id}`); }
      const zip = new T.JSZip(); zip.file('kurokawa-backup.json', JSON.stringify(m, null, 1));
      for (const bk of await db.allBooks()) { const f = await db.getFile(bk.id); if (f) zip.file(`books/${bk.id}/${bk.fileName}`, f); if (bk.cover) zip.file(`books/${bk.id}/cover`, bk.cover); const tr = await db.getMeta(`tr:${bk.id}`), trs = await db.getMeta(`trs:${bk.id}`); if (tr || trs) zip.file(`books/${bk.id}/translations.json`, JSON.stringify({ tr: tr ?? {}, trs: trs ?? {} })); }
      for (const f of m.fonts) { const blob = await db.getFile(`font:${f.id}`); if (blob) zip.file(`fonts/${f.id}`, blob); }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }); window.__old = blob; return performance.now() - t; };
    const share = async () => { const t = performance.now(); await T.B.backupFull(undefined, { to: 'share' }); return performance.now() - t; };
    const folder = async () => { const t = performance.now(); const w = await T.B.backupFull(undefined, { to: 'folder' }); window.__w = w; return performance.now() - t; };
    const o = Math.min(await old(), await old(), await old()); const s = Math.min(await share(), await share(), await share());
    const f1 = await folder(); const list = await T.P.listBackups(); for (const x of list) await T.P.deleteBackupFile(x); const f2 = await folder();
    return { old: o, share: s, folder: Math.min(f1, f2), size: window.__w?.size, oldSize: window.__old.size, sharedSize: window.__shared?.size };
  });
  const rate = (ms) => `${(MB / (ms / 1000)).toFixed(0)} MB/s`;
  console.log(`     speed: old (JSZip, one Blob) ${speed.old.toFixed(0)} ms (${rate(speed.old)}); new to the share sheet ${speed.share.toFixed(0)} ms (${rate(speed.share)}); new into the folder ${speed.folder.toFixed(0)} ms (${rate(speed.folder)})`);
  ok(`2: the new way at least 3× as fast as the old to the same place, the share sheet (${(speed.old / speed.share).toFixed(1)}×; into the folder ${(speed.old / speed.folder).toFixed(1)}×)`, speed.old / speed.share >= 3, speed);

  // ---- the archive in the folder: listed, opened by JSZip, every book byte for byte
  const check = await A.evaluate(async () => {
    const list = await T.P.listBackups(); const f = list[0];
    const src = await T.P.backupSource(f); const z = await T.JSZip.loadAsync(src.file);
    const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const got = {}; for (const e of Object.values(z.files)) if (!e.dir && /^books\/[^/]+\/[^/]+\.epub$/.test(e.name)) got[e.name.split('/').pop()] = await hex(await e.async('arraybuffer'));
    const man = JSON.parse(await z.file('kurokawa-backup.json').async('string'));
    let jsonText = ''; for (const e of Object.values(z.files)) if (!e.dir && /\.json$/.test(e.name)) jsonText += await e.async('string');
    const tr = JSON.parse(await z.file('books/b3/translations.json').async('string'));
    const names = []; for await (const [n] of (await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups')).entries()) names.push(n);
    return { list, got, man, secret: /SECRET/.test(jsonText), tr: Object.keys(tr.tr).length, covers: Object.keys(z.files).filter((n) => n.endsWith('/cover')).length, font: !!z.file('fonts/f1'), names, zipBytes: src.size };
  });
  ok('3: one full backup listed in the folder, its kind, size and name', check.list.length === 1 && check.list[0].kind === 'full' && !check.list[0].auto && check.list[0].size === check.zipBytes && /^KurokawaReader-full-backup-\d{8}-\d{6}\.zip$/.test(check.list[0].name), check.list);
  const bad = Object.keys(hashes).filter((k) => check.got[k] !== hashes[k]);
  ok(`4: JSZip opens it; every book in it byte for byte (${Object.keys(check.got).length} of ${N})`, bad.length === 0 && Object.keys(check.got).length === N, bad.slice(0, 5));
  ok('5: covers, the translations (deflated JSON) and the font in it', check.covers === Math.ceil(N / 10) && check.tr === 3000 && check.font, check);
  ok('6: no credential in the backup in the folder (its manifest and every JSON in it)', leaks(check.man).length === 0 && !check.secret, leaks(check.man));
  ok('7: nothing but the backup in the folder (no part or temporary file)', check.names.length === 1, check.names);

  // ---- never the whole archive in memory
  const mem = await A.evaluate(async () => {
    let max = 0, total = 0, inflight = 0, maxIn = 0;
    const sink = { async write(u) { inflight++; maxIn = Math.max(maxIn, inflight); max = Math.max(max, u.length); total += u.length; await new Promise((r) => setTimeout(r, 0)); inflight--; }, async close() {}, async abort() {} };
    const r = await T.B.writeFullBackup(sink);
    return { max, total, maxHeld: r.maxHeld, size: r.size, maxIn, CHUNK: T.Z.CHUNK, AHEAD: T.Z.AHEAD };
  });
  console.log(`     memory: ${(mem.size / 1048576).toFixed(0)} MB written in pieces of at most ${(mem.max / 1048576).toFixed(1)} MB; the writer held at most ${(mem.maxHeld / 1048576).toFixed(1)} MB at once`);
  ok('8: no piece handed to the destination above CHUNK; each waited for (one at a time)', mem.max <= mem.CHUNK && mem.maxIn === 1 && mem.total === mem.size, mem);
  ok('9: the most held at once is a few pieces (the books read ahead and the piece being written: ≤ 5 × CHUNK), never the archive', mem.maxHeld <= mem.CHUNK * 5 && mem.maxHeld < mem.size / 10, mem);

  // ---- stopped mid-way: no file left
  const stop = await A.evaluate(async () => {
    const dirH = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups');
    const names = async () => { const out = []; for await (const [n] of dirH.entries()) out.push(n); return out.sort(); };
    const before = await names(); const ctl = new AbortController(); const seen = [];
    let err = null; try { await T.B.backupFull(undefined, { to: 'folder', signal: ctl.signal, onDetail: (p) => { seen.push(p); if (p.done >= p.total / 3) ctl.abort(); } }); } catch (e) { err = e.name; }
    return { err, before, after: await names(), seen: seen.slice(-1)[0], first: seen.find((p) => p.rate > 0 && p.eta >= 0) };
  });
  ok('10: a backup stopped a third of the way: Cancelled, and the folder as it was (no part of a file left)', stop.err === 'Cancelled' && JSON.stringify(stop.before) === JSON.stringify(stop.after), stop);
  ok('11: its progress said done/total, bytes, MB/s and time left as it went', stop.seen?.total === N && stop.seen.done >= 1 && stop.first?.rate > 0 && stop.first.eta >= 0 && stop.first.totalBytes > 0, [stop.first, stop.seen]);

  // ---- restored into an emptied library: stopped (nothing left), then whole (byte for byte)
  // (The library emptied, then a new page of the same browser profile: nothing of the old one in memory.)
  await A.evaluate(() => { localStorage.removeItem('kr.glossary'); });
  const A2 = await A.context().newPage(); A2.on('pageerror', (e) => errors.push(e.message));
  await A.close();
  // (A fresh profile's library: the database gone whole — the backups folder is outside it.)
  await A2.goto(`http://127.0.0.1:${port}/`); await A2.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('kurokawa-reader'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
  await A2.addScriptTag({ content: code }); await A2.waitForFunction(() => !!window.T);
  await A2.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups'); await T.P.setWebFolderForTests(d); });
  const rest = await A2.evaluate(async () => {
    const { db } = T.db; const list = (await T.P.listBackups()).filter((x) => x.kind === 'full'); const empty = (await db.allBooks()).length === 0;
    const ctl = new AbortController(); let err = null; let at = 0;
    try { await T.B.restoreFromFolder(list[0], undefined, {}, { signal: ctl.signal, onDetail: (p) => { at = p.done; if (p.done >= p.total / 3) ctl.abort(); } }); } catch (e) { err = e.name; }
    const left = (await db.allBooks()).length; const filesLeft = await new Promise((res) => { const r = indexedDB.open('kurokawa-reader'); r.onsuccess = () => { const q = r.result.transaction('files').objectStore('files').count(); q.onsuccess = () => res(q.result); }; });
    const t = performance.now(); const n = await T.B.restoreFromFolder(list[0]); const ms = performance.now() - t;
    const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const got = {}; let covers = 0, marks = 0; for (const bk of await db.allBooks()) { got[bk.fileName] = await hex(await db.getFile(bk.id)); if (bk.cover) covers++; marks += bk.bookmarks.length; }
    const b3 = (await db.allBooks()).find((x) => x.fileName === 'كتاب 3.epub');
    return { err, at, left, filesLeft, n, ms, got, covers, marks, tr: Object.keys((await db.getMeta('tr:' + b3.id)) ?? {}).length, font: !!(await db.getFile('font:f1')) };
  });
  ok('12: a restore stopped a third of the way: Cancelled, and no book (nor book file) left in the library', rest.err === 'Cancelled' && rest.at >= 1 && rest.left === 0 && rest.filesLeft === 0, { err: rest.err, at: rest.at, left: rest.left, files: rest.filesLeft });
  const badR = Object.keys(hashes).filter((k) => rest.got[k] !== hashes[k]);
  console.log(`     restore: ${N} books in ${rest.ms.toFixed(0)} ms (${rate(rest.ms)}), read where they lie in the file`);
  ok(`13: restored into the emptied library: every book byte for byte, its bookmark, covers, translations, the font`, rest.n === N && badR.length === 0 && rest.covers === Math.ceil(N / 10) && rest.marks === N && rest.tr === 3000 && rest.font, { n: rest.n, bad: badR.slice(0, 3), covers: rest.covers, marks: rest.marks, tr: rest.tr });

  // ---- automatic backups into the folder, the last N kept; a full one when asked; the list; Delete
  const auto = await A2.evaluate(async () => {
    const real = Date.now; let off = 0; Date.now = () => real() + off;
    T.B.setAutoBackupToFolder(true); T.B.setAutoBackupKeep(3);
    for (let i = 0; i < 5; i++) { off = (i + 1) * 61000; await T.B.makeAutoBackup(); }
    const notes = (await T.P.listBackups()).filter((x) => x.auto);
    T.B.setAutoBackupFull(true); off = 9 * 61000; await T.B.makeAutoBackup(); T.B.setAutoBackupFull(false);
    const all = await T.P.listBackups(); Date.now = real;
    const newest = all[0]; const src = await T.P.backupSource(newest); const z = await T.Z.openZip(src);
    const autoNotes = all.find((x) => x.auto && x.kind === 'notes'); const text = new TextDecoder().decode(await (await T.P.backupSource(autoNotes)).read(0, autoNotes.size));
    const sorted = all.every((x, i) => !i || all[i - 1].at >= x.at);
    const del = await T.P.deleteBackupFile(all.find((x) => !x.auto)); const after = await T.P.listBackups();
    return { notes: notes.map((x) => x.name), all: all.map((x) => [x.name, x.kind, x.auto, x.size]), newestKind: newest.kind, newestAuto: newest.auto, books: [...z.entries.keys()].filter((k) => k.endsWith('.epub')).length, autoMan: JSON.parse(text), sorted, del, after: after.length, before: all.length, kept: (await T.B.autoBackups()).length };
  });
  ok('14: five automatic backups made: the last 3 kept in the folder (as many as in the app)', auto.notes.length === 3 && auto.kept === 3, auto.notes);
  ok('15: a full automatic backup when asked: in the folder, a ZIP with the books', auto.newestKind === 'full' && auto.newestAuto && auto.books === N, auto.all.slice(0, 2));
  ok('16: the list newest first, with kind, size, automatic or not', auto.sorted && auto.all.every((x) => x[3] > 0 && (x[1] === 'full') === /\.zip$/.test(x[0])), auto.all);
  ok('17: Delete takes the backup out of the folder', auto.del && auto.after === auto.before - 1, auto);
  ok('18: no credential in the automatic backup in the folder', leaks(auto.autoMan).length === 0, leaks(auto.autoMan));

  // ---- the notes backup to the folder, and back
  const notes = await A2.evaluate(async () => {
    const w = await T.B.backupNotes({ to: 'folder' }); const f = (await T.P.listBackups()).find((x) => x.name === w.name);
    const n = await T.B.restoreFromFolder(f); return { w, kind: f?.kind, n };
  });
  ok('19: the notes backup saved in the folder (JSON) and restored from it', notes.kind === 'notes' && notes.n === N && /\.json$/.test(notes.w.name), notes);

  /* ================= the phone: a stand-in for the native plugin ================= */
  const FAKE = () => {
    const files = new Map(); const open = new Map(); let seq = 0; const linked = new Map(); window.__linked = linked;
    const st = window.__bridge = { writes: 0, bytes: 0, max: 0, inflight: 0, maxIn: 0, copies: 0, copied: 0, aborts: 0, reads: 0, maxRead: 0 };
    const dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); const enc = (u) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
    const crc = (u) => window.T.Z.crc32(u);
    const slow = () => new Promise((r) => setTimeout(r, 0));
    const Kurokawa = {
      pickTree: async () => ({ uri: 'content://tree/Backups', name: 'Backups' }),
      backupOpen: async (o) => { const id = 'bk' + ++seq; open.set(id, { name: o.name, parts: [] }); return { id }; },
      backupWrite: async ({ id, data }) => { st.inflight++; st.maxIn = Math.max(st.maxIn, st.inflight); const u = dec(data); st.writes++; st.bytes += u.length; st.max = Math.max(st.max, u.length); open.get(id).parts.push(u); await slow(); st.inflight--; },
      backupCopy: async ({ id, head, uri }) => { const f = linked.get(uri); if (!f) return { copied: false, size: 0, crc: 0 }; st.copies++; st.copied += f.length; open.get(id).parts.push(dec(head), f); await slow(); return { copied: true, size: f.length, crc: crc(f) }; },
      backupClose: async ({ id }) => { const o = open.get(id); open.delete(id); const all = new Uint8Array(o.parts.reduce((a, p) => a + p.length, 0)); let at = 0; for (const p of o.parts) { all.set(p, at); at += p.length; } files.set(o.name, all); return { uri: 'file:///own/' + o.name, name: o.name, size: all.length, path: 'file:///own/' + o.name }; },
      backupAbort: async ({ id }) => { st.aborts++; open.delete(id); },
      backupList: async () => ({ files: [...files].map(([name, u]) => ({ uri: 'file:///own/' + name, name, size: u.length, modified: 1 })) }),
      backupDelete: async ({ uri }) => ({ deleted: files.delete(uri.split('/').pop()) }),
      backupRead: async ({ uri, offset, length }) => { st.reads++; st.maxRead = Math.max(st.maxRead, length); const u = files.get(uri.split('/').pop()); return { data: enc(u.subarray(offset, offset + length)) }; },
    };
    window.__ownFiles = files;
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { Kurokawa, Share: { share: async (o) => { window.__sharedNative = o; } } } };
  };
  const C = await fresh(FAKE);
  const phone = await C.evaluate(async () => {
    const { db } = T.db; const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const want = {}; let kept = 0, linkedBytes = 0;
    for (let i = 0; i < 24; i++) {
      const bytes = new Uint8Array(900 * 1024 + i); crypto.getRandomValues(bytes.subarray(0, 65536)); bytes[7] = i; const name = `phone ${i}.epub`;
      if (i % 2) { const uri = `content://media/doc/${i}`; window.__linked.set(uri, bytes); linkedBytes += bytes.length; await db.putBook({ id: 'p' + i, title: name, format: 'epub', fileName: name, size: bytes.length, addedAt: 1, bookmarks: [], highlights: [], source: { uri } }); }
      else { await db.putBook({ id: 'p' + i, title: name, format: 'epub', fileName: name, size: bytes.length, addedAt: 1, bookmarks: [], highlights: [] }); await db.putFile('p' + i, new File([bytes], name)); kept += bytes.length; }
      want[name] = await hex(bytes);
    }
    const way = T.P.backupWay(); const own = T.P.hasOwnFolder();
    const w = await T.B.backupFull(undefined, { to: 'folder' });
    const st = { ...window.__bridge }; const zipBytes = window.__ownFiles.get(w.name);
    const z = await T.JSZip.loadAsync(zipBytes); const got = {}; for (const e of Object.values(z.files)) if (e.name.endsWith('.epub')) got[e.name.split('/').pop()] = await hex(await e.async('arraybuffer'));
    // stopped mid-way
    const ctl = new AbortController(); let err = null; const before = window.__ownFiles.size;
    try { await T.B.backupFull(undefined, { to: 'folder', signal: ctl.signal, onDetail: (p) => { if (p.done >= 6) ctl.abort(); } }); } catch (e) { err = e.name; }
    const afterStop = { err, files: window.__ownFiles.size, before, aborts: window.__bridge.aborts };
    // restored from the phone's folder, by ranges
    const list = await T.P.listBackups(); await db.clearAll();
    const n = await T.B.restoreFromFolder(list[0]); const back = {}; for (const bk of await db.allBooks()) back[bk.fileName] = await hex(await (await db.getFile(bk.id)).arrayBuffer());
    // the share sheet: written by the phone into its cache, handed over as a file
    await T.B.backupFull(undefined, { to: 'share' });
    return { way, own, w, st, kept, linkedBytes, zip: zipBytes.length, got, want, afterStop, n, back, reads: window.__bridge.maxRead, list: list.map((x) => [x.name, x.kind]), shared: window.__sharedNative?.files?.[0] ?? null };
  });
  ok('20: the phone\'s way found (the plugin\'s backup functions), with an own folder', phone.way === 'android' && phone.own, phone.way);
  const badP = Object.keys(phone.want).filter((k) => phone.got[k] !== phone.want[k]);
  ok('21: the phone\'s backup opens (JSZip): every book byte for byte, the linked ones copied by the phone', badP.length === 0 && Object.keys(phone.got).length === 24 && phone.st.copies === 12 && phone.st.copied === phone.linkedBytes, { bad: badP, copies: phone.st.copies });
  console.log(`     the phone: ${(phone.zip / 1048576).toFixed(1)} MB archive; ${(phone.st.bytes / 1048576).toFixed(1)} MB crossed the bridge in ${phone.st.writes} pieces (largest ${(phone.st.max / 1048576).toFixed(1)} MB); ${(phone.linkedBytes / 1048576).toFixed(1)} MB of linked books copied by the phone`);
  ok('22: the linked books\' bytes never crossed the bridge (what crossed: the kept books and the small parts)', phone.st.bytes < phone.zip - phone.linkedBytes + 64 * 1024 && phone.st.bytes >= phone.kept, phone.st);
  ok('23: the bridge took bounded pieces, one call at a time (each waited for)', phone.st.max <= 2 * 1024 * 1024 && phone.st.maxIn === 1, phone.st);
  ok('24: stopped mid-way on the phone: backupAbort called, no file kept', phone.afterStop.err === 'Cancelled' && phone.afterStop.files === phone.afterStop.before && phone.afterStop.aborts >= 1, phone.afterStop);
  const badB = Object.keys(phone.want).filter((k) => phone.back[k] !== phone.want[k]);
  ok('25: restored from the phone\'s folder by ranges (8 MB at most a read): every book byte for byte', phone.n === 24 && badB.length === 0 && phone.reads <= 8 * 1024 * 1024, { n: phone.n, bad: badB, reads: phone.reads });
  ok('26: Share on the phone: the file written by the phone, handed to the share sheet', typeof phone.shared === 'string' && /^file:\/\/\/own\/KurokawaReader-full-backup-/.test(phone.shared), phone.shared);

  ok('27: no page errors', errors.length === 0, errors);
  console.log(fails ? `${fails} FAILED` : 'all passed');
  await b.close(); server.close(); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
