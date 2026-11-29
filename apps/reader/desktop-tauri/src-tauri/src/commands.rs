// desktop/main.cjs's `ipcMain.handle('kr:*')` channels as Tauri commands, kr:a-b → kr_a_b — the ones stages R0–R3
// port, all built on the shared crate (shared/shell-rs, `kurokawa_shell`); the rest of the bridge is stubbed in
// ../../bridge.js (see ../../PORTING.md). Every command is async so it runs on the async runtime, never on the main
// thread (the blocking dialogs need that); the long scan goes through spawn_blocking. Arguments come from bridge.js
// under the one-word keys named here (p, o, b64, append, text, exts).
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use kurokawa_shell::{files, net, shell};

use crate::{backupfiles, download, scan};

/* ---------- files ---------- */

/// kr:read-file: the file's bytes, as an ArrayBuffer.
#[tauri::command]
pub async fn kr_read_file(p: String) -> Result<tauri::ipc::Response, String> {
    shell::read_file_response(&p)
}

/// kr:file-size: the size in bytes, -1 when there is no such file.
#[tauri::command]
pub async fn kr_file_size(p: String) -> Result<i64, String> {
    Ok(files::file_size(&p))
}

/// kr:folder-read: the file as text, null when it cannot be read.
#[tauri::command]
pub async fn kr_folder_read(p: String) -> Result<Option<String>, String> {
    Ok(files::read_text(&p))
}

/// kr:folder-write: the text written (UTF-8; the folder must be there, as Node's writeFile) → true.
#[tauri::command]
pub async fn kr_folder_write(p: String, text: String) -> Result<bool, String> {
    std::fs::write(&p, text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(true)
}

/// kr:write-binary: base64 bytes written, or added at the end (`append`) → true.
#[tauri::command]
pub async fn kr_write_binary(p: String, b64: String, append: bool) -> Result<bool, String> {
    let bytes = kurokawa_shell::util::b64_decode(&b64);
    files::write_bytes(&p, &bytes, append).map_err(|e| e.to_string())?;
    Ok(true)
}

/* ---------- backups as a stream (backupfiles.rs; the page's src/backupplace.ts) ---------- */

/// The app's own backups folder (beside its data), made when missing.
fn own_backups(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join("Backups");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// kr:backup-open({ dir? | own? | path?, name }): a backup opened to be written → its id. `path`: the save dialog's
/// choice (written over when whole); else a free name in `dir` or the app's own folder.
#[tauri::command]
pub async fn kr_backup_open(app: AppHandle, o: Value) -> Result<String, String> {
    let name = o.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if let Some(p) = o.get("path").and_then(|v| v.as_str()) {
        let p = std::path::PathBuf::from(p);
        let dir = p.parent().map(|d| d.to_path_buf()).unwrap_or_default();
        let fname = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
        return backupfiles::sinks().open(&dir, &fname, Some(&p));
    }
    let dir = match o.get("dir").and_then(|v| v.as_str()) { Some(d) if !d.is_empty() => std::path::PathBuf::from(d), _ => own_backups(&app)? };
    backupfiles::sinks().open(&dir, &name, None)
}

/// kr:backup-write: the next bytes, raw (the IPC's body, no base64); the backup's id in the «kr-id» header → bytes so far.
#[tauri::command]
pub async fn kr_backup_write(request: tauri::ipc::Request<'_>) -> Result<u64, String> {
    let id = request.headers().get("kr-id").and_then(|v| v.to_str().ok()).ok_or_else(|| "no backup id".to_string())?.to_string();
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => backupfiles::sinks().write(&id, bytes),
        _ => Err("raw bytes expected".into()),
    }
}

/// kr:backup-copy(id, head (base64: an entry's header, small), p): a linked book copied after its header →
/// { copied, size, crc }; { copied: false } (nothing written) when the file cannot be opened.
#[tauri::command]
pub async fn kr_backup_copy(id: String, head: String, p: String) -> Result<Value, String> {
    let head = kurokawa_shell::util::b64_decode(&head);
    let got = tauri::async_runtime::spawn_blocking(move || backupfiles::sinks().copy(&id, &head, std::path::Path::new(&p))).await.map_err(|e| e.to_string())??;
    Ok(match got { Some((size, crc)) => json!({ "copied": true, "size": size, "crc": crc }), None => json!({ "copied": false }) })
}

/// kr:backup-close(id): made whole and kept → { path, name, size }.
#[tauri::command]
pub async fn kr_backup_close(id: String) -> Result<Value, String> {
    let (p, size) = tauri::async_runtime::spawn_blocking(move || backupfiles::sinks().close(&id)).await.map_err(|e| e.to_string())??;
    Ok(json!({ "path": shell::lossy(&p), "name": p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), "size": size }))
}

