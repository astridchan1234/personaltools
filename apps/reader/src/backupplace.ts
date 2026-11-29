// Where backups go: the backups folder the reader chose (or the app's own), a place picked once («Save as…»), or the
// share sheet; and the backups found in that folder (listed, restored from, deleted, the automatic ones kept to the
// last few). Each way writes as a stream (src/backupzip.ts ByteSink):
//  - the phone (Android): the native plugin's backup writer — a document in the folder picked through the system's
//    folder picker (a lasting grant), or a file in the app's own folder; the page's bytes in bounded pieces, a book the
//    phone keeps as a file (linked) copied by the phone itself (native/android/KurokawaPlugin.java backup*, KrBackupSink);
//  - the computer (the Tauri shell): the same, raw bytes over the IPC, a linked book copied by the shell
//    (desktop-tauri/bridge.js backup*, src-tauri/src/backupfiles.rs);
//  - the web: the File System Access API (a folder's handle kept; a file's createWritable(), which keeps nothing
//    until it is closed whole); else a download of a Blob made of references (the books' own Blobs: not copied).
import { db } from './db';
import { shellOf } from './platform';
import { type ByteSink, type ByteSource, type NativeSource, fileSource } from './backupzip';

/* ---------- the shells' functions ---------- */
type KrBackup = {
  pickTree?(): Promise<{ uri: string; name: string }>;
  backupOpen?(o: { tree?: string; own?: boolean; cache?: boolean; uri?: string; name: string; mime: string }): Promise<{ id: string }>;
  backupWrite?(o: { id: string; data: string }): Promise<void>;
  backupCopy?(o: { id: string; head: string; uri?: string; tree?: string; path?: string }): Promise<{ size: number; crc: number; copied: boolean }>;
  backupClose?(o: { id: string }): Promise<{ uri: string; name: string; size: number; path?: string }>;
  backupAbort?(o: { id: string }): Promise<void>;
  backupList?(o: { tree?: string; own?: boolean }): Promise<{ files: { uri: string; name: string; size: number; modified: number }[] }>;
  backupDelete?(o: { uri: string }): Promise<{ deleted: boolean }>;
  backupRead?(o: { uri: string; offset: number; length: number }): Promise<{ data: string }>;
  backupCreate?(o: { name: string; mime: string }): Promise<{ uri: string; name: string }>;
};
type DeskBackup = {
  pickFolder?(): Promise<string | null>;
  backupOpen?(o: { dir?: string; own?: boolean; path?: string; name: string }): Promise<string>;
  backupWrite?(id: string, bytes: Uint8Array): Promise<boolean>;
  backupCopy?(id: string, head: Uint8Array, path: string): Promise<{ size: number; crc: number; copied: boolean }>;
  backupClose?(id: string): Promise<{ path: string; name: string; size: number }>;
  backupAbort?(id: string): Promise<boolean>;
  backupList?(o: { dir?: string; own?: boolean }): Promise<{ path: string; name: string; size: number; modified: number }[]>;
  backupDelete?(path: string): Promise<boolean>;
  backupRead?(path: string, offset: number, length: number): Promise<ArrayBuffer>;
  backupSavePick?(name: string): Promise<string | null>;
  backupOwnDir?(): Promise<string>;
};
type Share = { share(o: { title?: string; files?: string[]; dialogTitle?: string }): Promise<unknown> };
const kr = (): KrBackup | undefined => (window as unknown as { Capacitor?: { Plugins?: { Kurokawa?: KrBackup } } }).Capacitor?.Plugins?.Kurokawa;
const desk = (): DeskBackup | undefined => (window as unknown as { kurokawaDesktop?: DeskBackup }).kurokawaDesktop;
const capShare = (): Share | undefined => (window as unknown as { Capacitor?: { Plugins?: { Share?: Share } } }).Capacitor?.Plugins?.Share;

type DirHandle = FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]>; queryPermission?(o: { mode: string }): Promise<string>; requestPermission?(o: { mode: string }): Promise<string> };
type FileHandle = FileSystemFileHandle & { createWritable(): Promise<FileSystemWritableFileStream>; remove?(): Promise<void> };
type PickerWindow = { showDirectoryPicker?(o?: { id?: string; mode?: string }): Promise<DirHandle>; showSaveFilePicker?(o?: { suggestedName?: string; id?: string; types?: { description?: string; accept: Record<string, string[]> }[] }): Promise<FileHandle> };
const picker = (): PickerWindow => window as unknown as PickerWindow;

