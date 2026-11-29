// Backups written as a stream (src/backupplace.ts on the page, the kr_backup_* commands in commands.rs): the page's
// bytes appended as they come (raw over the IPC, no base64), a book the computer keeps as a file (a linked book's
// path) copied straight into the archive after its entry's header with its CRC-32 counted on the way, never through
// the page. A backup is written as «.name.part» beside where it goes and renamed when whole; stopped, the part is
// deleted — no half archive is ever left under a backup's name. Nothing is written over (a taken name gets «-2»),
// except a file the reader chose to replace in the save dialog. Also: the backups in a folder listed, one deleted
// (only a file with a backup's name), one read by ranges.
//
// The standard library only, so its tests run on their own: `rustc --edition 2021 --test backupfiles.rs`
// (tests/backupnative.cjs).
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/* ---------- CRC-32 (the ZIP one) ---------- */
fn table() -> &'static [u32; 256] {
    static T: OnceLock<[u32; 256]> = OnceLock::new();
    T.get_or_init(|| {
        let mut t = [0u32; 256];
        for n in 0..256u32 {
            let mut c = n;
            for _ in 0..8 { c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }; }
            t[n as usize] = c;
        }
        t
    })
}
/// The CRC-32 of `data`, continued from `crc` (0 to start).
pub fn crc32(data: &[u8], crc: u32) -> u32 {
    let t = table(); let mut c = !crc;
    for &b in data { c = t[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8); }
    !c
}

/* ---------- names ---------- */
/// A KurokawaReader backup's name: «KurokawaReader-(backup|full-backup|auto|auto-full)-YYYYMMDD-HHMM[SS][ (n)|-n].(json|zip)».
pub fn is_backup_name(n: &str) -> bool {
    let rest = match n.strip_prefix("KurokawaReader-") { Some(r) => r, None => return false };
    let rest = ["auto-full-", "full-backup-", "backup-", "auto-"].iter().find_map(|k| rest.strip_prefix(k));
    let rest = match rest { Some(r) => r, None => return false };
    let lower = rest.to_ascii_lowercase();
    let stem = match lower.strip_suffix(".json").or_else(|| lower.strip_suffix(".zip")) { Some(s) => s.to_string(), None => return false };
    let b = stem.as_bytes();
    if b.len() < 13 || !b[..8].iter().all(|c| c.is_ascii_digit()) || b[8] != b'-' { return false; }
    let mut i = 9; while i < b.len() && b[i].is_ascii_digit() { i += 1; }
    let digits = i - 9; if !(4..=6).contains(&digits) { return false; }
    let tail = &stem[i..];
    tail.is_empty()
        || (tail.starts_with('-') && tail.len() > 1 && tail[1..].bytes().all(|c| c.is_ascii_digit()))
        || (tail.starts_with(" (") && tail.ends_with(')') && tail.len() > 3 && tail[2..tail.len() - 1].bytes().all(|c| c.is_ascii_digit()))
}
/// One file name, no folder in it, nothing a file system refuses.
pub fn name_ok(n: &str) -> bool {
    !n.is_empty() && n.len() <= 200 && n != "." && n != ".." && !n.starts_with(' ') && !n.ends_with(' ') && !n.ends_with('.')
        && n.chars().all(|c| c >= ' ' && c != '\u{7f}' && !"\\/:*?\"<>|".contains(c))
}
fn part_of(p: &Path) -> PathBuf {
    let name = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    p.with_file_name(format!(".{}.part", name))
}
/// `name` in `dir` where it is free, else «stem-2.ext», «stem-3.ext»…
pub fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() && !part_of(&first).exists() { return first; }
    let (stem, ext) = match name.rfind('.') { Some(i) if i > 0 => (&name[..i], &name[i..]), _ => (name, "") };
    let mut i = 2u32;
    loop { let p = dir.join(format!("{}-{}{}", stem, i, ext)); if !p.exists() && !part_of(&p).exists() { return p; } i += 1; }
}

