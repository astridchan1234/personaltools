// Restoring: from a file, or from one of the automatic backups kept on the device — and what to bring back of
// it (Mihon's restore options): the settings, the reading (places, bookmarks, notes, highlights, tags), the
// books themselves (a full backup's), the fonts.
import { h, icon, openSheet, toast } from './dom';
import { t, countBooks, formatBytes } from '../i18n';

export async function restoreSheet(onDone?: () => void): Promise<void> {
  const { autoBackups, autoBackupFile } = await import('../backup');
  const sh = openSheet(t('restore'), t('close'));
  sh.body.style.fontFamily = 'var(--font-ui)';
  const input = h('input', { type: 'file', accept: '.json,.zip,application/json,application/zip', hidden: true }) as HTMLInputElement;
  input.addEventListener('change', () => { const f = input.files?.[0]; input.value = ''; if (f) { sh.close(); partsSheet(f, onDone); } });
  const list = h('div', { class: 'dest-list' });
  list.append(h('button', { type: 'button', class: 'dest-row', onclick: () => input.click() }, icon('import'), h('span', { class: 'grow' }, t('restoreFromFile'))));
  // (The backups in the backups folder, newest first: ui/backupui.ts lists them too.)
  const P = await import('../backupplace');
  const inFolder = P.folderReady() ? await P.listBackups() : [];
  if (inFolder.length) list.append(h('h4', { class: 'section-title small' }, t('bkList')));
  for (const b of inFolder) list.append(h('button', { type: 'button', class: 'dest-row', onclick: () => { sh.close(); partsSheet({ folder: b }, onDone); } },
    icon(b.kind === 'full' ? 'books' : 'note'), h('span', { class: 'grow' }, h('b', null, new Date(b.at).toLocaleString()), h('small', { class: 'src' }, ` · ${b.kind === 'full' ? t('bkTagFull') : t('bkTagNotes')} · ${formatBytes(b.size)}`))));
  const autos = await autoBackups();
  if (autos.length) list.append(h('h4', { class: 'section-title small' }, t('autoBackups')));
  for (const e of autos) list.append(h('button', { type: 'button', class: 'dest-row', onclick: async () => { const f = await autoBackupFile(e); if (!f) { toast(t('restoreFailed'), 'error'); return; } sh.close(); partsSheet(f, onDone); } },
    icon('clock'), h('span', { class: 'grow' }, h('b', null, new Date(e.at).toLocaleString()), h('small', { class: 'src' }, ` · ${countBooks(e.books)} · ${formatBytes(e.size)}`))));
  sh.body.append(list, input);
}

/** What to restore of a backup file, or of one in the backups folder (`{ folder }`). */
export function partsSheet(from: File | { folder: import('../backupplace').BackupFile }, onDone?: () => void): void {
  const sh = openSheet(t('restoreWhat'), t('close'));
  sh.body.style.fontFamily = 'var(--font-ui)';
  const file = from instanceof File ? from : null; const folder = from instanceof File ? null : from.folder;
  const name = file ? file.name : folder!.name;
  const full = file ? /\.zip$/i.test(file.name) || file.type.includes('zip') : folder!.kind === 'full';
  const box = (label: string, on = true) => { const c = h('input', { type: 'checkbox', checked: on }) as HTMLInputElement; return { c, el: h('label', { class: 'check-row' }, c, h('span', null, label)) }; };
  const settings = box(t('restoreSettings')); const reading = box(t('restoreReading')); const books = box(t('restoreBooks'), full); const fonts = box(t('restoreFonts'), full);
  sh.body.append(h('p', { class: 'hint', dir: 'auto' }, name), settings.el, reading.el, ...(full ? [books.el, fonts.el] : []));
  const status = h('p', { class: 'src' }); sh.body.append(status);
  const go = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
    // (The settings are replaced, not merged: said first; and the ones replaced kept, for the snackbar's Undo.)
    if (settings.c.checked && !confirm(t('restoreSettingsAsk'))) return;
    go.disabled = true;
    try {
      const { restoreBackup, restoreFromFolder } = await import('../backup');
      const { settingsSnapshot, putSettingsSnapshot } = await import('../settings');
      const was = settings.c.checked ? settingsSnapshot() : null;
      const want = { settings: settings.c.checked, reading: reading.c.checked, books: books.c.checked, fonts: fonts.c.checked };
      // (A full one with its books: followed on the card at the bottom, and stopped there — what it added taken away.)
      const card = full && want.books ? (await import('./backupui')).progressCard(t('bkRestoring')) : null;
      const runOpts = { signal: card?.signal, onDetail: card ? (p: import('../backup').BackupProgress) => card.update(p) : undefined };
      let n = 0;
      try { n = file ? await restoreBackup(file, (title) => { status.textContent = title; }, want, runOpts) : await restoreFromFolder(folder!, (title) => { status.textContent = title; }, want, runOpts); }
      catch (e) { if ((e as Error)?.name === 'Cancelled') { sh.close(); toast(t('bkRestoreCancelled')); return; } throw e; }
      finally { card?.close(); }
      sh.close(); onDone?.();
      if (was) { const now = settingsSnapshot(); const { offerUndo } = await import('./undo'); offerUndo(t('restoredSettingsUndo', { n }), () => putSettingsSnapshot(was), () => putSettingsSnapshot(now), { ms: 10000 }); }
      else toast(t('restored', { n }));
    } catch (err) { status.textContent = `${t('restoreFailed')} — ${String((err as Error).message ?? err)}`; go.disabled = false; }
  } }, icon('undo'), t('restore')) as HTMLButtonElement;
  sh.actions.append(go);
}