/** How this device writes backups as files: 'android', 'desktop' (the Tauri shell), 'web' (File System Access), or null
 *  (none of them: an older app build, a browser without the API — the Blob and the share sheet remain). */
export type Way = 'android' | 'desktop' | 'web';
export function backupWay(): Way | null {
  const s = shellOf();
  if (s === 'android') { const k = kr(); return k?.backupOpen && k.backupWrite && k.backupClose && k.backupList ? 'android' : null; }
  if (s === 'desktop') { const d = desk(); return d?.backupOpen && d.backupWrite && d.backupClose && d.backupList ? 'desktop' : null; }
  if (s === 'web') return picker().showDirectoryPicker || webFolderForTests ? 'web' : null;
  return null;
}
/** Whether the device has a folder of the app's own to keep backups in when none is chosen (the phone's, the computer's; the web has none). */
export const hasOwnFolder = (): boolean => { const w = backupWay(); return w === 'android' || w === 'desktop'; };
/** Whether «Save as…» can write straight to the place picked (else it is the browser's download). */
export function canSaveAs(): boolean {
  const w = backupWay();
  return w === 'android' ? !!kr()?.backupCreate : w === 'desktop' ? !!desk()?.backupSavePick : !!picker().showSaveFilePicker;
}

/* ---------- the backups folder (a setting) ---------- */
export type Folder = { way: Way; /** the phone's tree address, the computer's path; '' on the web (the handle is kept apart) */ dir: string; name: string };
const KEY = 'kr.backup.folder';
const HANDLE = 'backup.dirHandle';
let webFolderForTests: DirHandle | null = null;
/** The folder chosen; null: the app's own folder (the phone, the computer) or none (the web: downloads). */
export function backupFolder(): Folder | null {
  const w = backupWay(); if (!w) return null;
  try { const f = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Folder | null; return f && f.way === w && typeof f.name === 'string' ? f : null; } catch { return null; }
}
const setFolder = (f: Folder | null): void => { try { if (f) localStorage.setItem(KEY, JSON.stringify(f)); else localStorage.removeItem(KEY); } catch { /* private mode */ } };
/** Whether backups can be written to a folder now: one chosen, or the app's own. */
export const folderReady = (): boolean => !!backupFolder() || hasOwnFolder();

const lastName = (dir: string): string => { const parts = dir.split(/[\\/]/).filter(Boolean); return parts[parts.length - 1] || dir; };

/** The reader picks the backups folder (the system's folder picker); null when they cancel. */
export async function pickBackupFolder(): Promise<Folder | null> {
  const w = backupWay();
  try {
    if (w === 'android') { const t = await kr()!.pickTree!(); if (!t?.uri) return null; const f = { way: w, dir: t.uri, name: t.name || lastName(decodeURIComponent(t.uri)) }; setFolder(f); return f; }
    if (w === 'desktop') { const d = await desk()!.pickFolder!(); if (!d) return null; const f = { way: w, dir: d, name: lastName(d) }; setFolder(f); return f; }
    if (w === 'web') { const hd = await picker().showDirectoryPicker!({ id: 'kr-backups', mode: 'readwrite' }); await db.setMeta(HANDLE, hd); const f = { way: w, dir: '', name: hd.name }; setFolder(f); return f; }
  } catch { /* cancelled */ }
  return null;
}
/** Back to the app's own folder (the web: to downloads). */
export async function resetBackupFolder(): Promise<void> { setFolder(null); await db.deleteMeta(HANDLE).catch(() => undefined); }
/** (Tests: a web folder set without the picker — an origin-private folder.) */
export async function setWebFolderForTests(hd: FileSystemDirectoryHandle | null): Promise<void> {
  webFolderForTests = hd as DirHandle | null;
  if (hd) { await db.setMeta(HANDLE, hd); setFolder({ way: 'web', dir: '', name: hd.name }); } else await resetBackupFolder();
}
/** The web folder's handle, with leave to write (asked for when `ask`: a tap gives the leave, a background run cannot). */
async function webDir(ask: boolean): Promise<DirHandle | null> {
  const hd = (await db.getMeta<DirHandle>(HANDLE).catch(() => undefined)) ?? webFolderForTests; if (!hd) return null;
  try {
    const q = await hd.queryPermission?.({ mode: 'readwrite' });
    if (q && q !== 'granted') { if (!ask || (await hd.requestPermission?.({ mode: 'readwrite' })) !== 'granted') return null; }
  } catch { /* an origin-private folder: no permission to ask */ }
  return hd;
}

