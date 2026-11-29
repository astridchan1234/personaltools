// Backup & restore. A "notes" backup is a small JSON file: settings, folders, custom-font list, the glossary and
// text rules, and every book's bookmarks, highlights, notes, ink, reading position, ratings, chapter marks and links
// (keyed by file name + size so they re-attach to the same files; a book from an online source by its source and id). A "full" backup is a ZIP with that JSON plus the
// book files, covers and the books' translations (paid for, at times: kept with the books, not in the small file).
// No backup carries a credential (API keys, tokens, passwords): see scrubSettings.
import { takeNames } from './booktitles';
import { ZipWriter, openZip, fileSource, crcOff, Cancelled, CHUNK, type ByteSink, type ByteSource } from './backupzip';
import { folderSink, saveAsSink, shareSink, shareNative, blobSink, folderReady, keepLastAuto, backupSource, type Sink, type Written, type BackupFile } from './backupplace';
import { db, stampAfter, type Book, type Folder, type TagDef } from './db';
import { globalSettings, updateSettings, allBookSettings, setBookSettings, type VisualSettings } from './settings';
import { buttonsMigrated } from './readbuttons';
import { listFonts, type CustomFont } from './fonts';
import { shareFile, downloadBlob } from './ui/share';
import { importFiles } from './library';
import { t } from './i18n';
import { terms as glossTerms, saveTerms, type Term, type Folder as GlossFolder } from './glossary';
import { textRules, saveTextRules, type TextRule } from './textrules';
import { whenStill } from './still';
import { brandIcon, setBrandIcon } from './ui/brandIcon';

type CustomApi = NonNullable<VisualSettings['aiCustomApis']>[number];
export interface BookRecord {
  key: string; title: string; titles?: string[]; origTitle?: string; origAuthor?: string | null; namesAt?: number; author?: string; fileName: string; size: number; format: string; folderName?: string; tags?: string[]; tagsAt?: number; done?: boolean; doneAt?: number;
  addedAt: number; lastOpenedAt?: number; progress?: Book['progress']; bookmarks: Book['bookmarks']; highlights: Book['highlights']; pins?: Book['pins']; pdfHighlights?: Book['pdfHighlights']; prefs?: Book['prefs']; stats?: Book['stats'];
  id?: string;
  // (version 2)
  progressAt?: number; ink?: Book['ink']; rating?: number; ratingAt?: number; review?: string; reviewAt?: number; readToc?: number; readTocAt?: number;
  chapterMarks?: Book['chapterMarks']; chapterMarksAt?: number; chapterStars?: Book['chapterStars']; chapters?: number; chaptersAt?: number;
  track?: Book['track']; alDraft?: Book['alDraft']; series?: Book['series']; remote?: Book['remote']; description?: string; language?: string;
  /** The book's own settings (kr.bookVisual), its Anki progress, its audiobook place. */
  visual?: Partial<VisualSettings>; anki?: unknown; audio?: unknown;
}
export interface Manifest {
  app: 'KurokawaReader'; version: number; createdAt: number; full: boolean;
  settings: VisualSettings; local: Record<string, string>; folders: Folder[]; tags?: TagDef[]; fonts: CustomFont[]; books: BookRecord[];
  // (version 2; an older app reading this file passes them by)
  /** The custom AI services without their keys and headers (kept apart from the settings: an older app restoring
   *  this file then leaves the device's own list, keys and all, as it is). */
  customApis?: CustomApi[];
  glossary?: { terms: Term[]; folders: GlossFolder[]; links: Record<string, string[]>; dest: Record<string, unknown>; /** each book's choice about a former volume's glossary (since 0.65.1) */ vol?: Record<string, unknown> };
  textRules?: TextRule[]; vocab?: unknown[];
  /** The app's icon of the user's choosing (a PNG data URL, at most ICON_CAP long): brought back where the app's own
   *  icon can be set — the desktop shells —, so it also crosses from one desktop build to another. */
  appIcon?: string;
  /** The library's pins, by place (src/pins.ts PortablePins: folders by name, books by this backup's ids). */
  libraryPins?: unknown;
}
export const BACKUP_VERSION = 2;

const LOCAL_KEYS = ['kr.lang', 'kr.dir', 'kr.sort', 'kr.translateTo'];
/** The largest app icon a backup carries (characters of its data URL: about 2.2 MB of PNG; the app's own crop makes
 *  a 512 px PNG of a few hundred kilobytes). */
export const ICON_CAP = 3 * 1024 * 1024;
const iconOk = (u: unknown): u is string => typeof u === 'string' && u.length <= ICON_CAP && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(u);
const keyOf = (b: { fileName: string; size: number }) => `${b.fileName}:${b.size}`;
const readLocal = <T>(k: string, d: T): T => { try { return (JSON.parse(localStorage.getItem(k) ?? 'null') as T) ?? d; } catch { return d; } };