/* ---------- the writers ---------- */
struct Open { out: BufWriter<File>, part: PathBuf, done: PathBuf, written: u64, replace: bool }
pub struct Sinks { open: Mutex<HashMap<String, Open>>, seq: AtomicU64 }
/// The one set of open backups (the commands share it).
pub fn sinks() -> &'static Sinks {
    static S: OnceLock<Sinks> = OnceLock::new();
    S.get_or_init(|| Sinks { open: Mutex::new(HashMap::new()), seq: AtomicU64::new(0) })
}
impl Sinks {
    /// A backup opened to be written: into `dir` under a free name (`target` None), or at the path the reader chose in
    /// the save dialog (`target`, written over: the dialog asked them) → its id.
    pub fn open(&self, dir: &Path, name: &str, target: Option<&Path>) -> Result<String, String> {
        if !name_ok(name) { return Err("bad name".into()); }
        let (done, replace) = match target { Some(t) => (t.to_path_buf(), true), None => { fs::create_dir_all(dir).map_err(|e| e.to_string())?; (free_path(dir, name), false) } };
        let part = part_of(&done);
        let f = File::create(&part).map_err(|e| e.to_string())?;
        let id = format!("bk{}", self.seq.fetch_add(1, Ordering::SeqCst) + 1);
        self.open.lock().unwrap().insert(id.clone(), Open { out: BufWriter::with_capacity(1 << 20, f), part, done, written: 0, replace });
        Ok(id)
    }
    fn with<T>(&self, id: &str, f: impl FnOnce(&mut Open) -> Result<T, String>) -> Result<T, String> {
        let mut m = self.open.lock().unwrap();
        let o = m.get_mut(id).ok_or_else(|| "no such backup".to_string())?;
        f(o)
    }
    /// The next bytes → how many are written so far.
    pub fn write(&self, id: &str, bytes: &[u8]) -> Result<u64, String> {
        self.with(id, |o| { o.out.write_all(bytes).map_err(|e| e.to_string())?; o.written += bytes.len() as u64; Ok(o.written) })
    }
    /// `head`, then the file at `src` → Some((size, crc)) of the file; None when it cannot be opened (nothing written).
    pub fn copy(&self, id: &str, head: &[u8], src: &Path) -> Result<Option<(u64, u32)>, String> {
        let mut f = match File::open(src) { Ok(f) => f, Err(_) => return Ok(None) };
        // (Taken out while it copies: the lock is not held for the length of a book.)
        let mut o = self.open.lock().unwrap().remove(id).ok_or_else(|| "no such backup".to_string())?;
        let res = (|| -> Result<(u64, u32), String> {
            o.out.write_all(head).map_err(|e| e.to_string())?; o.written += head.len() as u64;
            let mut buf = vec![0u8; 1 << 20]; let mut crc = 0u32; let mut size = 0u64;
            loop { let n = f.read(&mut buf).map_err(|e| e.to_string())?; if n == 0 { break; } crc = crc32(&buf[..n], crc); o.out.write_all(&buf[..n]).map_err(|e| e.to_string())?; size += n as u64; }
            o.written += size;
            Ok((size, crc))
        })();
        self.open.lock().unwrap().insert(id.to_string(), o);
        res.map(Some)
    }
    /// The backup made whole: the part renamed → (its path, its size).
    pub fn close(&self, id: &str) -> Result<(PathBuf, u64), String> {
        let o = self.open.lock().unwrap().remove(id).ok_or_else(|| "no such backup".to_string())?;
        let Open { out, part, done, written, replace } = o;
        let fin = out.into_inner().map_err(|e| e.to_string()).and_then(|f| f.sync_all().map_err(|e| e.to_string()));
        if let Err(e) = fin { let _ = fs::remove_file(&part); return Err(e); }
        if done.exists() {
            if !replace { let _ = fs::remove_file(&part); return Err(format!("{} is there already", done.display())); }
            fs::remove_file(&done).map_err(|e| { let _ = fs::remove_file(&part); e.to_string() })?;
        }
        fs::rename(&part, &done).map_err(|e| { let _ = fs::remove_file(&part); e.to_string() })?;
        Ok((done, written))
    }
    /// Stopped: the part deleted.
    pub fn abort(&self, id: &str) -> bool {
        match self.open.lock().unwrap().remove(id) { Some(o) => { let part = o.part.clone(); drop(o); let _ = fs::remove_file(part); true } None => false }
    }
}