/* ---------- the backups in the folder ---------- */
export type Kind = 'full' | 'notes';
export interface BackupFile { name: string; size: number; at: number; kind: Kind; auto: boolean; /** the phone's document address, the computer's path, '' on the web */ ref: string }
/** A KurokawaReader backup's file name (the ones this app writes: «KurokawaReader-backup-…», «-full-backup-…», «-auto-…»). */
export const isBackupName = (n: string): boolean => /^KurokawaReader-(backup|full-backup|auto|auto-full)-\d{8}-\d{4,6}( \(\d+\)|-\d+)?\.(json|zip)$/i.test(n);
const stampAt = (n: string): number => { const m = n.match(/-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)?/); return m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)).getTime() : 0; };
const describe = (name: string, size: number, modified: number, ref: string): BackupFile => ({ name, size, ref, at: stampAt(name) || modified, kind: /\.zip$/i.test(name) ? 'full' : 'notes', auto: /^KurokawaReader-auto/i.test(name) });

/** The backups in the backups folder (the chosen one, else the app's own), newest first; [] where there is none. */
export async function listBackups(): Promise<BackupFile[]> {
  const w = backupWay(); const f = backupFolder(); let out: BackupFile[] = [];
  try {
    if (w === 'android') out = (await kr()!.backupList!(f ? { tree: f.dir } : { own: true })).files.filter((x) => isBackupName(x.name)).map((x) => describe(x.name, x.size, x.modified, x.uri));
    else if (w === 'desktop') out = (await desk()!.backupList!(f ? { dir: f.dir } : { own: true })).filter((x) => isBackupName(x.name)).map((x) => describe(x.name, x.size, x.modified, x.path));
    else if (w === 'web' && f) {
      const hd = await webDir(false);
      if (hd) for await (const [name, h] of hd.entries()) if (h.kind === 'file' && isBackupName(name)) { const file = await (h as FileSystemFileHandle).getFile(); out.push(describe(name, file.size, file.lastModified, '')); }
    }
  } catch (e) { console.warn('[kurokawa] the backups folder could not be read', e); }
  return out.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
}
/** A backup in the folder deleted. */
export async function deleteBackupFile(b: BackupFile): Promise<boolean> {
  if (!isBackupName(b.name)) return false;
  const w = backupWay();
  try {
    if (w === 'android') return !!(await kr()!.backupDelete!({ uri: b.ref })).deleted;
    if (w === 'desktop') return !!(await desk()!.backupDelete!(b.ref));
    if (w === 'web') { const hd = await webDir(true); if (!hd) return false; await hd.removeEntry(b.name); return true; }
  } catch (e) { console.warn('[kurokawa] the backup could not be deleted', e); }
  return false;
}
/** A backup in the folder, to read by ranges (a ZIP's directory, then each book where it lies). */
export async function backupSource(b: BackupFile): Promise<ByteSource & { file?: File }> {
  const w = backupWay();
  if (w === 'web') { const hd = await webDir(true); if (!hd) throw new Error('no leave to read the folder'); const file = await (await hd.getFileHandle(b.name)).getFile(); return { ...fileSource(file), file }; }
  if (w === 'android') {
    const k = kr()!;
    return { size: b.size, read: async (offset, length) => { const { data } = await k.backupRead!({ uri: b.ref, offset, length }); return b64ToBytes(data); } };
  }
  if (w === 'desktop') { const d = desk()!; return { size: b.size, read: async (offset, length) => new Uint8Array(await d.backupRead!(b.ref, offset, length)) }; }
  throw new Error('no backups folder here');
}

