// node tests/backupnative.cjs: the shells' backup writers on their own, without a phone or a desktop build —
// the Android one (native/android/KrBackupSink.java, with tests/native/backup/Run.java: javac + java) and the
// computer's (desktop-tauri/src-tauri/src/backupfiles.rs: std only, its own unit tests through `rustc --test`).
// Each in a scratch folder; their own lines printed, then one verdict.
const { execFileSync } = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let fails = 0;
const run = (label, fn) => { try { fn(); } catch (e) { fails++; console.log(`FAIL ${label}: ${String(e.stdout || '') + String(e.stderr || '') || e.message}`); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-backupnative-'));
try {
  run('Java (KrBackupSink)', () => {
    const out = path.join(tmp, 'java'); fs.mkdirSync(out);
    execFileSync('javac', ['-nowarn', '-encoding', 'UTF-8', '-d', out, path.join(ROOT, 'native/android/KrBackupSink.java'), path.join(ROOT, 'tests/native/backup/Run.java')], { stdio: 'pipe' });
    const text = execFileSync('java', ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-cp', out, 'app.kurokawa.reader.Run'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    process.stdout.write(text.trimEnd().replace(/^/gm, 'java: ') + '\n');
    if (!/all passed\s*$/.test(text)) throw new Error('the Java test did not pass');
  });
  run('Rust (backupfiles.rs)', () => {
    const bin = path.join(tmp, 'backupfiles-test');
    execFileSync('rustc', ['--edition', '2021', '--test', '-O', '-o', bin, path.join(ROOT, 'desktop-tauri/src-tauri/src/backupfiles.rs')], { stdio: 'pipe' });
    const text = execFileSync(bin, ['--test-threads', '1'], { encoding: 'utf8' });
    process.stdout.write(text.split('\n').filter((l) => /^test |test result/.test(l)).map((l) => `rust: ${l}`).join('\n') + '\n');
    if (!/test result: ok/.test(text)) throw new Error('the Rust tests did not pass');
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