/* ---------- what never goes into a backup ---------- */
// A backup is shared, kept in Downloads, put in a cloud folder: it carries no credential. The device keeps its own,
// and a restore never takes one away (restoreSettings). ONE list, used by every backup (notes, full, automatic,
// the automatic ones already kept): a setting whose name looks like a credential is left out unless it is named
// here as not one — so a new key or token added to the settings cannot slip into backups unnoticed.
const SECRET_NAME = /key|token|secret|pass|auth|cookie|refresh/i;
export const NOT_SECRET = new Set<string>(['volumeKeys']);
/** Settings that are credentials though their names do not say so. */
const SECRET_SETTINGS = new Set<string>(['syncWebdavUser']);
/** Addresses that may carry a user:password@ or a ?key= — left out when they do. */
const URL_SETTINGS = ['syncWebdavUrl', 'localServer', 'aiBaseUrl'] as const;
export const isSecretSetting = (k: string): boolean => SECRET_SETTINGS.has(k) || (SECRET_NAME.test(k) && !NOT_SECRET.has(k));
/** Whether an address carries a credential (a user or password in it, a key-like query parameter). */
export function urlHasSecret(u: unknown): boolean {
  if (typeof u !== 'string' || !u) return false;
  try { const x = new URL(u); return !!(x.username || x.password) || [...x.searchParams.keys()].some((k) => SECRET_NAME.test(k) || /^(sig|signature|code)$/i.test(k)); } catch { return /\/\/[^/@\s]+@/.test(u); }
}
/** The settings as a backup keeps them: credentials, addresses carrying one and the custom services left out. */
export function scrubSettings<T extends object>(s: T): Partial<T> {
  const out = { ...s } as Record<string, unknown>;
  for (const k of Object.keys(out)) if (isSecretSetting(k) || ((URL_SETTINGS as readonly string[]).includes(k) && urlHasSecret(out[k]))) delete out[k];
  delete out.aiCustomApis;
  return out as Partial<T>;
}
/** The custom services as a backup keeps them: no key, no headers (where services put their tokens). */
export const scrubApis = (list: unknown): CustomApi[] => (Array.isArray(list) ? (list as CustomApi[]) : []).map((a) => { const { key: _k, headers: _h, ...rest } = a; void _k; void _h; return { ...rest, key: '', base: urlHasSecret(rest.base) ? '' : rest.base }; });
/** A manifest made safe (also one an earlier version wrote, with the keys in it). */
function scrubManifest(m: Manifest): Manifest {
  const apis = m.customApis ?? (m.settings as Partial<VisualSettings>)?.aiCustomApis;
  return { ...m, settings: scrubSettings(m.settings ?? {}) as VisualSettings, customApis: scrubApis(apis), books: (m.books ?? []).map((r) => ({ ...r, ...(r.prefs ? { prefs: scrubSettings(r.prefs) } : {}), ...(r.visual ? { visual: scrubSettings(r.visual) } : {}) })) };
}

/** The backup's manifest (kurokawa-backup.json), as a notes or full backup writes it — also the hand-over's
 *  (src/handover.ts), which keeps it beside the stores it copies whole. */
export const backupManifest = (full: boolean): Promise<Manifest> => manifest(full);
async function manifest(full: boolean): Promise<Manifest> {
  const books = await db.allBooks();
  const folders = (await db.getMeta<Folder[]>('folders')) ?? [];
  const local: Record<string, string> = {};
  for (const k of LOCAL_KEYS) { const v = localStorage.getItem(k); if (v) local[k] = v; }
  const visual = allBookSettings();
  const settings = globalSettings();
  const out: Manifest = {
    app: 'KurokawaReader', version: BACKUP_VERSION, createdAt: Date.now(), full,
    settings: settings as VisualSettings, customApis: settings.aiCustomApis, local, folders, tags: (await db.getMeta<TagDef[]>('tags')) ?? [], fonts: await listFonts(),
    glossary: { terms: readLocal<Term[]>('kr.glossary', []), folders: readLocal<GlossFolder[]>('kr.glossaryFolders', []), links: readLocal<Record<string, string[]>>('kr.glossaryLinks', {}), dest: readLocal<Record<string, unknown>>('kr.glossaryDest', {}), vol: readLocal<Record<string, unknown>>('kr.glossaryVol', {}) },
    textRules: readLocal<TextRule[]>('kr.textRules', []), vocab: readLocal<unknown[]>('kr.vocab', []),
    books: [],
  };
  const icon = brandIcon(); if (iconOk(icon)) out.appIcon = icon;
  { const { loadPins } = await import('./pins'); const { pinsForBackup } = await import('./pinedit'); const pins = pinsForBackup(await loadPins(), folders); if (pins) out.libraryPins = pins; }
  // (Which books have Anki progress or an audiobook place: the keys read once — two lookups a book, each its own
  // transaction, took longer than the rest of a large library's manifest.)
  const metaKeys = new Set(await db.metaKeys());
  const metaOf = (k: string) => (metaKeys.has(k) ? db.getMeta(k) : Promise.resolve(undefined));
  for (const b of books) out.books.push({
    key: keyOf(b), id: b.id, title: b.title, titles: b.titles, origTitle: b.origTitle, origAuthor: b.origAuthor, namesAt: b.namesAt, author: b.author, fileName: b.fileName, size: b.size, format: b.format,
    folderName: folders.find((f) => f.id === b.folderId)?.name, tags: b.tags, tagsAt: b.tagsAt, done: b.done, doneAt: b.doneAt, addedAt: b.addedAt, lastOpenedAt: b.lastOpenedAt,
    progress: b.progress, progressAt: b.progressAt, bookmarks: b.bookmarks, highlights: b.highlights, pins: b.pins, pdfHighlights: b.pdfHighlights, ink: b.ink, prefs: b.prefs, stats: b.stats,
    rating: b.rating, ratingAt: b.ratingAt, review: b.review, reviewAt: b.reviewAt, readToc: b.readToc, readTocAt: b.readTocAt, chapterMarks: b.chapterMarks, chapterMarksAt: b.chapterMarksAt, chapterStars: b.chapterStars, chapters: b.chapters, chaptersAt: b.chaptersAt,
    track: b.track, alDraft: b.alDraft, series: b.series, remote: b.remote, description: b.description, language: b.language,
    visual: visual[b.id], anki: await metaOf(`anki:${b.id}`), audio: await metaOf(`audio:${b.id}`),
  });
  return scrubManifest(out);
}

