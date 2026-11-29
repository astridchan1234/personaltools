// A full backup's ZIP, written and read as a stream (src/backup.ts): never the whole archive in memory.
//
// Writing: entries go out one after another to a ByteSink (a file the browser writes, the phone's or the computer's
// native writer, a Blob made of references for sharing). Book files are STORED (EPUB, CBZ, PDF, pictures, fonts are
// compressed already: deflating them again costs time and wins nothing); a large JSON part (a book's translations) is
// deflated at level 1, the fastest. A book is read a few megabytes at a time, the next pieces read while one is
// written (a small bounded read-ahead), its CRC-32 counted as it passes. A book the shell can read itself (a phone's
// linked file, a computer's path) is copied by the shell straight into the archive: its bytes never cross into the
// page. Entries carry a data descriptor (the CRC known only once the bytes have passed); the central directory at
// the end has every size and CRC, ZIP64 when the archive passes 4 GB.
//
// Reading: the central directory read from the end of the file, an entry's bytes read where they lie (a slice of the
// file: no copy for a stored book), its CRC checked.
import pako from 'pako';
import { crc32 } from './zipstore';

// (CRC-32 slice-by-8: zipstore.ts's.)
export { crc32 };

/* ---------- CRC-32 off the page's thread ----------
 * A book read ahead has its CRC counted in a Worker (made from the text below: no file of its own, so it is there in
 * every build) while the page goes on reading and writing — the count no longer waits its turn on the page's thread.
 * The bytes go to the worker and come back (transferred, not copied). Where no worker can be made: counted here. */
const CRC_WORKER = `const T=new Uint32Array(2048);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;T[n]=c>>>0}for(let k=1;k<8;k++)for(let n=0;n<256;n++){const p=T[(k-1)*256+n];T[k*256+n]=(p>>>8)^T[p&255]}
function crc(b){let c=-1>>>0,i=0;const n=b.length;for(;i+8<=n;i+=8){const a=(c^(b[i]|(b[i+1]<<8)|(b[i+2]<<16)|(b[i+3]<<24)))>>>0;c=T[1792+(a&255)]^T[1536+((a>>>8)&255)]^T[1280+((a>>>16)&255)]^T[1024+(a>>>24)]^T[768+b[i+4]]^T[512+b[i+5]]^T[256+b[i+6]]^T[b[i+7]]}for(;i<n;i++)c=T[(c^b[i])&255]^(c>>>8);return(~c)>>>0}
onmessage=(e)=>{const{id,buf}=e.data;postMessage({id,crc:crc(new Uint8Array(buf)),buf},[buf])};`;
let crcWorker: Worker | null | undefined; let crcSeq = 0; let crcIdle = 0;
const crcWaiting = new Map<number, (r: { crc: number; bytes: Uint8Array }) => void>();
function worker(): Worker | null {
  if (crcWorker !== undefined) return crcWorker;
  try {
    const url = URL.createObjectURL(new Blob([CRC_WORKER], { type: 'text/javascript' }));
    crcWorker = new Worker(url); URL.revokeObjectURL(url);
    crcWorker.onmessage = (e: MessageEvent<{ id: number; crc: number; buf: ArrayBuffer }>) => { const f = crcWaiting.get(e.data.id); crcWaiting.delete(e.data.id); f?.({ crc: e.data.crc >>> 0, bytes: new Uint8Array(e.data.buf) }); };
    crcWorker.onerror = () => { const w = crcWorker; crcWorker = null; w?.terminate(); for (const [, f] of crcWaiting) void f; };
  } catch { crcWorker = null; }
  return crcWorker;
}
/** The CRC-32 of `bytes` (all of its buffer), counted in the worker → it and the bytes (given back). */
export function crcOff(bytes: Uint8Array): Promise<{ crc: number; bytes: Uint8Array }> {
  const w = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.length >= 65536 ? worker() : null;
  if (!w) return Promise.resolve({ crc: crc32(bytes), bytes });
  window.clearTimeout(crcIdle);
  return new Promise((res) => {
    const id = ++crcSeq;
    crcWaiting.set(id, (r) => { if (!crcWaiting.size) crcIdle = window.setTimeout(() => { crcWorker?.terminate(); crcWorker = undefined; }, 15000); res(r); });
    w.postMessage({ id, buf: bytes.buffer }, [bytes.buffer as ArrayBuffer]);
  });
}