/// kr:backup-abort(id): stopped, what was written deleted.
#[tauri::command]
pub async fn kr_backup_abort(id: String) -> Result<bool, String> {
    Ok(backupfiles::sinks().abort(&id))
}

/// kr:backup-list({ dir? | own? }): the backups there → [{ path, name, size, modified }].
#[tauri::command]
pub async fn kr_backup_list(app: AppHandle, o: Value) -> Result<Value, String> {
    let dir = match o.get("dir").and_then(|v| v.as_str()) { Some(d) if !d.is_empty() => std::path::PathBuf::from(d), _ => own_backups(&app)? };
    Ok(Value::Array(backupfiles::list(&dir).into_iter().map(|(p, name, size, modified)| json!({ "path": shell::lossy(&p), "name": name, "size": size, "modified": modified })).collect()))
}

/// kr:backup-delete(p): a backup deleted (only a file with a backup's name).
#[tauri::command]
pub async fn kr_backup_delete(p: String) -> Result<bool, String> {
    Ok(backupfiles::delete(std::path::Path::new(&p)))
}

/// kr:backup-read(p, offset, length): a range of a backup, raw (8 MB at most).
#[tauri::command]
pub async fn kr_backup_read(p: String, offset: u64, length: u64) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || backupfiles::read_range(std::path::Path::new(&p), offset, length)).await.map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// kr:backup-save-pick(name): the save dialog (in Documents) → the path chosen, null when cancelled.
#[tauri::command]
pub async fn kr_backup_save_pick(app: AppHandle, name: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file().set_file_name(name);
    if let Ok(docs) = app.path().document_dir() { d = d.set_directory(docs); }
    match d.blocking_save_file() { Some(fp) => Ok(Some(shell::lossy(&fp.into_path().map_err(|e| e.to_string())?))), None => Ok(None) }
}

/// kr:backup-own-dir: the app's own backups folder's path.
#[tauri::command]
pub async fn kr_backup_own_dir(app: AppHandle) -> Result<String, String> {
    Ok(shell::lossy(&own_backups(&app)?))
}

/// kr:scan-device: the whole-computer scan for files with these extensions (scan.rs).
#[tauri::command]
pub async fn kr_scan_device(app: AppHandle, exts: Vec<String>) -> Result<Value, String> {
    let home = shell::home_dir(&app);
    let windows = cfg!(target_os = "windows");
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let roots = scan::roots(&home, windows);
        scan::scan(&roots, &exts)
    })
    .await;
    let s = match joined {
        Ok(s) => s,
        Err(e) => return Err(e.to_string()),
    };
    let list: Vec<Value> = s
        .files
        .iter()
        .map(|f| json!({ "path": f.path, "name": f.name, "size": f.size }))
        .collect();
    Ok(json!({ "root": s.root, "files": list, "truncated": s.truncated }))
}

/// The same walk in one folder the user picked (Tauri only: the bridge's scanFolder — the library's «Pick a folder»
/// scan by path, so its books can be linked where they are; Electron uses the web view's folder picker instead,
/// which WebKit has not). Any folder: another drive, outside the home folder — read as the user who runs the app.
#[tauri::command]
pub async fn kr_scan_folder(p: String, exts: Vec<String>) -> Result<Value, String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let root = std::path::PathBuf::from(&p);
        if !root.is_dir() {
            return Err(format!("not a folder: {}", p));
        }
        Ok(scan::scan(&[root], &exts))
    })
    .await;
    let s = match joined {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(e),
        Err(e) => return Err(e.to_string()),
    };
    let list: Vec<Value> = s
        .files
        .iter()
        .map(|f| json!({ "path": f.path, "name": f.name, "size": f.size }))
        .collect();
    Ok(json!({ "root": s.root, "files": list, "truncated": s.truncated }))
}

/* ---------- dialogs ---------- */

/// kr:folder-pick: a folder chosen, null when cancelled.
#[tauri::command]
pub async fn kr_folder_pick(app: AppHandle) -> Result<Option<String>, String> {
    shell::pick_dir(&app)
}

/// kr:archive-pick-dir: the same dialog, for where an archive goes.
#[tauri::command]
pub async fn kr_archive_pick_dir(app: AppHandle) -> Result<Option<String>, String> {
    shell::pick_dir(&app)
}

/// kr:archive-pick-file({ multiple? }): the files chosen, [] when cancelled (not null, as main.cjs answers).
#[tauri::command]
pub async fn kr_archive_pick_file(app: AppHandle, o: Value) -> Result<Vec<String>, String> {
    let multiple = o.get("multiple").and_then(|m| m.as_bool()).unwrap_or(false);
    let picked = shell::pick_files(&app, &json!({ "multiple": multiple }))?;
    Ok(picked.unwrap_or_default())
}

/* ---------- the system ---------- */