/** Now, for a file's name: «YYYYMMDD-HHMMSS». */
const stamp = (at = Date.now()) => { const d = new Date(at); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

/* ---------- how far a backup or a restore has come ---------- */
export interface BackupProgress {
  /** Books done, of `total`. */
  done: number; total: number;
  /** Bytes of book files done, of `totalBytes` (an estimate: the books' sizes as the library knows them). */
  bytes: number; totalBytes: number;
  /** Bytes a second, and the seconds left (-1 while not known). */
  rate: number; eta: number;
  name?: string;
}
/** Where a backup goes: the backups folder, a place picked now, or the share sheet (what it always did). */
export type BackupTo = 'folder' | 'saveas' | 'share';
export interface BackupRun { to?: BackupTo; signal?: AbortSignal; onDetail?: (p: BackupProgress) => void }
export { Cancelled };

/** The progress counted and told at most ten times a second (and at each book's end). */
function meter(total: number, totalBytes: number, tell?: (p: BackupProgress) => void, legacy?: (done: number, total: number) => void) {
  const t0 = performance.now(); let done = 0, bytes = 0, lastAt = 0;
  const say = (force: boolean, name?: string) => {
    const now = performance.now(); if (!force && now - lastAt < 100) return; lastAt = now;
    const s = Math.max(0.001, (now - t0) / 1000); const rate = bytes / s; const left = Math.max(0, totalBytes - bytes);
    tell?.({ done, total, bytes, totalBytes: Math.max(totalBytes, bytes), rate, eta: rate > 0 && s > 0.05 ? left / rate : -1, name });
  };
  return { add(n: number) { bytes += n; say(false); }, step(name?: string) { done++; legacy?.(done, total); say(true, name); }, end() { say(true); } };
}

/** Text written to a sink a piece at a time (a phone's bridge never carries one huge message), then closed. */
async function writeText(sink: ByteSink, text: string): Promise<void> {
  const u = new TextEncoder().encode(text);
  try { for (let at = 0; at < u.length || at === 0; at += CHUNK) { await sink.write(u.subarray(at, at + CHUNK)); if (!u.length) break; } await sink.close(); }
  catch (e) { await sink.abort().catch(() => undefined); throw e; }
}

/** A sink for `to`, or a Blob to download where that way is not here (the web without a folder or a save picker);
 *  null: the reader cancelled the picker. */
async function sinkFor(to: BackupTo, name: string, mime: string): Promise<{ sink: Sink; then: 'none' | 'share' | 'shareNative' | 'download' } | null> {
  if (to === 'folder') { const s = await folderSink(name, mime); return s ? { sink: s, then: 'none' } : { sink: blobSink(name, mime), then: 'download' }; }
  if (to === 'saveas') { const s = await saveAsSink(name, mime); if (s === null) return null; return s ? { sink: s, then: 'none' } : { sink: blobSink(name, mime), then: 'download' }; }
  const s = shareSink(name, mime); return { sink: s, then: s.native ? 'shareNative' : 'share' };
}
async function deliver(to: BackupTo, name: string, mime: string, write: (sink: Sink) => Promise<void>): Promise<(Written & { then: string }) | null> {
  const got = await sinkFor(to, name, mime); if (!got) return null;
  await write(got.sink);
  const w = got.sink.done();
  if (got.then === 'shareNative') await shareNative(w, t('backup'));
  else if (got.then === 'share') await shareFile(w.blob!, name, t('backup'));
  else if (got.then === 'download') downloadBlob(w.blob!, name);
  return { ...w, then: got.then };
}

export async function backupNotes(run: BackupRun = {}): Promise<(Written & { then: string }) | null> {
  const m = await manifest(false);
  return deliver(run.to ?? 'share', `KurokawaReader-backup-${stamp()}.json`, 'application/json', (sink) => writeText(sink, JSON.stringify(m, null, 1)));
}

/** A full backup written to `sink` as a stream: the manifest, then each book (its file, cover, translations), the fonts.
 *  A book the shell keeps as a file (linked) is copied by the shell itself where the sink can; the others are read a
 *  few megabytes at a time, the next books' files looked up while one is written. Stopped or failed: the sink aborted. */
export async function writeFullBackup(sink: ByteSink, o: { signal?: AbortSignal; onDetail?: (p: BackupProgress) => void; onProgress?: (done: number, total: number) => void; background?: boolean } = {}): Promise<{ size: number; maxHeld: number }> {
  const zip = new ZipWriter(sink, o.signal);
  try {
    const m = await manifest(true);
    const books = await db.allBooks();
    const fonts = m.fonts; const metaKeys = new Set(await db.metaKeys());
    const total = books.reduce((a, b) => a + (b.size || 0) + (b.cover?.size ?? 0), 0);
    const pace = meter(books.length, total, o.onDetail, o.onProgress); zip.onBytes = (n) => pace.add(n);
    await zip.addText('kurokawa-backup.json', JSON.stringify(m, null, 1));
    // (The next books read while one is written — a small pool, held to a few megabytes: a book kept by the app no
    // larger than a piece is read whole ahead, a larger one a piece at a time when its turn comes; a linked book is
    // never read ahead: the shell copies it, or it is read in its turn.)
    type Ahead = { file: Promise<Blob | undefined>; bytes?: Promise<{ crc: number; bytes: Uint8Array } | undefined>; size: number };
    const ahead = new Map<number, Ahead>(); const BUDGET = CHUNK * 3; let next = 0; let held = 0;
    const fill = (from: number) => {
      if (next < from) next = from;
      while (next < books.length && next < from + 16) {
        const b = books[next]!; if (b.source) { next++; continue; }
        const small = (b.size || 0) <= CHUNK;
        if (small && held + (b.size || 0) > BUDGET && ahead.size) break;
        const file = db.getFile(b.id); const size = small ? b.size || 0 : 0; held += size;
        ahead.set(next, { file, size, bytes: small ? file.then(async (f) => (f && f.size <= CHUNK ? crcOff(new Uint8Array(await f.arrayBuffer())) : undefined)) : undefined });
        next++;
      }
    };
    for (let i = 0; i < books.length; i++) {
      const b = books[i]!;
      fill(i);
      const path = `books/${b.id}/${b.fileName}`;
      const native = b.source ? await zip.addNative(path, b.source) : false;
      if (!native) {
        const a = ahead.get(i); const file = await (a?.file ?? db.getFile(b.id));
        const whole = a?.bytes ? await a.bytes : undefined;
        zip.holding(held);
        if (file) await zip.addBlob(path, file, whole?.bytes, whole?.crc);
        if (a) held -= a.size;
      }
      ahead.delete(i);
      if (b.cover) await zip.addBlob(`books/${b.id}/cover`, b.cover);
      // (Its translations: made chapter by chapter, by a paid service at times — kept with the book.)
      const tr = metaKeys.has(`tr:${b.id}`) ? await db.getMeta<Record<string, string>>(`tr:${b.id}`) : undefined, trs = metaKeys.has(`trs:${b.id}`) ? await db.getMeta<Record<string, string>>(`trs:${b.id}`) : undefined;
      if ((tr && Object.keys(tr).length) || (trs && Object.keys(trs).length)) await zip.addText(`books/${b.id}/translations.json`, JSON.stringify({ tr: tr ?? {}, trs: trs ?? {} }));
      pace.step(b.title);
      if (o.background) await whenStill();
    }
    for (const f of fonts) { const blob = await db.getFile(`font:${f.id}`); if (blob) await zip.addBlob(`fonts/${f.id}`, blob); }
    const size = await zip.finish();
    pace.end();
    return { size, maxHeld: zip.maxHeld };
  } catch (e) { await sink.abort().catch(() => undefined); throw e; }
}

/** A full backup (ZIP): to the backups folder, a place picked now, or the share sheet (the default). null: cancelled
 *  at the picker. Stopped through `run.signal`: rejects with Cancelled, and no part of the file is left. */
export async function backupFull(onProgress?: (done: number, total: number) => void, run: BackupRun = {}): Promise<(Written & { then: string }) | null> {
  return deliver(run.to ?? 'share', `KurokawaReader-full-backup-${stamp()}.zip`, 'application/zip', (sink) => writeFullBackup(sink, { signal: run.signal, onDetail: run.onDetail, onProgress }).then(() => undefined));
}

/* ---------- automatic backups (Mihon's): the notes backup made every few days, the last few kept ---------- */
const AUTO = 'autobackup:'; const AUTO_INDEX = 'autobackup:index';
export interface AutoBackup { key: string; at: number; size: number; books: number }
export function autoBackupEvery(): number { try { return Number(localStorage.getItem('kr.autoBackup.days') ?? '1') || 0; } catch { return 1; } }
export function setAutoBackupEvery(days: number): void { try { localStorage.setItem('kr.autoBackup.days', String(days)); } catch { /* private mode */ } }
export function autoBackupKeep(): number { try { return Math.min(20, Math.max(1, Number(localStorage.getItem('kr.autoBackup.keep') ?? '5') || 5)); } catch { return 5; } }
export function setAutoBackupKeep(n: number): void { try { localStorage.setItem('kr.autoBackup.keep', String(n)); } catch { /* private mode */ } }
const flag = (k: string, d: boolean): boolean => { try { const v = localStorage.getItem(k); return v === null ? d : v === '1'; } catch { return d; } };
const setFlag = (k: string, v: boolean): void => { try { localStorage.setItem(k, v ? '1' : '0'); } catch { /* private mode */ } };
/** Each automatic backup also written to the backups folder as a file (the last `keep` kept there). */
export const autoBackupToFolder = (): boolean => flag('kr.autoBackup.toFolder', false);
export const setAutoBackupToFolder = (v: boolean): void => setFlag('kr.autoBackup.toFolder', v);
/** The automatic ones written to the folder are full backups (the books in them) — off: the notes only. */
export const autoBackupFull = (): boolean => flag('kr.autoBackup.full', false);
export const setAutoBackupFull = (v: boolean): void => setFlag('kr.autoBackup.full', v);
/** The file in the folder for an automatic backup (made with it; a failure there leaves the one kept in the app). */
async function autoToFolder(m: Manifest, text: string, background: boolean): Promise<Written | null> {
  if (!autoBackupToFolder() || !folderReady()) return null;
  try {
    const full = autoBackupFull();
    const name = `KurokawaReader-auto-${full ? 'full-' : ''}${stamp(m.createdAt)}.${full ? 'zip' : 'json'}`;
    // (Made by itself: no leave asked of the reader — a web folder whose leave has lapsed is passed by.)
    const sink = await folderSink(name, full ? 'application/zip' : 'application/json', { ask: !background }); if (!sink) return null;
    if (full) await writeFullBackup(sink, { background }); else await writeText(sink, text);
    await keepLastAuto(autoBackupKeep());
    return sink.done();
  } catch (e) { console.warn('[kurokawa] the automatic backup could not be written to the folder', e); return null; }
}
export async function autoBackups(): Promise<AutoBackup[]> { return ((await db.getMeta<AutoBackup[]>(AUTO_INDEX)) ?? []).sort((a, b) => b.at - a.at); }
/** One made now, the oldest beyond the number kept let go. `background` (made by itself, not asked for): its big
 *  steps — the library read, the backup written — each wait for the reader to be still (src/still.ts). */
export async function makeAutoBackup(o: { background?: boolean } = {}): Promise<AutoBackup> {
  const still = o.background ? () => whenStill() : () => Promise.resolve();
  await still();
  const m = await manifest(false);
  await still();
  const text = JSON.stringify(m);
  const e: AutoBackup = { key: `${AUTO}${m.createdAt}`, at: m.createdAt, size: text.length, books: m.books.length };
  await db.setMeta(e.key, text);
  // (The list changed in one transaction: two made at once both listed.)
  let drop: AutoBackup[] = [];
  await db.updateMeta<AutoBackup[]>(AUTO_INDEX, (cur) => { const list = [e, ...(cur ?? []).filter((x) => x.key !== e.key)].sort((a, b) => b.at - a.at); drop = list.slice(autoBackupKeep()); return list.slice(0, autoBackupKeep()); });
  for (const x of drop) await db.deleteMeta(x.key).catch(() => undefined);
  await autoToFolder(m, text, !!o.background);
  return e;
}
/** Once after the update: the automatic backups kept on the device rewritten without the keys earlier versions
 *  put in them. (Files already shared or saved elsewhere cannot be reached: those keys are to be changed.) */
export async function scrubAutoBackups(): Promise<number> {
  if (await db.getMeta('backup.scrubbed')) return 0;
  let n = 0;
  for (const e of await autoBackups()) {
    const text = await db.getMeta<string>(e.key); if (!text) continue;
    try { const clean = JSON.stringify(scrubManifest(JSON.parse(text) as Manifest)); if (clean !== text) { await db.setMeta(e.key, clean); n++; } } catch { /* not readable: left */ }
  }
  await db.setMeta('backup.scrubbed', Date.now());
  return n;
}
/** Made when the last is older than the reader's interval (called a while after the app starts). */
export async function autoBackupIfDue(): Promise<void> {
  const days = autoBackupEvery(); if (!days) return;
  const last = (await autoBackups())[0];
  if (last && Date.now() - last.at < days * 86400000 - 3600000) return;
  await whenStill();
  if (!(await db.allBooks()).length) return;
  await makeAutoBackup({ background: true });
}
/** An automatic backup as a file (to restore from, or to keep elsewhere). */
export async function autoBackupFile(e: AutoBackup): Promise<File | null> {
  let text = await db.getMeta<string>(e.key); if (!text) return null;
  // (One made before the keys were left out is handed over without them.)
  try { text = JSON.stringify(scrubManifest(JSON.parse(text) as Manifest)); } catch { /* as it is */ }
  const d = new Date(e.at); const p = (n: number) => String(n).padStart(2, '0');
  return new File([text], `KurokawaReader-auto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`, { type: 'application/json' });
}

/** What a restore brings back (Mihon's restore options): every part unless told otherwise. */
export interface RestoreParts { settings?: boolean; reading?: boolean; books?: boolean; fonts?: boolean }

/** A full backup's other files, by their path in its ZIP (`books/<id>/<fileName>`, `books/<id>/cover`,
 *  `books/<id>/translations.json`, `fonts/<id>`): a ZIP's entries, or a hand-over folder's files (src/handover.ts).
 *  null: a notes backup, which has none. */
export type BackupParts = { blob(path: string): Promise<Blob | undefined>; text(path: string): Promise<string | undefined>;
  /** Whether the entry's bytes are whole (its CRC-32: a ZIP's); absent: taken as whole. */
  check?(path: string, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<boolean> } | null;
/** How a restore is followed and stopped: stopped, the books it had added are taken away again, and nothing else
 *  (settings, notes) has been touched yet — the books come first. */
export interface RestoreRun { signal?: AbortSignal; onDetail?: (p: BackupProgress) => void }

/* ---------- the format's versions ----------
 * Version 1 (≤ 0.5x): settings with the custom services in them; version 2: the fields marked so above. Every
 * version reads every other: a field this app does not know is passed by, one it misses is left as the device has
 * it. A backup from a NEWER app (version above BACKUP_VERSION) is read the same way — what it shares with this one
 * is restored, the rest passed by — so a backup made by the computer's Rust build, the Electron one or a phone, of
 * any version, restores in the others. Only a file that is not a KurokawaReader backup at all is refused. */
export function readManifest(text: string): Manifest {
  const m = JSON.parse(text) as Manifest;
  if (!m || m.app !== 'KurokawaReader' || !Array.isArray(m.books)) throw new Error('not a KurokawaReader backup');
  const v = Number(m.version);
  m.version = Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
  return m;
}

/** Restores a backup file (JSON or ZIP). Returns how many books/notes were applied. A ZIP is read where it lies (its
 *  directory, then each book: a slice of the file), never loaded whole. */
export async function restoreBackup(file: File, onProgress?: (msg: string) => void, parts: RestoreParts = {}, run: RestoreRun = {}): Promise<number> {
  if (/\.zip$/i.test(file.name) || file.type.includes('zip')) return restoreZip(fileSource(file), onProgress, parts, run);
  return restoreManifest(readManifest(await file.text()), null, onProgress, parts, run);
}
/** A backup found in the backups folder, restored (read from where it lies). */
export async function restoreFromFolder(b: BackupFile, onProgress?: (msg: string) => void, parts: RestoreParts = {}, run: RestoreRun = {}): Promise<number> {
  const src = await backupSource(b);
  if (b.kind === 'full') return restoreZip(src, onProgress, parts, run);
  return restoreManifest(readManifest(new TextDecoder().decode(await src.read(0, src.size))), null, onProgress, parts, run);
}
async function restoreZip(src: ByteSource, onProgress: ((msg: string) => void) | undefined, parts: RestoreParts, run: RestoreRun): Promise<number> {
  const z = await openZip(src);
  const man = await z.text('kurokawa-backup.json'); if (man === undefined) throw new Error('manifest missing');
  return restoreManifest(readManifest(man), { blob: (p) => z.blob(p), text: (p) => z.text(p), check: (p, on, sig) => z.check(p, on, sig) }, onProgress, parts, run);
}

/** A backup's manifest restored, its files (a full backup's) read from `zip` (see BackupParts). */
export async function restoreManifest(m: Manifest, zip: BackupParts, onProgress?: (msg: string) => void, parts: RestoreParts = {}, run: RestoreRun = {}): Promise<number> {
  const want = { settings: parts.settings !== false, reading: parts.reading !== false, books: parts.books !== false, fonts: parts.fonts !== false };

  // The books first (a full backup's, those this device lacks): each read where it lies, its bytes checked, written
  // to the library a few at a time. Stopped: the ones added taken away again — nothing else has been touched yet.
  const existing = await db.allBooks();
  const byKey = new Map(existing.map((b) => [keyOf(b), b]));
  // (A book from an online source by where it came from: a web novel's file grows with every chapter, so its
  // size — in the key — is not what it was when the backup was made.)
  const remoteKey = (r?: Book['remote']) => (r?.source && r.id ? `${r.source}\u0000${r.id}` : '');
  const byRemote = new Map(existing.filter((b) => remoteKey(b.remote)).map((b) => [remoteKey(b.remote), b]));
  const found = (rec: BookRecord) => byRemote.get(remoteKey(rec.remote)) ?? byKey.get(rec.key);
  const added = new Map<BookRecord, Book>();
  if (zip && want.books) {
    const todo = m.books.filter((rec) => !found(rec));
    const pace = meter(todo.length, todo.reduce((a, r) => a + (r.size || 0), 0), run.onDetail);
    const queue = [...todo]; const made: string[] = [];
    const one = async (rec: BookRecord) => {
      if (run.signal?.aborted) throw new Cancelled();
      const path = `books/${rec.id}/${rec.fileName}`;
      const blob = await zip.blob(path); if (!blob) { pace.step(rec.title); return; }
      // (A book whose bytes do not match the archive's CRC is not added: a damaged copy would pass for the book.)
      if (zip.check && !(await zip.check(path, (n) => pace.add(n), run.signal))) { console.warn('[kurokawa] a damaged book in the backup was passed by', rec.fileName); pace.step(rec.title); return; }
      if (!zip.check) pace.add(blob.size);
      if (run.signal?.aborted) throw new Cancelled();
      const [book] = await importFiles([new File([blob], rec.fileName)]);
      if (book) {
        made.push(book.id); added.set(rec, book);
        const cover = await zip.blob(`books/${rec.id}/cover`); if (cover) await db.updateBook(book.id, (b) => { b.cover = cover; });
      }
      onProgress?.(rec.title); pace.step(rec.title);
    };
    try { await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await one(queue.shift()!); })); }
    catch (e) {
      queue.length = 0;
      for (const id of made) await db.deleteBook(id).catch(() => undefined);
      throw e;
    }
    pace.end();
  }

  // settings (the backup's; the device's own credentials kept)
  if (want.settings) {
    restoreSettings(m);
    for (const [k, v] of Object.entries(m.local ?? {})) if (LOCAL_KEYS.includes(k)) localStorage.setItem(k, v);
    // (The app's icon: on a computer's app, made the app's own again — window, taskbar, title bar; a phone's is a
    // shortcut pinned with the user's consent, so it is left to them there.)
    const icon = m.appIcon;
    if (iconOk(icon)) await import('./native').then(async (n) => { if (n.appIconWay() === 'desktop') { await n.setAppIcon(icon, t('appName')); setBrandIcon(icon); } }).catch(() => undefined);
  }

  // folders: merge by name
  // (Each list read, merged and written in one transaction.)
  const folders = (await db.updateMeta<Folder[]>('folders', (cur) => { const out = [...(cur ?? [])]; for (const f of m.folders ?? []) if (!out.some((x) => x.name === f.name)) out.push({ ...f }); return out; })) ?? [];
  // tags the user created (empty ones too): merge by name
  await db.updateMeta<TagDef[]>('tags', (cur) => { const out = [...(cur ?? [])]; for (const tg of m.tags ?? []) if (!out.some((x) => x.name === tg.name)) out.push({ ...tg }); return out; });
  const folderId = (name?: string) => (name ? folders.find((f) => f.name === name)?.id : undefined);

  // fonts (full backups carry the files)
  if (zip && want.fonts && m.fonts?.length) {
    const have = await listFonts();
    const merged = [...have];
    for (const f of m.fonts) {
      const blob = await zip.blob(`fonts/${f.id}`);
      if (!blob || have.some((x) => x.id === f.id)) continue;
      await db.putFile(`font:${f.id}`, blob); merged.push(f);
    }
    await db.setMeta('fonts', merged);
  }

  // the books' notes, places and the rest
  const idMap = new Map<string, string>();   // the backup's book id → this device's
  let applied = 0;
  for (const rec of m.books) {
    onProgress?.(rec.title);
    const book = added.get(rec) ?? found(rec);
    if (!book) continue;
    if (rec.id) idMap.set(rec.id, book.id);
    if (!want.reading) { applied++; continue; }
    await db.updateBook(book.id, (b) => applyRecord(b, rec, folderId(rec.folderName)));
    await restoreBookExtras(book.id, rec, zip);
    applied++;
  }
  if (want.reading) restoreShared(m, idMap);
  // (The pins, as the folders: merged — the device's first, the backup's it lacks after them.)
  if (m.libraryPins) await (await import('./pinedit')).restorePins(m.libraryPins, folders, idMap);
  return applied;
}

