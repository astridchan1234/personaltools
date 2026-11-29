// Settings → Backup: the backups folder (chosen once, or the app's own), what to back up, and the three ways to send it
// (to the folder, to a place picked now, to the share sheet); the backups found in the folder (restored from,
// deleted); the automatic backups' options. While a backup or a restore runs, a card floats at the bottom with how
// far it has come (done/total, MB/s, time left) and a Cancel: the screen stays in use under it.
// Loaded with the settings' Backup card.
import { h, icon, toast } from './dom';
import { t, formatBytes, formatDate, formatClock, localDigits } from '../i18n';
import { threeWay, switchRow } from './gather';
import { onPhone } from '../platform';
import type { BackupProgress, BackupTo } from '../backup';
import type { BackupFile } from '../backupplace';

/* ---------- the progress card ---------- */
const mmss = (s: number): string => { const n = Math.max(0, Math.round(s)); const m = Math.floor(n / 60); return `${localDigits(m)}:${localDigits(String(n % 60).padStart(2, '0'))}`; };
export function progressLine(p: BackupProgress): string {
  // (Each figure isolated, so «13/80», «24 MB» and «0:04» keep their order in a right-to-left line.)
  const iso = (x: string) => `\u2068${x}\u2069`;
  const parts = [iso(`${localDigits(p.done)}/${localDigits(p.total)}`)];
  if (p.rate > 0) parts.push(t('bkRate', { r: iso(formatBytes(Math.round(p.rate))) }));
  if (p.eta >= 0) parts.push(t('bkLeft', { t: iso(mmss(p.eta)) }));
  return parts.join(' · ');
}
export interface ProgressCard { el: HTMLElement; signal: AbortSignal; update(p: BackupProgress): void; close(): void }
/** A card at the bottom of the screen (not a sheet: what is under it stays in use), with a Cancel. */
export function progressCard(title: string): ProgressCard {
  const ctl = new AbortController();
  const bar = h('i'); const line = h('span', { class: 'bk-line' }, '…'); const name = h('span', { class: 'bk-name', dir: 'auto' });
  const cancel = h('button', { type: 'button', class: 'btn outlined bk-cancel', onclick: () => { ctl.abort(); cancel.disabled = true; } }, icon('close'), t('bkCancel')) as HTMLButtonElement;
  const el = h('div', { class: 'bk-progress', role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'bk-head' }, h('b', null, title), cancel),
    h('div', { class: 'bk-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar), line, name);
  document.body.append(el);
  return {
    el, signal: ctl.signal,
    update(p) {
      const pct = p.totalBytes > 0 ? Math.min(100, (p.bytes / p.totalBytes) * 100) : p.total ? (p.done / p.total) * 100 : 0;
      bar.style.width = `${pct.toFixed(1)}%`; el.querySelector('.bk-bar')!.setAttribute('aria-valuenow', String(Math.round(pct)));
      line.textContent = progressLine(p); name.textContent = p.name ? `«⁨${p.name}⁩»` : '';
    },
    close() { el.remove(); },
  };
}

/* ---------- the card ---------- */
const KIND = 'kr.backup.kind';
const readKind = (): 'full' | 'notes' => { try { return localStorage.getItem(KIND) === 'notes' ? 'notes' : 'full'; } catch { return 'full'; } };

/** The Backup card's rows (the settings view puts them under its title and text). `restoreBtn`: the settings' own
 *  «Restore from a backup» button, put with the rest. */
export async function backupRows(restoreBtn: HTMLElement): Promise<{ rows: HTMLElement; auto: HTMLElement }> {
  const B = await import('../backup'); const P = await import('../backupplace');
  const wrap = h('div', { class: 'bk-rows' });
  let busy = false;

  // the backups folder
  const folderRow = h('div', { class: 'field bk-folder' });
  const drawFolder = () => {
    const f = P.backupFolder(); const way = P.backupWay();
    const value = f ? `«⁨${f.name}⁩»` : P.hasOwnFolder() ? t('bkFolderOwn') : t('bkFolderDownloads');
    const btns: HTMLElement[] = [];
    if (way) btns.push(h('button', { type: 'button', class: 'btn tonal', onclick: async () => { if (await P.pickBackupFolder()) { drawFolder(); void drawList(); drawActions(); } } }, icon('folder'), f || P.hasOwnFolder() ? t('bkFolderChange') : t('bkFolderChoose')));
    if (way && f) btns.push(h('button', { type: 'button', class: 'btn outlined', onclick: async () => { await P.resetBackupFolder(); drawFolder(); void drawList(); drawActions(); } }, icon('undo'), P.hasOwnFolder() ? t('bkFolderReset') : t('bkFolderResetWeb')));
    folderRow.replaceChildren(...[h('span', { class: 'label' }, t('bkFolder')), h('div', { class: 'bk-value', dir: 'auto' }, icon('folder'), h('span', null, value)),
      btns.length ? h('div', { class: `bk-eq n${btns.length}` }, ...btns) : null,
      h('span', { class: 'hint' }, way ? t('bkFolderHint') : t('bkFolderNone'))].filter((x): x is HTMLElement => !!x));
  };

  // what to back up, and where it goes
  let kind = readKind();
  const kindRow = threeWay(t('bkKind'), [['notes', t('bkKindNotes')], ['full', t('bkKindFull')]], kind, (v) => { kind = v; try { localStorage.setItem(KIND, v); } catch { /* private mode */ } }, undefined, 'bk-kind');
  const actions = h('div', { class: 'bk-eq n3 bk-actions' });
  const status = h('p', { class: 'src bk-status', dir: 'auto' });
  const run = async (to: BackupTo) => {
    if (busy) return; busy = true; actions.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = true));
    const card = kind === 'full' ? progressCard(t('bkRunning')) : null;
    try {
      if (to === 'folder' && !P.folderReady() && P.backupWay() === 'web' && !(await P.pickBackupFolder())) return;
      const w = kind === 'full' ? await B.backupFull(undefined, { to, signal: card?.signal, onDetail: (p) => card?.update(p) }) : await B.backupNotes({ to });
      if (!w) return;
      if (w.then === 'none') { const msg = w.where ? t('bkSavedIn', { f: w.where, name: w.name, size: formatBytes(w.size) }) : t('bkSaved', { name: w.name, size: formatBytes(w.size) }); status.textContent = msg; }
      else status.textContent = '';
      if (to === 'folder') void drawList();
    } catch (e) {
      if ((e as Error)?.name === 'Cancelled') { status.textContent = t('bkCancelled'); toast(t('bkCancelled')); }
      else { status.textContent = t('bkFailed', { e: String((e as Error)?.message ?? e) }); toast(status.textContent, 'error'); }
    } finally { card?.close(); busy = false; drawActions(); }
  };
  const drawActions = () => {
    const ready = P.folderReady(); const way = P.backupWay();
    const btns: HTMLElement[] = [];
    if (way) btns.push(h('button', { type: 'button', class: `btn ${ready ? 'primary' : 'tonal'}`, onclick: () => void run('folder') }, icon('folder'), t('bkToFolder')));
    btns.push(h('button', { type: 'button', class: `btn ${way && ready ? 'tonal' : 'primary'}`, onclick: () => void run('saveas') }, icon('download'), t('bkSaveAs')));
    btns.push(h('button', { type: 'button', class: 'btn tonal', onclick: () => void run('share') }, icon('share'), t('bkShare')));
    actions.className = `bk-eq n${btns.length} bk-actions`; actions.replaceChildren(...btns);
  };

  // the backups in the folder
  const list = h('div', { class: 'bk-list' });
  const drawList = async () => {
    if (!P.folderReady()) { list.replaceChildren(); list.hidden = true; return; }
    const files = await P.listBackups(); list.hidden = false;
    const row = (b: BackupFile) => {
      const d = new Date(b.at);
      return h('div', { class: 'bk-file', dataset: { name: b.name } },
        icon(b.kind === 'full' ? 'books' : 'note'),
        h('div', { class: 'bk-file-text' }, h('b', { class: 'bk-when' }, h('span', { dir: 'auto' }, formatDate(b.at)), h('span', { dir: 'auto' }, formatClock(d))),
          h('small', { class: 'src', dir: 'auto' }, [b.kind === 'full' ? t('bkTagFull') : t('bkTagNotes'), `\u2068${formatBytes(b.size)}\u2069`, b.auto ? t('bkTagAuto') : ''].filter(Boolean).join(' · '))),
        h('div', { class: 'bk-eq n2 bk-file-acts' },
          h('button', { type: 'button', class: 'btn tonal', onclick: () => void import('./restoresheet').then((m) => m.partsSheet({ folder: b }, () => void drawList())) }, icon('undo'), t('bkRestoreBtn')),
          h('button', { type: 'button', class: 'btn danger', onclick: async () => { if (!confirm(t('bkDeleteAsk', { name: b.name }))) return; if (await P.deleteBackupFile(b)) { toast(t('bkDeleted')); void drawList(); } else toast(t('bkDeleteFailed'), 'error'); } }, icon('trash'), t('bkDeleteBtn'))));
    };
    list.replaceChildren(h('div', { class: 'bk-list-head' }, h('span', { class: 'label' }, t('bkList')), h('span', { class: 'src' }, t('bkCount', { n: localDigits(files.length) }))),
      ...(files.length ? files.map(row) : [h('p', { class: 'src' }, t('bkListEmpty'))]));
  };

  // the automatic backups' options for the folder
  const autoOpts = h('div', { class: 'bk-auto' });
  const drawAuto = async () => {
    if (!P.backupWay()) { autoOpts.replaceChildren(); return; }
    const { db } = await import('../db'); const size = (await db.allBooks()).reduce((a, b) => a + (b.size || 0), 0);
    const rows: HTMLElement[] = [switchRow(t('bkAutoToFolder'), B.autoBackupToFolder(), (v) => { B.setAutoBackupToFolder(v); void drawAuto(); }, t('bkAutoToFolderHint', { n: localDigits(B.autoBackupKeep()) }))];
    if (B.autoBackupToFolder()) rows.push(switchRow(t('bkAutoFull'), B.autoBackupFull(), (v) => { B.setAutoBackupFull(v); }, t('bkAutoFullWarn', { size: formatBytes(size) }), 'bk-auto-full'));
    autoOpts.replaceChildren(...rows);
  };

  drawFolder(); drawActions(); void drawList(); void drawAuto();
  wrap.append(folderRow, kindRow, actions, status, h('div', { class: `bk-restore ${onPhone() ? 'phone' : 'pc'}` }, restoreBtn), list);
  return { rows: wrap, auto: autoOpts };
}