/// kr:default-apps: the system's page for default apps opened (Windows, macOS) → null; false where there is none.
#[tauri::command]
pub async fn kr_default_apps(app: AppHandle) -> Result<Value, String> {
    let page = if cfg!(target_os = "windows") {
        "ms-settings:defaultapps"
    } else if cfg!(target_os = "macos") {
        "x-apple.systempreferences:"
    } else {
        return Ok(Value::Bool(false));
    };
    app.opener()
        .open_url(page.to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

/* ---------- network ---------- */

/// kr:http: { url, method?, headers?, body?, bodyBase64?, binary? } → { status, url, headers, body }. (bridge.js asks
/// for the body as base64 and turns it into text in the page's charset itself, as main.cjs's decodeText does.)
#[tauri::command]
pub async fn kr_http(o: Value) -> Result<Value, String> {
    net::http(&o).await
}

/* ---------- downloads (stage R3: download.rs) ---------- */

/// kr:download(url, name, id): the file fetched into <app data>/downloads/<name made safe>, progress as the
/// kr:download-progress event ({ id, pct, got, total, speed, connections }) → its path.
#[tauri::command]
pub async fn kr_download(app: AppHandle, url: String, name: String, id: Option<String>) -> Result<String, String> {
    download::download(app, url, name, id.unwrap_or_default()).await
}

/// kr:delete-download(p): the file removed when it is in the downloads folder → true; false otherwise.
#[tauri::command]
pub async fn kr_delete_download(app: AppHandle, p: String) -> Result<bool, String> {
    Ok(download::delete(&app, &p))
}

/// kr:trash-file(p): a linked book's original moved to the Recycle Bin / Trash (trash.rs; never erased) →
/// { ok: true } / { ok: false, gone: true } (no longer there) / { ok: false, error } (left where it is).
#[tauri::command]
pub async fn kr_trash_file(p: String) -> Result<Value, String> {
    let path = std::path::PathBuf::from(&p);
    if !path.exists() {
        return Ok(json!({ "ok": false, "gone": true }));
    }
    let r = tauri::async_runtime::spawn_blocking(move || crate::trash::to_trash(&path)).await.map_err(|e| e.to_string())?;
    Ok(match r {
        Ok(()) => json!({ "ok": true, "gone": false }),
        Err(e) => json!({ "ok": false, "gone": false, "error": e }),
    })
}

/// (This shell's own: the bridge's cancelDownload(id).) The download with that id stopped — it rejects with
/// «cancelled» — → whether one was under way.
#[tauri::command]
pub async fn kr_download_cancel(id: String) -> Result<bool, String> {
    Ok(download::cancel(&id))
}

/* ---------- DNS over HTTPS (stage R3: the shared net.rs, doh.rs) ---------- */

/// Where the choice is kept: <config>/doh.json, { provider } (main.cjs: <userData>/doh.json).
fn doh_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("doh.json"))
}

/// The provider kept, 'off' when none (main.cjs reads it so).
pub fn doh_kept(app: &AppHandle) -> String {
    doh_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("provider").and_then(|x| x.as_str()).map(|x| x.to_string()))
        .filter(|x| !x.is_empty())
        .unwrap_or_else(|| "off".to_string())
}

/// kr:set-doh(provider, test): a provider given is kept and put in force for the app's own requests (a name, an
/// https:// address, or 'off'); → { provider } — the one kept —, and with `test` also the site https://<test>/
/// reached with it: { provider, ok: true, status, ms } or { provider, ok: false, error }.
#[tauri::command]
pub async fn kr_set_doh(app: AppHandle, provider: Option<String>, test: Option<String>) -> Result<Value, String> {
    if let Some(p) = provider {
        if let Some(f) = doh_file(&app) {
            if let Some(dir) = f.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(&f, json!({ "provider": p.as_str() }).to_string());
        }
        net::set_doh(&p);
    }
    let now = doh_kept(&app);
    let host = test.unwrap_or_default();
    if host.is_empty() {
        return Ok(json!({ "provider": now }));
    }
    let mut r = net::doh_try(&host).await;
    r["provider"] = Value::String(now);
    Ok(r)
}

/* ---------- notifications (stage R3: the official notification plugin) ---------- */

/// kr:notify({ title, body, hash? }): a system notification → true when shown, false when the system has none.
/// (A click on it is not handled: the plugin gives no click on a computer; Electron's opens the app at `hash`.)
#[tauri::command]
pub async fn kr_notify(app: AppHandle, o: Value) -> Result<bool, String> {
    let title = match shell::text_of(&o, "title") {
        t if t.is_empty() => "KurokawaReader".to_string(),
        t => t,
    };
    let body = shell::text_of(&o, "body");
    let shown = app.notification().builder().title(title).body(body).show();
    Ok(shown.is_ok())
}