/* ---------- how a restore meets what the device has ----------
 * Restoring is the reader's own choice, so the backup is taken — but nothing the reader made on this device is
 * lost to it:
 *  - notes, highlights, bookmarks, PDF notes and highlights, ink, chapter stars, glossary terms and folders, text
 *    rules, kept words, translations: MERGED (by id; on the same id the device's kept; nothing local deleted);
 *  - the reading position: the one saved LATER (progressAt; a backup from before it was kept goes by when the book
 *    was last opened), and the backup's when the device's is still at the very start or has no time;
 *  - rating, review, chapters read, chapter count, done, AniList entry, reading stats: the one changed LATER (their
 *    own times);
 *  - tags: the union; folder: the backup's when the book is in none;
 *  - where a book came from (a web novel's source, its series), description, language: the device's when it has
 *    them, else the backup's;
 *  - settings, the book's own settings, glossary destinations: the BACKUP's (what restoring them means) — except
 *    credentials (keys, tokens, passwords, addresses carrying them), which stay the device's;
 *  - Anki progress, audiobook place: the device's when it has them, else the backup's. */
function restoreSettings(m: Manifest): void {
  const cur = globalSettings() as unknown as Record<string, unknown>;
  const inc = { ...(m.settings ?? {}) } as Record<string, unknown>;
  const apisIn = (m.customApis ?? inc.aiCustomApis ?? []) as CustomApi[];   // (version 1 kept them in the settings, keys and all)
  delete inc.aiCustomApis;
  for (const k of Object.keys(inc)) {
    const secret = isSecretSetting(k) || (URL_SETTINGS as readonly string[]).includes(k) && (urlHasSecret(cur[k]) || urlHasSecret(inc[k]));
    // (A credential: the device's kept; the backup's — only an old backup has one — where the device has none.)
    if (secret && (cur[k] || !inc[k])) delete inc[k];
  }
  // The custom services: the device's kept as they are (keys and all); the backup's it lacks added.
  const mine = (cur.aiCustomApis ?? []) as CustomApi[];
  const apis = [...mine, ...apisIn.filter((a) => a?.id && !mine.some((x) => x.id === a.id)).map((a) => ({ ...a, key: a.key ?? '' }))];
  // (A backup from before the reader's buttons could be placed: its toolbar's buttons, placed — src/readbuttons.ts.)
  updateSettings({ ...buttonsMigrated(inc as Partial<VisualSettings>), ...(apis.length || mine.length ? { aiCustomApis: apis } : {}) });
}