/* ---------- where the archive goes ---------- */
/** A file the shell reads itself: a phone's content:// or file:// address, a computer's path. */
export interface NativeSource { uri?: string; tree?: string; path?: string }
export interface ByteSink {
  /** The next bytes of the archive (the caller waits: that wait is the back-pressure). */
  write(bytes: Uint8Array): Promise<void>;
  /** This Blob's bytes, next, by reference (they were read already, for the CRC): a sink that makes a Blob. */
  blob?(b: Blob): Promise<void>;
  /** A file copied by the shell straight into the archive, after `head` (its entry's header) → its size and CRC-32;
   *  null when the shell cannot open it — then nothing is written, the header neither (the page reads it instead). */
  copy?(src: NativeSource, head: Uint8Array): Promise<{ size: number; crc: number } | null>;
  close(): Promise<void>;
  /** Stopped: what was written taken away (no part of an archive is left behind). */
  abort(): Promise<void>;
}

/** The piece a sink is given at most at once, and the read-ahead's depth (the page holds at most CHUNK × (AHEAD + 1)). */
export const CHUNK = 2 * 1024 * 1024;
export const AHEAD = 2;
/** JSON parts larger than this are deflated (level 1); smaller ones and every book file are stored. */
export const DEFLATE_OVER = 64 * 1024;

export class Cancelled extends Error { constructor() { super('cancelled'); this.name = 'Cancelled'; } }

const enc = new TextEncoder();
const dosTime = (d: Date) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
const dosDate = (d: Date) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;

type Central = { name: Uint8Array; method: number; flags: number; crc: number; csize: number; usize: number; offset: number };

/** The pieces of a Blob, CHUNK at a time, with up to AHEAD more read while one is used. */
export async function* readAhead(b: Blob, chunk = CHUNK, ahead = AHEAD): AsyncGenerator<Uint8Array> {
  const q: Promise<Uint8Array>[] = []; let at = 0;
  const more = () => { while (q.length <= ahead && at < b.size) { const s = b.slice(at, at + chunk); at += chunk; q.push(s.arrayBuffer().then((x) => new Uint8Array(x))); } };
  more();
  while (q.length) { const p = q.shift()!; more(); yield await p; }
}

export class ZipWriter {
  private pos = 0; private central: Central[] = [];
  private buf: Uint8Array; private fill = 0;
  private date = new Date(); private time: number; private day: number;
  /** The most bytes this writer held for the sink at once (its buffer and the read-ahead): for the tests. */
  maxHeld = 0;
  /** Bytes of book data that went into the archive (for the progress). */
  onBytes?: (n: number) => void;
  constructor(private sink: ByteSink, private signal?: AbortSignal, private chunk = CHUNK) { this.buf = new Uint8Array(chunk); this.time = dosTime(this.date); this.day = dosDate(this.date); }

