using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace GpuSentinel
{
    // WScript.Shell can replace Chinese paths with '?' on non-Chinese Windows.
    // Use the Unicode Shell interface. Method order follows IShellLinkW in shobjidl_core.h.
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr data, uint flags);
        void GetIDList(out IntPtr id);
        void SetIDList(IntPtr id);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int size);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short key);
        void SetHotkey(short key);
        void GetShowCmd(out int cmd);
        void SetShowCmd(int cmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    public static class WindowsShortcut
    {
        static IShellLinkW NewLink()
        {
            var clsid = new Guid("00021401-0000-0000-C000-000000000046");
            return (IShellLinkW)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
        }

        public static bool Matches(string file, string target, string args, string directory)
        {
            var link = NewLink();
            try
            {
                ((IPersistFile)link).Load(file, 0);
                var path = new StringBuilder(32768);
                var work = new StringBuilder(32768);
                var arguments = new StringBuilder(32768);
                link.GetPath(path, path.Capacity, IntPtr.Zero, 0);
                link.GetWorkingDirectory(work, work.Capacity);
                link.GetArguments(arguments, arguments.Capacity);
                return String.Equals(path.ToString(), target, StringComparison.OrdinalIgnoreCase)
                    && String.Equals(work.ToString(), directory, StringComparison.OrdinalIgnoreCase)
                    && arguments.ToString() == args;
            }
            finally { Marshal.ReleaseComObject(link); }
        }

        public static void Create(string file, string target, string args, string directory,
                                  string description, string icon, int iconIndex)
        {
            var link = NewLink();
            var temp = Path.Combine(Path.GetDirectoryName(file), Guid.NewGuid().ToString("N") + ".lnk");
            try
            {
                link.SetPath(target);
                link.SetArguments(args);
                link.SetWorkingDirectory(directory);
                link.SetShowCmd(7);
                link.SetDescription(description);
                link.SetIconLocation(icon, iconIndex);
                ((IPersistFile)link).Save(temp, true);
                File.Move(temp, file); // Never overwrite a shortcut created since the preflight.
            }
            finally
            {
                Marshal.ReleaseComObject(link);
                if (File.Exists(temp)) File.Delete(temp);
            }
        }
    }
}