const mergeById = <T extends { id: string }>(local: T[] | undefined, inc: T[] | undefined): T[] => { const ids = new Set((local ?? []).map((x) => x.id)); return [...(local ?? []), ...(inc ?? []).filter((x) => x && !ids.has(x.id))]; };
const later = (incAt: number | undefined, localAt: number | undefined, localHas: boolean) => incAt !== undefined && (!localHas || incAt > (localAt ?? 0));

function applyRecord(b: Book, rec: BookRecord, fid: string | undefined): void {
  // (A bookmark's place names its book: the backup's id turned into this device's.)
  b.bookmarks = mergeById(b.bookmarks, (rec.bookmarks ?? []).map((x) => (x?.locator && x.locator.bookId === rec.id ? { ...x, locator: { ...x.locator, bookId: b.id } } : x)));
  b.highlights = mergeById(b.highlights, rec.highlights);
  b.pins = mergeById(b.pins, rec.pins);
  b.pdfHighlights = mergeById(b.pdfHighlights, rec.pdfHighlights);
  if (rec.ink?.length) b.ink = mergeById(b.ink, rec.ink);
  if (rec.chapterStars) b.chapterStars = { ...rec.chapterStars, ...b.chapterStars };
  // The position: the later saved; the backup's against one at the very start or with no time.
  const incAt = rec.progressAt ?? rec.lastOpenedAt ?? 0;
  const atStart = !b.progress || (!b.progress.pct && !b.progress.block && !(b.progress.page && b.progress.page > 1) && !b.progress.chapter);
  if (rec.progress && (atStart || !b.progressAt || incAt > b.progressAt)) { b.progress = { ...rec.progress, bookId: b.id }; b.progressAt = incAt || Date.now(); }
  if ((rec.lastOpenedAt ?? 0) > (b.lastOpenedAt ?? 0)) b.lastOpenedAt = rec.lastOpenedAt;
  if (rec.prefs) b.prefs = { ...b.prefs, ...rec.prefs };
  if (rec.stats && (rec.stats.sessionAt ?? 0) > (b.stats?.sessionAt ?? 0)) b.stats = rec.stats;
  if (fid && !b.folderId) { b.folderId = fid; b.folderAt = stampAfter(b.folderAt); }
  if (rec.tags?.length) { b.tags = [...new Set([...(b.tags ?? []), ...rec.tags])]; b.tagsAt = Date.now(); }
  if (rec.done !== undefined && (rec.doneAt ?? 0) > (b.doneAt ?? 0)) { b.done = rec.done; b.doneAt = rec.doneAt; }
  if (rec.rating !== undefined && later(rec.ratingAt, b.ratingAt, b.rating !== undefined)) { b.rating = rec.rating; b.ratingAt = rec.ratingAt; }
  if (rec.review !== undefined && later(rec.reviewAt, b.reviewAt, b.review !== undefined)) { b.review = rec.review; b.reviewAt = rec.reviewAt; }
  if (rec.readToc !== undefined && later(rec.readTocAt, b.readTocAt, b.readToc !== undefined)) { b.readToc = rec.readToc; b.readTocAt = rec.readTocAt; }
  if (rec.chapterMarks && later(rec.chapterMarksAt, b.chapterMarksAt, !!b.chapterMarks)) { b.chapterMarks = rec.chapterMarks; b.chapterMarksAt = rec.chapterMarksAt; }
  if (rec.chapters !== undefined && later(rec.chaptersAt, b.chaptersAt, b.chapters !== undefined)) { b.chapters = rec.chapters; b.chaptersAt = rec.chaptersAt; }
  if (rec.alDraft && (rec.alDraft.at ?? 0) > (b.alDraft?.at ?? 0)) b.alDraft = rec.alDraft;
  if (rec.track && (!b.track || (rec.track.updatedAt ?? 0) > (b.track.updatedAt ?? 0))) b.track = rec.track;
  if (rec.remote && !b.remote) b.remote = rec.remote;
  if (rec.series && !b.series) b.series = rec.series;
  if (rec.description && !b.description) b.description = rec.description;
  if (rec.language && !b.language) b.language = rec.language;
  // The reader's own titles and author: the one set later (a backup from before they were kept has none: the device's stay).
  takeNames(b, rec);
}

