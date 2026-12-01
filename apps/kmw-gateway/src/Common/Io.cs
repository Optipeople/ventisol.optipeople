using System.IO;
using System.Text;

namespace OptipeopleKmw
{
    static class Io
    {
        public static readonly Encoding Utf8 = new UTF8Encoding(false);

        /// <summary>Opens a file for reading without blocking writers, renames or rotation by the owning program.</summary>
        public static FileStream OpenShared(string path)
        {
            return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }

        /// <summary>Replaces a file in one step so a reader never sees a half-written file.</summary>
        public static void WriteAtomic(string path, string content)
        {
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, content, Utf8);
            if (File.Exists(path)) File.Replace(tmp, path, null);
            else File.Move(tmp, path);
        }
    }
}