/** The automatic backups in the folder beyond the last `keep` deleted (the reader's own never). */
export async function keepLastAuto(keep: number): Promise<number> {
  const auto = (await listBackups()).filter((b) => b.auto);
  let n = 0; for (const b of auto.slice(Math.max(1, keep))) if (await deleteBackupFile(b)) n++;
  return n;
}

/* ---------- the sinks ---------- */
const b64ToBytes = (s: string): Uint8Array => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
/** Bytes as base64, by the browser's own encoder (a FileReader: native speed, off the page's script). */
export const bytesToB64 = (u: Uint8Array): Promise<string> => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).slice(String(r.result).indexOf(',') + 1)); r.onerror = () => rej(r.error); r.readAsDataURL(new Blob([u as BlobPart])); });

/** Where a finished archive went: its name, its size, and where to say it is (a folder's name; '' when shared). */
export type Written = { name: string; size: number; where: string; blob?: Blob; ref?: string };
export type Sink = ByteSink & { done(): Written };

/** The phone's native writer: `o` opens it (a folder document, the app's own folder, the cache, a document picked). */
function androidSink(o: { tree?: string; own?: boolean; cache?: boolean; uri?: string }, name: string, mime: string, where: string): Sink {
  const k = kr()!; let id: Promise<string> | null = null; let out: Written = { name, size: 0, where };
  const open = () => (id ??= k.backupOpen!({ ...o, name, mime }).then((r) => r.id));
  return {
    async write(bytes) { await k.backupWrite!({ id: await open(), data: await bytesToB64(bytes) }); },
    copy: k.backupCopy ? async (src: NativeSource, head?: Uint8Array) => {
      if (!src.uri) return null;
      const r = await k.backupCopy!({ id: await open(), head: head ? await bytesToB64(head) : '', uri: src.uri, tree: src.tree });
      return r.copied ? { size: r.size, crc: r.crc >>> 0 } : null;
    } : undefined,
    async close() { const r = await k.backupClose!({ id: await open() }); out = { name: r.name || name, size: r.size, where, ref: r.path || r.uri }; },
    async abort() { if (id) await k.backupAbort!({ id: await id }).catch(() => undefined); },
    done: () => out,
  };
}
/** The computer's native writer: raw bytes over the IPC. */
function desktopSink(o: { dir?: string; own?: boolean; path?: string }, name: string, where: string): Sink {
  const d = desk()!; let id: Promise<string> | null = null; let out: Written = { name, size: 0, where };
  const open = () => (id ??= d.backupOpen!({ ...o, name }));
  return {
    async write(bytes) { await d.backupWrite!(await open(), bytes); },
    copy: d.backupCopy ? async (src: NativeSource, head?: Uint8Array) => { if (!src.path) return null; const r = await d.backupCopy!(await open(), head ?? new Uint8Array(0), src.path); return r.copied ? { size: r.size, crc: r.crc >>> 0 } : null; } : undefined,
    async close() { const r = await d.backupClose!(await open()); out = { name: r.name || name, size: r.size, where, ref: r.path }; },
    async abort() { if (id) await d.backupAbort!(await id).catch(() => undefined); },
    done: () => out,
  };
}
/** A file the browser writes (File System Access): nothing is kept until it is closed whole; stopped, it is removed.
 *  The archive goes to it in batches of some 32 MB, each one Blob made of references (the books' own Blobs, the
 *  small pieces between them) — the browser copies the books' bytes itself, and one batch is written while the next is
 *  made (one in flight at most). A few hundred small writes cost the browser several times what one large one does. */