async function restoreBookExtras(id: string, rec: BookRecord, zip: BackupParts): Promise<void> {
  if (rec.visual) setBookSettings(id, { ...(allBookSettings()[id] ?? {}), ...scrubSettings(rec.visual) });
  if (rec.anki) await db.updateMeta(`anki:${id}`, (cur) => cur ?? rec.anki);
  if (rec.audio) await db.updateMeta(`audio:${id}`, (cur) => cur ?? rec.audio);
  const tr = rec.id ? await zip?.text(`books/${rec.id}/translations.json`) : undefined;
  if (tr) {
    try {
      const got = JSON.parse(tr) as { tr?: Record<string, string>; trs?: Record<string, string> };
      for (const k of ['tr', 'trs'] as const) if (got[k] && Object.keys(got[k]!).length) await db.updateMeta<Record<string, string>>(`${k}:${id}`, (cur) => ({ ...got[k], ...(cur ?? {}) }));
    } catch { /* left out */ }
  }
}

/** The glossary, text rules and kept words: merged, the books' ids turned into this device's. */
function restoreShared(m: Manifest, idMap: Map<string, string>): void {
  const id = (x?: string) => (x ? idMap.get(x) ?? x : x);
  const g = m.glossary;
  if (g) {
    if (g.terms?.length) {
      const local = readLocal<Term[]>('kr.glossary', []); const have = new Set(local.map((x) => x.id));
      // (The backup's first, the device's after: on the same name in the same place the device's is kept.)
      const inc = g.terms.filter((x) => x && !have.has(x.id)).map((x) => (x.book ? { ...x, book: id(x.book) } : x));
      if (inc.length) saveTerms([...inc, ...glossTerms()]);
    }
    if (g.folders?.length) { const f = readLocal<GlossFolder[]>('kr.glossaryFolders', []); const add = g.folders.filter((x) => x && !f.some((y) => y.id === x.id)); if (add.length) localStorage.setItem('kr.glossaryFolders', JSON.stringify([...f, ...add])); }
    if (g.links && Object.keys(g.links).length) { const l = readLocal<Record<string, string[]>>('kr.glossaryLinks', {}); for (const [k, v] of Object.entries(g.links)) { const b = id(k)!; l[b] = [...new Set([...(l[b] ?? []), ...(v ?? [])])]; } localStorage.setItem('kr.glossaryLinks', JSON.stringify(l)); }
    if (g.dest && Object.keys(g.dest).length) { const d = readLocal<Record<string, unknown>>('kr.glossaryDest', {}); for (const [k, v] of Object.entries(g.dest)) d[id(k)!] = v; localStorage.setItem('kr.glossaryDest', JSON.stringify(d)); }
    // (A book's choice about a former volume's glossary: the volume it came from turned into this device's book too; a
    // backup made before there were such choices has none.)
    if (g.vol && typeof g.vol === 'object' && Object.keys(g.vol).length) { const d = readLocal<Record<string, { from?: string }>>('kr.glossaryVol', {}); for (const [k, v] of Object.entries(g.vol as Record<string, { from?: string }>)) if (v && typeof v === 'object' && !d[id(k)!]) d[id(k)!] = { ...v, ...(v.from ? { from: id(v.from) } : {}) }; localStorage.setItem('kr.glossaryVol', JSON.stringify(d)); }
  }
  if (m.textRules?.length) {
    const inc = m.textRules.filter((r) => r && typeof r.find === 'string').map((r) => (r.book ? { ...r, book: id(r.book) } : r));
    const add = inc.filter((r) => !textRules().some((x) => x.id === r.id)); if (add.length) saveTextRules([...textRules(), ...add]);
  }
  if (Array.isArray(m.vocab) && m.vocab.length) {
    const local = readLocal<{ w: string; at: number }[]>('kr.vocab', []); const k = (x: { w: string; at: number }) => `${x.w}\u0000${x.at}`; const have = new Set(local.map(k));
    const add = (m.vocab as { w: string; at: number; book?: string }[]).filter((x) => x?.w && !have.has(k(x))).map((x) => (x.book ? { ...x, book: id(x.book) } : x));
    if (add.length) localStorage.setItem('kr.vocab', JSON.stringify([...local, ...add].sort((a, b) => a.at - b.at).slice(-3000)));
  }
}