  get written(): number { return this.pos + this.fill; }
  private check(): void { if (this.signal?.aborted) throw new Cancelled(); }
  private async flush(): Promise<void> { if (!this.fill) return; const out = this.buf.slice(0, this.fill); this.fill = 0; await this.sink.write(out); this.pos += out.length; }
  /** Bytes into the buffer, handed to the sink a chunk at a time. */
  private async put(u8: Uint8Array): Promise<void> {
    let i = 0;
    // (A whole piece and nothing waiting: handed over as it is, not copied.)
    if (!this.fill && u8.length >= this.buf.length) { await this.sink.write(u8); this.pos += u8.length; return; }
    while (i < u8.length) {
      const n = Math.min(this.buf.length - this.fill, u8.length - i);
      this.buf.set(u8.subarray(i, i + n), this.fill); this.fill += n; i += n;
      if (this.fill === this.buf.length) await this.flush();
    }
  }
  private local(name: Uint8Array, method: number, flags: number, crc: number, csize: number, usize: number): Uint8Array {
    const h = new Uint8Array(30 + name.length); const v = new DataView(h.buffer);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, flags, true); v.setUint16(8, method, true);
    v.setUint16(10, this.time, true); v.setUint16(12, this.day, true); v.setUint32(14, crc, true); v.setUint32(18, csize, true); v.setUint32(22, usize, true);
    v.setUint16(26, name.length, true); v.setUint16(28, 0, true); h.set(name, 30);
    return h;
  }
  private descriptor(crc: number, size: number): Uint8Array {
    const big = size > 0xfffffffe;
    const d = new Uint8Array(big ? 24 : 16); const v = new DataView(d.buffer);
    v.setUint32(0, 0x08074b50, true); v.setUint32(4, crc, true);
    if (big) { v.setBigUint64(8, BigInt(size), true); v.setBigUint64(16, BigInt(size), true); } else { v.setUint32(8, size, true); v.setUint32(12, size, true); }
    return d;
  }

  /** A part made here (the manifest, a book's translations): its bytes known, so its header says all. */
  async addBytes(path: string, data: Uint8Array, deflate = data.length > DEFLATE_OVER): Promise<void> {
    this.check();
    const name = enc.encode(path); const crc = crc32(data);
    let body = data; let method = 0;
    if (deflate) { const z = pako.deflateRaw(data, { level: 1 }); if (z.length < data.length) { body = z; method = 8; } }
    const offset = this.written;
    await this.put(this.local(name, method, 0x0800, crc, body.length, data.length)); await this.put(body);
    this.central.push({ name, method, flags: 0x0800, crc, csize: body.length, usize: data.length, offset });
  }
  async addText(path: string, text: string): Promise<void> { await this.addBytes(path, enc.encode(text)); }

  /** A Blob (a book kept by the app), stored. `whole`: its bytes, read already (a small book read ahead): its CRC
   *  counted from them and its header written with it; else read a few megabytes at a time, a data descriptor after. */
  async addBlob(path: string, b: Blob, whole?: Uint8Array, wholeCrc?: number): Promise<void> {
    this.check();
    const name = enc.encode(path); const offset = this.written;
    if (whole && whole.length === b.size) {
      const crc = wholeCrc ?? crc32(whole); this.held(whole.length + this.fill);
      await this.put(this.local(name, 0, 0x0800, crc, whole.length, whole.length));
      if (this.sink.blob) { await this.flush(); await this.sink.blob(b); this.pos += b.size; } else await this.put(whole);
      this.onBytes?.(whole.length);
      this.central.push({ name, method: 0, flags: 0x0800, crc, csize: whole.length, usize: whole.length, offset });
      return;
    }
    const flags = 0x0808;
    await this.put(this.local(name, 0, flags, 0, 0, 0));
    let crc = 0; let size = 0;
    if (this.sink.blob) {
      // (A sink that takes Blobs: the book by reference; its bytes read only to be counted.)
      await this.flush();
      for await (const part of readAhead(b, this.chunk)) { this.check(); crc = crc32(part, crc); size += part.length; this.held(part.length * (AHEAD + 1)); this.onBytes?.(part.length); }
      await this.sink.blob(b); this.pos += size;
    } else {
      for await (const part of readAhead(b, this.chunk)) { this.check(); crc = crc32(part, crc); size += part.length; this.held(part.length * (AHEAD + 1) + this.fill); await this.put(part); this.onBytes?.(part.length); }
    }
    await this.put(this.descriptor(crc, size));
    this.central.push({ name, method: 0, flags, crc, csize: size, usize: size, offset });
  }

  /** A file the shell copies itself; false when it cannot (nothing written: the caller reads it and calls addBlob). */
  async addNative(path: string, src: NativeSource): Promise<boolean> {
    if (!this.sink.copy) return false;
    this.check();
    const name = enc.encode(path); const flags = 0x0808;
    // (What waits goes out first; the header goes with the shell's copy, so a file it cannot open leaves nothing.)
    await this.flush();
    const offset = this.written; const head = this.local(name, 0, flags, 0, 0, 0);
    const got = await this.sink.copy(src, head);
    if (!got) return false;
    this.pos += head.length + got.size; this.onBytes?.(got.size);
    await this.put(this.descriptor(got.crc, got.size));
    this.central.push({ name, method: 0, flags, crc: got.crc >>> 0, csize: got.size, usize: got.size, offset });
    return true;
  }
  private held(n: number): void { if (n > this.maxHeld) this.maxHeld = n; }
  /** Bytes the caller holds besides (books read ahead), counted with the rest for maxHeld. */
  holding(n: number): void { this.held(n + this.fill); }

  /** The central directory and the end records; the sink closed. */
  async finish(): Promise<number> {
    this.check();
    const start = this.written; let size = 0;
    for (const e of this.central) {
      const z64 = e.offset > 0xfffffffe || e.usize > 0xfffffffe || e.csize > 0xfffffffe;
      const extra = z64 ? 4 + 24 : 0;
      const c = new Uint8Array(46 + e.name.length + extra); const v = new DataView(c.buffer);
      v.setUint32(0, 0x02014b50, true); v.setUint16(4, z64 ? 45 : 20, true); v.setUint16(6, z64 ? 45 : 20, true); v.setUint16(8, e.flags, true); v.setUint16(10, e.method, true);
      v.setUint16(12, this.time, true); v.setUint16(14, this.day, true); v.setUint32(16, e.crc, true);
      v.setUint32(20, z64 ? 0xffffffff : e.csize, true); v.setUint32(24, z64 ? 0xffffffff : e.usize, true);
      v.setUint16(28, e.name.length, true); v.setUint16(30, extra, true); v.setUint32(42, z64 ? 0xffffffff : e.offset, true);
      c.set(e.name, 46);
      if (z64) { const o = 46 + e.name.length; v.setUint16(o, 1, true); v.setUint16(o + 2, 24, true); v.setBigUint64(o + 4, BigInt(e.usize), true); v.setBigUint64(o + 12, BigInt(e.csize), true); v.setBigUint64(o + 20, BigInt(e.offset), true); }
      await this.put(c); size += c.length;
    }
    const n = this.central.length;
    if (start > 0xfffffffe || size > 0xfffffffe || n > 0xfffe) {
      const at = this.written; const r = new Uint8Array(56 + 20); const v = new DataView(r.buffer);
      v.setUint32(0, 0x06064b50, true); v.setBigUint64(4, 44n, true); v.setUint16(12, 45, true); v.setUint16(14, 45, true);
      v.setBigUint64(24, BigInt(n), true); v.setBigUint64(32, BigInt(n), true); v.setBigUint64(40, BigInt(size), true); v.setBigUint64(48, BigInt(start), true);
      v.setUint32(56, 0x07064b50, true); v.setBigUint64(64, BigInt(at), true); v.setUint32(72, 1, true);
      await this.put(r);
    }
    const e = new Uint8Array(22); const v = new DataView(e.buffer);
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, Math.min(n, 0xffff), true); v.setUint16(10, Math.min(n, 0xffff), true);
    v.setUint32(12, Math.min(size, 0xffffffff), true); v.setUint32(16, Math.min(start, 0xffffffff), true);
    await this.put(e); await this.flush();
    await this.sink.close();
    return this.pos;
  }
}