function writableSink(fh: FileHandle, made: { dir?: DirHandle; name: string } | null, where: string): Sink {
  let w: Promise<FileSystemWritableFileStream> | null = null; let size = 0;
  let parts: BlobPart[] = []; let batch = 0; let inflight: Promise<void> = Promise.resolve();
  const BATCH = 32 * 1024 * 1024;
  const open = () => (w ??= fh.createWritable());
  const send = async () => {
    if (!parts.length) return;
    const blob = new Blob(parts); parts = []; batch = 0;
    await inflight; const ws = await open();
    inflight = ws.write(blob);
  };
  const add = async (p: BlobPart, n: number) => { parts.push(p); batch += n; size += n; if (batch >= BATCH) await send(); };
  return {
    write: (bytes) => add(bytes as BlobPart, bytes.length),
    blob: (b) => add(b, b.size),
    async close() { await send(); await inflight; await (await open()).close(); },
    async abort() {
      parts = [];
      try { await inflight; } catch { /* the write that failed */ }
      try { if (w) await (await w).abort(); } catch { /* already gone */ }
      // (The empty file the folder's handle made for it, taken away too.)
      try { if (made?.dir) await made.dir.removeEntry(made.name); else await fh.remove?.(); } catch { /* none */ }
    },
    done: () => ({ name: fh.name, size, where }),
  };
}
/** A Blob made of references (the books' own Blobs) and the small pieces between them: to share or download. */
export function blobSink(name: string, type: string): Sink {
  const parts: BlobPart[] = []; let size = 0; let out: Blob | null = null;
  return {
    async write(bytes) { parts.push(bytes as BlobPart); size += bytes.length; },
    async blob(b) { parts.push(b); size += b.size; },
    async close() { out = new Blob(parts, { type }); parts.length = 0; },
    async abort() { parts.length = 0; },
    done: () => ({ name, size, where: '', blob: out ?? undefined }),
  };
}

/** A name not yet taken in a web folder: «name», «name-2»… */
async function freeName(hd: DirHandle, name: string): Promise<string> {
  const dot = name.lastIndexOf('.'); const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 100; i++) { const n = i === 1 ? name : `${base}-${i}${ext}`; try { await hd.getFileHandle(n); } catch { return n; } }
  return `${base}-${Date.now()}${ext}`;
}

/** A sink into the backups folder (the chosen one, else the app's own); null where there is none (the web without one). */
export async function folderSink(name: string, mime: string, o: { ask?: boolean } = {}): Promise<Sink | null> {
  const w = backupWay(); const f = backupFolder();
  if (w === 'android') return androidSink(f ? { tree: f.dir } : { own: true }, name, mime, f?.name ?? '');
  if (w === 'desktop') return desktopSink(f ? { dir: f.dir } : { own: true }, name, f?.name ?? '');
  if (w === 'web' && f) {
    const hd = await webDir(o.ask !== false); if (!hd) return null;
    const free = await freeName(hd, name);
    return writableSink(await hd.getFileHandle(free, { create: true }) as FileHandle, { dir: hd, name: free }, f.name);
  }
  return null;
}
/** A sink to a place the reader picks now; null when they cancel. undefined: no way to pick here (download instead). */
export async function saveAsSink(name: string, mime: string): Promise<Sink | null | undefined> {
  const w = backupWay();
  try {
    if (w === 'android' && kr()?.backupCreate) { const r = await kr()!.backupCreate!({ name, mime }); return r?.uri ? androidSink({ uri: r.uri }, r.name || name, mime, r.name || name) : null; }
    if (w === 'desktop' && desk()?.backupSavePick) { const p = await desk()!.backupSavePick!(name); return p ? desktopSink({ path: p }, lastName(p), lastName(p)) : null; }
    if (picker().showSaveFilePicker) {
      const fh = await picker().showSaveFilePicker!({ suggestedName: name, id: 'kr-backup', types: [{ description: 'KurokawaReader backup', accept: { [mime]: [name.slice(name.lastIndexOf('.'))] } }] });
      return writableSink(fh, null, fh.name);
    }
  } catch { return null; /* cancelled */ }
  return undefined;
}
/** A sink for the share sheet: the phone writes the file in its cache and hands it to the sheet; elsewhere a Blob. */
export function shareSink(name: string, mime: string): Sink & { native: boolean } {
  if (backupWay() === 'android' && capShare()) return { ...androidSink({ cache: true }, name, mime, ''), native: true };
  return { ...blobSink(name, mime), native: false };
}
/** The phone's file from shareSink, handed to the share sheet. */
export async function shareNative(w: Written, title: string): Promise<void> {
  if (!w.ref) return;
  try { await capShare()!.share({ title, files: [w.ref], dialogTitle: title }); } catch (e) { if (!String((e as Error)?.message ?? '').includes('cancel')) throw e; }
}
