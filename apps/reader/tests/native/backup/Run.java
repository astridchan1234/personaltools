// The Android backup writer (native/android/KrBackupSink.java) on its own: a book file copied after its entry's header
// with its CRC-32 counted, a ZIP put together the way the page's writer does (src/backupzip.ts: entries with a data
// descriptor, the copied book in the middle) and opened by java.util.zip.ZipFile, the app's own folder's part file
// renamed when whole and taken away when stopped, nothing written over, the names a backup may have, reads by range.
package app.kurokawa.reader;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Random;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

public class Run {
    static int fails = 0;
    static void ok(String label, boolean c) { System.out.println((c ? "ok   " : "FAIL ") + label); if (!c) fails++; }
    static long crc(byte[] b) { CRC32 c = new CRC32(); c.update(b); return c.getValue(); }
    static void le16(ByteArrayOutputStream o, int v) { o.write(v & 255); o.write((v >>> 8) & 255); }
    static void le32(ByteArrayOutputStream o, long v) { le16(o, (int) (v & 0xffff)); le16(o, (int) ((v >>> 16) & 0xffff)); }
    /** A local header as the page writes it: STORED, flag 0x0808 (UTF-8, data descriptor), CRC and sizes 0. */
    static byte[] local(String name) { byte[] n = name.getBytes(StandardCharsets.UTF_8); ByteArrayOutputStream o = new ByteArrayOutputStream(); le32(o, 0x04034b50L); le16(o, 20); le16(o, 0x0808); le16(o, 0); le16(o, 0); le16(o, 0x21); le32(o, 0); le32(o, 0); le32(o, 0); le16(o, n.length); le16(o, 0); o.write(n, 0, n.length); return o.toByteArray(); }
    static byte[] descriptor(long crc, long size) { ByteArrayOutputStream o = new ByteArrayOutputStream(); le32(o, 0x08074b50L); le32(o, crc); le32(o, size); le32(o, size); return o.toByteArray(); }
    static byte[] central(String name, long crc, long size, long offset) { byte[] n = name.getBytes(StandardCharsets.UTF_8); ByteArrayOutputStream o = new ByteArrayOutputStream(); le32(o, 0x02014b50L); le16(o, 20); le16(o, 20); le16(o, 0x0808); le16(o, 0); le16(o, 0); le16(o, 0x21); le32(o, crc); le32(o, size); le32(o, size); le16(o, n.length); le16(o, 0); le16(o, 0); le16(o, 0); le16(o, 0); le32(o, 0); le32(o, offset); o.write(n, 0, n.length); return o.toByteArray(); }