/* ---------- reading ---------- */
/** A backup file to read from, by ranges (a File's slices; the phone's or the computer's native reads). */
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** A part of it as a Blob without copying (a File's slice); absent: read and made into one, a piece at a time. */
  slice?(offset: number, length: number): Blob;
}
export const fileSource = (f: Blob): ByteSource => ({ size: f.size, read: async (o, n) => new Uint8Array(await f.slice(o, o + n).arrayBuffer()), slice: (o, n) => f.slice(o, o + n) });

export interface ZipEntry { name: string; method: number; crc: number; csize: number; usize: number; offset: number }
export interface ZipReader {
  entries: Map<string, ZipEntry>;
  has(path: string): boolean;
  /** The entry's bytes as a Blob (a stored one: a slice of the file); undefined when there is no such entry. */
  blob(path: string, type?: string): Promise<Blob | undefined>;
  text(path: string): Promise<string | undefined>;
  /** Whether the entry's bytes match its CRC-32 (read a piece at a time). */
  check(path: string, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<boolean>;
}

const dec = new TextDecoder();
export async function openZip(src: ByteSource): Promise<ZipReader> {
  const tailLen = Math.min(src.size, 22 + 0xffff + 20);
  const tail = await src.read(src.size - tailLen, tailLen); const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1; for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a ZIP');
  let count = tv.getUint16(eocd + 10, true); let cdSize = tv.getUint32(eocd + 12, true); let cdAt = tv.getUint32(eocd + 16, true);
  if ((cdAt === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) && eocd >= 20 && tv.getUint32(eocd - 20, true) === 0x07064b50) {
    const recAt = Number(tv.getBigUint64(eocd - 12, true)); const r = await src.read(recAt, 56); const rv = new DataView(r.buffer, r.byteOffset, r.byteLength);
    if (rv.getUint32(0, true) === 0x06064b50) { count = Number(rv.getBigUint64(32, true)); cdSize = Number(rv.getBigUint64(40, true)); cdAt = Number(rv.getBigUint64(48, true)); }
  }
  const cd = await src.read(cdAt, cdSize); const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const entries = new Map<string, ZipEntry>(); let p = 0;
  for (let k = 0; k < count && p + 46 <= cd.length; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('bad ZIP directory');
    const method = v.getUint16(p + 10, true); const crc = v.getUint32(p + 16, true); let csize = v.getUint32(p + 20, true); let usize = v.getUint32(p + 24, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true); let offset = v.getUint32(p + 42, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nl));
    // (ZIP64: the sizes and the offset that did not fit, in this order, in the extra field 0x0001.)
    for (let x = p + 46 + nl, end = x + xl; x + 4 <= end;) {
      const id = v.getUint16(x, true), len = v.getUint16(x + 2, true);
      if (id === 1) { let q = x + 4; if (usize === 0xffffffff) { usize = Number(v.getBigUint64(q, true)); q += 8; } if (csize === 0xffffffff) { csize = Number(v.getBigUint64(q, true)); q += 8; } if (offset === 0xffffffff) { offset = Number(v.getBigUint64(q, true)); } }
      x += 4 + len;
    }
    entries.set(name, { name, method, crc, csize, usize, offset });
    p += 46 + nl + xl + cl;
  }
  const dataAt = async (e: ZipEntry): Promise<number> => { const h = await src.read(e.offset, 30); const hv = new DataView(h.buffer, h.byteOffset, h.byteLength); if (hv.getUint32(0, true) !== 0x04034b50) throw new Error('bad ZIP entry'); return e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true); };
  const raw = async (e: ZipEntry, type?: string): Promise<Blob> => {
    const at = await dataAt(e);
    if (src.slice) return src.slice(at, e.csize);
    const parts: Uint8Array[] = []; for (let o = 0; o < e.csize; o += CHUNK) parts.push(await src.read(at + o, Math.min(CHUNK, e.csize - o)));
    return new Blob(parts as BlobPart[], { type });
  };
  const blob = async (path: string, type?: string): Promise<Blob | undefined> => {
    const e = entries.get(path); if (!e) return undefined;
    if (e.method === 0) { const b = await raw(e, type); return type && src.slice ? new Blob([b], { type }) : b; }
    if (e.method === 8) { const z = new Uint8Array(await (await raw(e)).arrayBuffer()); return new Blob([pako.inflateRaw(z) as BlobPart], { type }); }
    throw new Error(`unsupported ZIP method ${e.method}`);
  };
  return {
    entries,
    has: (path) => entries.has(path),
    blob,
    text: async (path) => { const b = await blob(path); return b ? dec.decode(new Uint8Array(await b.arrayBuffer())) : undefined; },
    check: async (path, onBytes, signal) => {
      const e = entries.get(path); if (!e) return false;
      const b = await blob(path); if (!b) return false;
      let crc = 0;
      // (A small entry counted whole in the worker; a large one a piece at a time here.)
      if (b.size <= CHUNK) { crc = (await crcOff(new Uint8Array(await b.arrayBuffer()))).crc; onBytes?.(b.size); }
      else for await (const part of readAhead(b)) { if (signal?.aborted) throw new Cancelled(); crc = crc32(part, crc); onBytes?.(part.length); }
      return crc >>> 0 === e.crc >>> 0 && b.size === e.usize;
    },
  };
}

/** Whether a file is a ZIP with a KurokawaReader backup's manifest in it (its directory read, nothing else). */
export async function isBackupZip(f: Blob): Promise<boolean> {
  try { return (await openZip(fileSource(f))).has('kurokawa-backup.json'); } catch { return false; }
}
