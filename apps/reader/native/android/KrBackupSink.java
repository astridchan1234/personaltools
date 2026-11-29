package app.kurokawa.reader;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.regex.Pattern;
import java.util.zip.CRC32;

/**
 * One backup being written (src/backupzip.ts makes the ZIP; this writes it where it goes): the page's bytes appended in
 * bounded pieces, and a book the phone keeps as a file copied straight into it — the entry's header, then the file's
 * bytes with their CRC-32 counted on the way (java.util.zip.CRC32: native speed), never through the page. Closed, the
 * file is made the backup (`Finish.commit`: a part file renamed); stopped, it is taken away (`Finish.discard`), so no
 * half archive is ever left under a backup's name.
 *
 * Plain Java (java.io, java.util), so it is tested on its own (tests/native/backup/Run.java). The plugin gives it the
 * stream it writes to (a file of the app's own folder, a document of the folder the reader picked) and what to do at
 * the end.
 */
final class KrBackupSink {
    interface Finish { void commit() throws IOException; void discard(); }

    /** The names the app's backups have (the page's list shows these only, and only these may be deleted). */
    static final Pattern NAME = Pattern.compile("^KurokawaReader-(backup|full-backup|auto|auto-full)-\\d{8}-\\d{4,6}( \\(\\d+\\)|-\\d+)?\\.(json|zip)$", Pattern.CASE_INSENSITIVE);
    static boolean isBackupName(String n) { return n != null && NAME.matcher(n).matches(); }
    /** One file name, no folder in it, nothing a file system refuses. */
    static boolean nameOk(String n) {
        if (n == null || n.isEmpty() || n.length() > 200 || n.equals(".") || n.equals("..") || n.startsWith(" ") || n.endsWith(" ") || n.endsWith(".")) return false;
        for (int i = 0; i < n.length(); i++) { char c = n.charAt(i); if (c < 0x20 || c == 0x7f || "\\/:*?\"<>|".indexOf(c) >= 0) return false; }
        return true;
    }
    /** `name` in `dir` where it is free, else «stem-2.ext», «stem-3.ext»… (nothing is ever written over). */
    static File freeFile(File dir, String name) {
        File f = new File(dir, name); if (!f.exists() && !partOf(f).exists()) return f;
        int dot = name.lastIndexOf('.'); String stem = dot > 0 ? name.substring(0, dot) : name, ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 2; ; i++) { f = new File(dir, stem + "-" + i + ext); if (!f.exists() && !partOf(f).exists()) return f; }
    }
    /** Where a file of the app's own folder is written until it is whole: «.name.part» beside it (hidden, and not a backup's name). */
    static File partOf(File f) { return new File(f.getParentFile(), "." + f.getName() + ".part"); }
    /** A Finish for a file: the part renamed to the file; stopped, the part deleted. */
    static Finish fileFinish(final File part, final File done) {
        return new Finish() {
            public void commit() throws IOException { if (done.exists() || !part.renameTo(done)) { part.delete(); throw new IOException("cannot keep " + done.getName()); } }
            public void discard() { part.delete(); }
        };
    }

    private final OutputStream out; private final Finish finish; private long written; private boolean ended;
    KrBackupSink(OutputStream out, Finish finish) { this.out = out; this.finish = finish; }

    long written() { return written; }

    synchronized void write(byte[] b) throws IOException { if (ended) throw new IOException("closed"); out.write(b); written += b.length; }

    /** `head` (the entry's header), then every byte of `in`: → { size, crc } of `in`'s bytes. */
    synchronized long[] copy(byte[] head, InputStream in) throws IOException {
        if (ended) throw new IOException("closed");
        if (head != null && head.length > 0) write(head);
        CRC32 crc = new CRC32(); byte[] buf = new byte[1 << 20]; long size = 0;
        for (int n; (n = in.read(buf)) > 0; ) { crc.update(buf, 0, n); out.write(buf, 0, n); size += n; }
        written += size;
        return new long[] { size, crc.getValue() };
    }

    synchronized void close() throws IOException {
        if (ended) return; ended = true;
        try { out.flush(); out.close(); } catch (IOException e) { finish.discard(); throw e; }
        finish.commit();
    }

    /** Stopped: the stream shut and what was written taken away. */
    synchronized void abort() {
        if (ended) return; ended = true;
        try { out.close(); } catch (IOException ignored) { }
        finish.discard();
    }

    /** Reads `length` bytes at `offset` (fewer at the end of the file): a backup read by ranges, never whole. */
    static byte[] readRange(java.io.FileInputStream in, long offset, int length) throws IOException {
        java.nio.channels.FileChannel ch = in.getChannel();
        long size = ch.size(); if (offset >= size) return new byte[0];
        int n = (int) Math.min(length, size - offset);
        java.nio.ByteBuffer bb = java.nio.ByteBuffer.allocate(n);
        long at = offset; while (bb.hasRemaining()) { int r = ch.read(bb, at); if (r < 0) break; at += r; }
        return bb.position() == n ? bb.array() : java.util.Arrays.copyOf(bb.array(), bb.position());
    }
}
