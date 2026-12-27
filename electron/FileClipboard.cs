// Build with the Windows .NET Framework compiler. This STA process owns one
// delayed-rendering clipboard offer. Only Read() fetches remote file bytes.
using System;
using System.IO;
using System.Text;
using System.Collections.Specialized;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Windows.Forms;
using IDataObject = System.Runtime.InteropServices.ComTypes.IDataObject;

internal static class FileClipboard {
    [DllImport("ole32.dll")] static extern int OleSetClipboard(IDataObject obj);
    [DllImport("ole32.dll")] static extern int OleIsCurrentClipboard(IDataObject obj);
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(int format);
    internal static readonly int Marker = DataFormats.GetFormat("SSH AI Remote Files").Id;
    internal static string Cache;
    static string Decode(string s) { return Encoding.UTF8.GetString(Convert.FromBase64String(s)); }
    static string Encode(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s)); }

    [STAThread]
    static int Main(string[] args) {
        try {
            Application.OleRequired();
            if (args[0] == "read") {
                if (IsClipboardFormatAvailable(Marker)) Console.WriteLine("remote");
                else if (IsClipboardFormatAvailable(DataFormats.GetFormat(DataFormats.FileDrop).Id)) {
                    foreach (string file in Clipboard.GetFileDropList()) Console.WriteLine(Encode(file));
                }
                return 0;
            }
            int count = int.Parse(Console.ReadLine());
            var names = new string[count];
            var sizes = new long[count];
            for (int i = 0; i < count; ++i) {
                var parts = Console.ReadLine().Split(' ');
                names[i] = Decode(parts[0]);
                sizes[i] = long.Parse(parts[1]);
            }
            if (args[0] == "local") {
                var paths = new StringCollection();
                paths.AddRange(names);
                Clipboard.SetFileDropList(paths);
                return 0;
            }
            if (args[0] == "remote") Cache = args[2];
            var offer = new RemoteFiles(names, sizes);
            if (args[0] == "test") {
                Cache = args[1];
                offer.Test();
                return 0;
            }
            Marshal.ThrowExceptionForHR(OleSetClipboard(offer));
            Console.WriteLine("ready");
            using (var timer = new Timer { Interval = 400 }) {
                timer.Tick += delegate {
                    if (OleIsCurrentClipboard(offer) != 0 || !ParentAlive(args[1])) Application.ExitThread();
                };
                timer.Start();
                Application.Run();
            }
            if (OleIsCurrentClipboard(offer) == 0) OleSetClipboard(null);
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    static bool ParentAlive(string id) {
        try { using (var parent = System.Diagnostics.Process.GetProcessById(int.Parse(id))) return !parent.HasExited; }
        catch (ArgumentException) { return false; }
    }
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RemoteFiles : IDataObject {
    [DllImport("shell32.dll")] static extern int SHCreateStdEnumFmtEtc(int count, FORMATETC[] formats, out IEnumFORMATETC result);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
    [DllImport("ole32.dll")] static extern void ReleaseStgMedium(ref STGMEDIUM data);
    readonly string[] names;
    readonly long[] sizes;
    readonly FORMATETC[] formats;
    static FORMATETC Format(string name, TYMED medium) {
        return new FORMATETC { cfFormat = (short)DataFormats.GetFormat(name).Id,
            dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = -1, tymed = medium };
    }

    public RemoteFiles(string[] names, long[] sizes) {
        this.names = names;
        this.sizes = sizes;
        formats = new [] {
            Format("FileGroupDescriptorW", TYMED.TYMED_HGLOBAL),
            Format("FileContents", TYMED.TYMED_ISTREAM),
            Format("Preferred DropEffect", TYMED.TYMED_HGLOBAL),
            Format("SSH AI Remote Files", TYMED.TYMED_HGLOBAL),
            Format("CanIncludeInClipboardHistory", TYMED.TYMED_HGLOBAL),
            Format("CanUploadToCloudClipboard", TYMED.TYMED_HGLOBAL),
            Format(DataFormats.FileDrop, TYMED.TYMED_HGLOBAL)
        };
    }
    // FILEGROUPDESCRIPTORW: count, then 592-byte FILEDESCRIPTORW records.
    // The desktop and some Explorer builds check CF_HDROP before offering
    // Paste. Supply real paths only when the shell asks for that format.
    string[] staged;
    byte[] DropFiles() {
        if (staged == null) {
            var items = new string[names.Length];
            string root = FileClipboard.Cache;
            Directory.CreateDirectory(root);
            try {
                for (int i = 0; i < items.Length; i++) {
                    var name = names[i];
                    if (name.Length == 0 || name == "." || name == ".." || Path.GetFileName(name) != name ||
                        name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new InvalidDataException();
                    items[i] = Path.Combine(root, name);
                    var input = new RemoteStream(i, sizes[i]);
                    using (var output = new FileStream(items[i], FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                        byte[] buffer = new byte[131072];
                        for (long offset = 0; offset < sizes[i]; offset += buffer.Length) {
                            int length = (int)Math.Min(buffer.Length, sizes[i] - offset);
                            input.Read(buffer, length, IntPtr.Zero);
                            output.Write(buffer, 0, length);
                        }
                    }
                }
                staged = items;
                Console.WriteLine("cache " + Convert.ToBase64String(Encoding.UTF8.GetBytes(root)));
            } catch {
                try { Directory.Delete(root, true); } catch (IOException) {}
                throw;
            }
        }
        // DROPFILES with fWide = TRUE and a double-NUL terminated path list.
        byte[] paths = Encoding.Unicode.GetBytes(String.Join("\0", staged) + "\0\0");
        byte[] block = new byte[20 + paths.Length];
        block[0] = 20;
        block[16] = 1;
        Buffer.BlockCopy(paths, 0, block, 20, paths.Length);
        return block;
    }
    byte[] Descriptors() {
        byte[] bytes = new byte[4 + 592 * names.Length];
        using (var writer = new BinaryWriter(new MemoryStream(bytes))) {
            writer.Write(names.Length);
            for (int i = 0; i < names.Length; i++) {
                int start = 4 + i * 592;
                writer.BaseStream.Position = start;
                writer.Write(0x80004044u); // Unicode, progress UI, size, attributes
                writer.BaseStream.Position = start + 36;
                writer.Write(0x80);
                writer.BaseStream.Position = start + 64;
                writer.Write((uint)(sizes[i] >> 32));
                writer.Write((uint)sizes[i]);
                writer.Write(Encoding.Unicode.GetBytes(names[i]));
            }
        }
        return bytes;
    }
    public int QueryGetData(ref FORMATETC input) {
        foreach (var f in formats) {
            if (f.cfFormat != input.cfFormat) continue;
            if ((input.tymed & f.tymed) == 0) return unchecked((int)0x80040069);
            return 0;
        }
        return unchecked((int)0x80040064);
    }
    public void GetData(ref FORMATETC input, out STGMEDIUM medium) {
        Marshal.ThrowExceptionForHR(QueryGetData(ref input));
        medium = new STGMEDIUM();
        if (input.cfFormat == formats[1].cfFormat) {
            int index = input.lindex;
            if (index == -1 && names.Length == 1) index = 0;
            if (index < 0 || index >= names.Length) throw new COMException("index", unchecked((int)0x80040068));
            var stream = new RemoteStream(index, sizes[index]);
            medium.tymed = TYMED.TYMED_ISTREAM;
            medium.unionmember = Marshal.GetComInterfaceForObject(stream, typeof(IStream));
        } else {
            byte[] bytes = input.cfFormat == formats[0].cfFormat ? Descriptors()
                : input.cfFormat == formats[6].cfFormat ? DropFiles()
                : BitConverter.GetBytes(input.cfFormat == formats[2].cfFormat ? 1 : 0);
            medium.tymed = TYMED.TYMED_HGLOBAL;
            medium.unionmember = GlobalAlloc(0x42, (UIntPtr)bytes.Length);
            var address = GlobalLock(medium.unionmember);
            if (address == IntPtr.Zero) throw new OutOfMemoryException();
            Marshal.Copy(bytes, 0, address, bytes.Length);
            GlobalUnlock(medium.unionmember);
        }
    }
    public IEnumFORMATETC EnumFormatEtc(DATADIR dir) {
        if (dir != DATADIR.DATADIR_GET) throw new NotImplementedException();
        IEnumFORMATETC result;
        Marshal.ThrowExceptionForHR(SHCreateStdEnumFmtEtc(formats.Length, formats, out result));
        return result;
    }
    public int GetCanonicalFormatEtc(ref FORMATETC a, out FORMATETC b) { b = a; b.ptd = IntPtr.Zero; return 0x40130; }
    public void GetDataHere(ref FORMATETC f, ref STGMEDIUM m) { throw new NotImplementedException(); }
    public void SetData(ref FORMATETC f, ref STGMEDIUM m, bool release) { if (release) ReleaseStgMedium(ref m); }
    public int DAdvise(ref FORMATETC f, ADVF flags, IAdviseSink sink, out int c) { c = 0; return unchecked((int)0x80040003); }
    public void DUnadvise(int c) { throw new NotImplementedException(); }
    public int EnumDAdvise(out IEnumSTATDATA e) { e = null; return unchecked((int)0x80040003); }

    public void Test() {
        STGMEDIUM data;
        var entries = EnumFormatEtc(DATADIR.DATADIR_GET);
        var probe = new FORMATETC[1];
        var fetched = new int[1];
        if (entries.Next(1, probe, fetched) != 0 || fetched[0] != 1 || probe[0].cfFormat != formats[0].cfFormat)
            throw new InvalidDataException();
        var format = formats[0];
        GetData(ref format, out data);
        var address = GlobalLock(data.unionmember);
        if (Marshal.ReadInt32(address) != names.Length || Marshal.PtrToStringUni(IntPtr.Add(address, 76)) != names[0])
            throw new InvalidDataException();
        GlobalUnlock(data.unionmember);
        ReleaseStgMedium(ref data);
        format = formats[1];
        format.lindex = 0;
        GetData(ref format, out data);
        var input = (IStream)Marshal.GetObjectForIUnknown(data.unionmember);
        var sample = new byte[4];
        input.Read(sample, 4, IntPtr.Zero);
        Console.WriteLine(Convert.ToBase64String(sample));
        ReleaseStgMedium(ref data);

        format = formats[6];
        GetData(ref format, out data);
        address = GlobalLock(data.unionmember);
        try {
            if (Marshal.ReadInt32(address) != 20 || Marshal.ReadInt32(address, 16) != 1)
                throw new InvalidDataException();
            int offset = 20;
            foreach (string name in names) {
                string file = Marshal.PtrToStringUni(IntPtr.Add(address, offset));
                if (file != Path.Combine(FileClipboard.Cache, name)) throw new InvalidDataException();
                offset += (file.Length + 1) * 2;
            }
            if (Marshal.ReadInt16(address, offset) != 0) throw new InvalidDataException();
        } finally {
            GlobalUnlock(data.unionmember);
        }
        ReleaseStgMedium(ref data);
    }
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RemoteStream : IStream {
    readonly int id;
    readonly long size;
    long position;
    static readonly object gate = new object();
    public RemoteStream(int id, long size) { this.id = id; this.size = size; }
    public void Read(byte[] data, int count, IntPtr read) {
        int total = 0;
        lock (gate) {
            while (total < count && position < size) {
                int request = (int)Math.Min(Math.Min(count - total, 131072), size - position);
                Console.WriteLine("read {0} {1} {2}", id, position, request);
                var line = Console.ReadLine();
                if (String.IsNullOrEmpty(line)) throw new IOException("SSH connection closed");
                var block = Convert.FromBase64String(line);
                if (block.Length == 0 || block.Length > request) throw new IOException("Unexpected SFTP response");
                Buffer.BlockCopy(block, 0, data, total, block.Length);
                position += block.Length;
                total += block.Length;
            }
        }
        if (read != IntPtr.Zero) Marshal.WriteInt32(read, total);
    }
    public void Seek(long offset, int origin, IntPtr result) {
        var pos = checked((origin == 0 ? 0 : origin == 1 ? position : size) + offset);
        if (pos < 0) throw new IOException();
        position = pos;
        if (result != IntPtr.Zero) Marshal.WriteInt64(result, position);
    }
    public void Stat(out System.Runtime.InteropServices.ComTypes.STATSTG stat, int flags) {
        stat = new System.Runtime.InteropServices.ComTypes.STATSTG { type = 2, cbSize = size };
    }
    public void Clone(out IStream stream) { stream = new RemoteStream(id, size) { position = position }; }
    public void CopyTo(IStream target, long count, IntPtr read, IntPtr written) {
        byte[] block = new byte[65536];
        long total = 0;
        while (total < count && position < size) {
            int n = (int)Math.Min(Math.Min(count - total, size - position), block.Length);
            Read(block, n, IntPtr.Zero);
            target.Write(block, n, IntPtr.Zero);
            total += n;
        }
        if (read != IntPtr.Zero) Marshal.WriteInt64(read, total);
        if (written != IntPtr.Zero) Marshal.WriteInt64(written, total);
    }
    public void Commit(int flags) {}
    public void Revert() { throw new NotImplementedException(); }
    public void Write(byte[] b, int n, IntPtr w) { throw new NotImplementedException(); }
    public void SetSize(long n) { throw new NotImplementedException(); }
    public void LockRegion(long a, long b, int c) { throw new NotImplementedException(); }
    public void UnlockRegion(long a, long b, int c) { throw new NotImplementedException(); }
}
