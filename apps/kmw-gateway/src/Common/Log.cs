using System;
using System.Globalization;
using System.IO;
using System.Text;

namespace OptipeopleKmw
{
    /// <summary>Plain text log in the program's data folder, rotated at 1 MB (one .old file kept).</summary>
    static class Log
    {
        static readonly object Gate = new object();
        static string _path;
        public static bool Echo;

        public static void Init(string path) { _path = path; }

        public static void Write(string msg)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + "  " + msg;
            lock (Gate)
            {
                if (Echo) { try { Console.WriteLine(line); } catch (Exception) { } }
                if (_path == null) return;
                try
                {
                    var fi = new FileInfo(_path);
                    if (fi.Exists && fi.Length > 1024 * 1024)
                    {
                        // Keep exactly one previous log file; both are this program's own files.
                        string old = _path + ".old";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(_path, old);
                    }
                    File.AppendAllText(_path, line + Environment.NewLine, new UTF8Encoding(false));
                }
                catch (Exception) { }
            }
        }
    }
}