/* ---------- the folder ---------- */
/// The backups in `dir`: (path, name, size, modified in ms since 1970).
pub fn list(dir: &Path) -> Vec<(PathBuf, String, u64, i64)> {
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !is_backup_name(&name) { continue; }
            if let Ok(md) = e.metadata() {
                if !md.is_file() { continue; }
                let ms = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
                out.push((e.path(), name, md.len(), ms));
            }
        }
    }
    out
}
/// A backup deleted: only a file with a backup's name.
pub fn delete(p: &Path) -> bool {
    let ok = p.file_name().map(|n| is_backup_name(&n.to_string_lossy())).unwrap_or(false) && p.is_file();
    ok && fs::remove_file(p).is_ok()
}
/// `len` bytes at `off` (fewer at the end; 8 MB at most).
pub fn read_range(p: &Path, off: u64, len: u64) -> Result<Vec<u8>, String> {
    let mut f = File::open(p).map_err(|e| e.to_string())?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    if off >= size { return Ok(Vec::new()); }
    let n = len.min(8 << 20).min(size - off) as usize;
    f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; n]; f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(tag: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("kr-bk-{}-{}", tag, std::process::id())); let _ = fs::remove_dir_all(&d); fs::create_dir_all(&d).unwrap(); d }

    #[test]
    fn crc_is_the_zip_one() { assert_eq!(crc32(b"123456789", 0), 0xcbf4_3926); assert_eq!(crc32(b"6789", crc32(b"12345", 0)), 0xcbf4_3926); }

    #[test]
    fn names() {
        assert!(is_backup_name("KurokawaReader-full-backup-20261129-101500.zip"));
        assert!(is_backup_name("KurokawaReader-auto-20261129-0930.json"));
        assert!(is_backup_name("KurokawaReader-auto-full-20261129-093000-2.zip"));
        assert!(is_backup_name("KurokawaReader-backup-20261129-093000 (1).json"));
        assert!(!is_backup_name("holiday.zip"));
        assert!(!is_backup_name(".KurokawaReader-backup-20261129-093000.json.part"));
        assert!(!is_backup_name("KurokawaReader-backup-2026112-093000.json"));
        assert!(name_ok("KurokawaReader-full-backup-20261129-101500.zip") && !name_ok("../x.zip") && !name_ok("a\\b.zip"));
    }

    #[test]
    fn written_whole_or_not_at_all() {
        let d = tmp("whole"); let s = sinks();
        let book = d.join("linked.epub"); let data: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7 % 251) as u8).collect(); fs::write(&book, &data).unwrap();
        let id = s.open(&d, "KurokawaReader-full-backup-20261129-101500.zip", None).unwrap();
        s.write(&id, b"HEAD").unwrap();
        let part = d.join(".KurokawaReader-full-backup-20261129-101500.zip.part");
        assert!(part.exists() && !d.join("KurokawaReader-full-backup-20261129-101500.zip").exists());
        let got = s.copy(&id, b"hdr", &book).unwrap().unwrap();
        assert_eq!(got, (data.len() as u64, crc32(&data, 0)));
        assert_eq!(s.copy(&id, b"never", &d.join("missing.epub")).unwrap(), None, "a missing file: nothing written");
        let (path, size) = s.close(&id).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(size as usize, bytes.len()); assert!(bytes.starts_with(b"HEADhdr") && &bytes[7..] == &data[..]); assert!(!part.exists());
        // nothing written over: the same name again gets «-2»
        let id2 = s.open(&d, "KurokawaReader-full-backup-20261129-101500.zip", None).unwrap();
        s.write(&id2, &[1u8; 1 << 16]).unwrap();
        assert!(d.join(".KurokawaReader-full-backup-20261129-101500-2.zip.part").exists());
        assert!(s.abort(&id2));
        assert!(!d.join(".KurokawaReader-full-backup-20261129-101500-2.zip.part").exists() && !d.join("KurokawaReader-full-backup-20261129-101500-2.zip").exists(), "stopped: nothing left");
        assert!(s.write(&id2, b"x").is_err());
        // listed, read by range, deleted (only backups)
        let l = list(&d); assert_eq!(l.len(), 1); assert_eq!(l[0].2, bytes.len() as u64);
        assert_eq!(read_range(&path, 4, 3).unwrap(), b"hdr".to_vec()); assert_eq!(read_range(&path, size - 2, 99).unwrap().len(), 2); assert!(read_range(&path, size + 1, 4).unwrap().is_empty());
        assert!(!delete(&book) && book.exists()); assert!(delete(&path) && !path.exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn the_save_dialogs_choice_is_replaced_whole() {
        let d = tmp("saveas"); let s = sinks(); let target = d.join("mine.zip"); fs::write(&target, b"old").unwrap();
        let id = s.open(&d, "mine.zip", Some(&target)).unwrap(); s.write(&id, b"new bytes").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"old".to_vec(), "the old file stays until the new one is whole");
        s.close(&id).unwrap(); assert_eq!(fs::read(&target).unwrap(), b"new bytes".to_vec());
        let _ = fs::remove_dir_all(&d);
    }
}