    public static void main(String[] a) throws Exception {
        File dir = Files.createTempDirectory("kr-backup").toFile();
        Random rnd = new Random(7);
        byte[] book = new byte[5 * 1024 * 1024 + 123]; rnd.nextBytes(book);
        File bookFile = new File(dir, "linked book.epub"); Files.write(bookFile.toPath(), book);
        byte[] manifest = "{\"app\":\"KurokawaReader\",\"version\":2}".getBytes(StandardCharsets.UTF_8);

        // ---- the own folder: written as a hidden part, renamed when whole
        File own = new File(dir, "Backups"); own.mkdirs();
        File done = KrBackupSink.freeFile(own, "KurokawaReader-full-backup-20261129-101500.zip"), part = KrBackupSink.partOf(done);
        KrBackupSink s = new KrBackupSink(new java.io.BufferedOutputStream(new FileOutputStream(part), 1 << 20), KrBackupSink.fileFinish(part, done));
        long at = 0; java.util.List<byte[]> cds = new java.util.ArrayList<>();
        // the page's part (the manifest, its CRC known: no descriptor needed, but written the page's way)
        byte[] h1 = local("kurokawa-backup.json"); s.write(h1); s.write(manifest); s.write(descriptor(crc(manifest), manifest.length));
        cds.add(central("kurokawa-backup.json", crc(manifest), manifest.length, at)); at += h1.length + manifest.length + 16;
        ok("1: a part file while it is written, no backup under its name yet", part.exists() && !done.exists() && part.getName().startsWith("."));
        // the linked book, copied by the phone after its header
        String bookPath = "books/b1/linked book.epub"; byte[] h2 = local(bookPath);
        long t0 = System.nanoTime(); long[] got; try (FileInputStream in = new FileInputStream(bookFile)) { got = s.copy(h2, in); } double sec = (System.nanoTime() - t0) / 1e9;
        ok("2: the copy counts the book's size and CRC-32 (" + got[0] + " bytes)", got[0] == book.length && got[1] == crc(book));
        s.write(descriptor(got[1], got[0])); cds.add(central(bookPath, got[1], got[0], at)); at += h2.length + got[0] + 16;
        long cdAt = at; long cdSize = 0; for (byte[] c : cds) { s.write(c); cdSize += c.length; }
        ByteArrayOutputStream e = new ByteArrayOutputStream(); le32(e, 0x06054b50L); le16(e, 0); le16(e, 0); le16(e, cds.size()); le16(e, cds.size()); le32(e, cdSize); le32(e, cdAt); le16(e, 0); s.write(e.toByteArray());
        s.close();
        ok("3: closed: the part renamed to the backup's name, no part left", done.exists() && !part.exists() && done.length() == s.written());
        try (ZipFile z = new ZipFile(done)) {
            ZipEntry m = z.getEntry("kurokawa-backup.json"), b = z.getEntry(bookPath);
            byte[] mb = z.getInputStream(m).readAllBytes(), bb = z.getInputStream(b).readAllBytes();
            ok("4: java.util.zip.ZipFile opens it: the manifest and the copied book, byte for byte", java.util.Arrays.equals(mb, manifest) && java.util.Arrays.equals(bb, book) && b.getCrc() == crc(book));
        }
        System.out.printf("     the copy: %.1f MB in %.3f s (%.0f MB/s)%n", book.length / 1048576.0, sec, book.length / 1048576.0 / Math.max(sec, 1e-6));

        // ---- nothing written over; stopped: nothing left
        File again = KrBackupSink.freeFile(own, done.getName());
        ok("5: a second backup of the same name gets «-2», the first kept", again.getName().equals("KurokawaReader-full-backup-20261129-101500-2.zip") && KrBackupSink.isBackupName(again.getName()));
        File part2 = KrBackupSink.partOf(again); KrBackupSink s2 = new KrBackupSink(new FileOutputStream(part2), KrBackupSink.fileFinish(part2, again));
        s2.write(new byte[1 << 20]); s2.abort();
        ok("6: stopped mid-way: neither the part nor a backup left", !part2.exists() && !again.exists());
        boolean refused = false; try { s2.write(new byte[1]); } catch (java.io.IOException x) { refused = true; }
        ok("7: a stopped backup takes no more bytes", refused);
        // a copy of a file that cannot be opened is the plugin's (it answers copied:false before writing); a failing
        // stream half-way is aborted by the page: shown here as an abort after a copy
        File part3 = KrBackupSink.partOf(KrBackupSink.freeFile(own, "KurokawaReader-backup-20261129-101501.json")); File done3 = new File(own, "KurokawaReader-backup-20261129-101501.json");
        KrBackupSink s3 = new KrBackupSink(new FileOutputStream(part3), KrBackupSink.fileFinish(part3, done3));
        try (FileInputStream in = new FileInputStream(bookFile)) { s3.copy(local("x"), in); } s3.abort();
        ok("8: stopped after a book was copied: nothing left", !part3.exists() && !done3.exists());
        // the commit never writes over a file that appeared meanwhile
        File done4 = new File(own, "KurokawaReader-backup-20261129-101502.json"); File part4 = KrBackupSink.partOf(done4);
        KrBackupSink s4 = new KrBackupSink(new FileOutputStream(part4), KrBackupSink.fileFinish(part4, done4)); s4.write("{}".getBytes(StandardCharsets.UTF_8));
        Files.write(done4.toPath(), "theirs".getBytes(StandardCharsets.UTF_8));
        boolean threw = false; try { s4.close(); } catch (java.io.IOException x) { threw = true; }
        ok("9: a file that took the name meanwhile is not written over (the part dropped)", threw && new String(Files.readAllBytes(done4.toPath()), StandardCharsets.UTF_8).equals("theirs") && !part4.exists());

        // ---- names
        ok("10: the backups' names are told from other files", KrBackupSink.isBackupName("KurokawaReader-auto-20261129-0930.json") && KrBackupSink.isBackupName("KurokawaReader-auto-full-20261129-093000.zip") && KrBackupSink.isBackupName("KurokawaReader-backup-20261129-093000 (1).json")
            && !KrBackupSink.isBackupName("holiday.zip") && !KrBackupSink.isBackupName(".KurokawaReader-backup-20261129-093000.json.part") && !KrBackupSink.isBackupName("KurokawaReader-backup-20261129-093000.json/../x"));
        ok("11: a name with a folder in it is refused", !KrBackupSink.nameOk("../x.zip") && !KrBackupSink.nameOk("a/b.zip") && KrBackupSink.nameOk("KurokawaReader-full-backup-20261129-101500.zip"));

        // ---- reads by range
        try (FileInputStream in = new FileInputStream(done)) {
            byte[] tail = KrBackupSink.readRange(in, done.length() - 22, 64);
            byte[] mid = KrBackupSink.readRange(in, h1.length, manifest.length);
            ok("12: a range read: the end record (cut at the file's end) and a part in the middle", tail.length == 22 && (tail[0] & 255) == 0x50 && (tail[1] & 255) == 0x4b && (tail[2] & 255) == 5 && java.util.Arrays.equals(mid, manifest) && KrBackupSink.readRange(in, done.length() + 5, 10).length == 0);
        }
        for (File f : own.listFiles()) f.delete(); own.delete(); bookFile.delete(); dir.delete();
        System.out.println(fails == 0 ? "all passed" : fails + " FAILED");
        System.exit(fails == 0 ? 0 : 1);
    }
}
