using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;

namespace IpadSecondScreen
{
    public partial class App : Application
    {
        protected override void OnStartup(StartupEventArgs e)
        {
            base.OnStartup(e);
            if (e.Args != null && e.Args.Length >= 2 && e.Args[0] == "--focus")
            {
                int pid;
                if (int.TryParse(e.Args[1], out pid))
                    Win32Focus.Focus(pid);
                Shutdown();
                return;
            }
            var win = new MainWindow();
            MainWindow = win;
            win.Show();
        }
    }

    internal static class Win32Focus
    {
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

        public static void Focus(int pid)
        {
            for (int attempt = 0; attempt < 6; attempt++)
            {
                var found = new List<IntPtr>();
                EnumWindows(delegate(IntPtr hwnd, IntPtr _)
                {
                    uint p;
                    GetWindowThreadProcessId(hwnd, out p);
                    if (p == (uint)pid && IsWindowVisible(hwnd) && GetWindowTextLength(hwnd) > 0)
                        found.Add(hwnd);
                    return true;
                }, IntPtr.Zero);

                if (found.Count > 0)
                {
                    IntPtr hwnd = found[0];
                    ShowWindow(hwnd, 9); // SW_RESTORE

                    IntPtr fg = GetForegroundWindow();
                    uint dummy;
                    uint fgTid = GetWindowThreadProcessId(fg, out dummy);
                    uint curTid = GetCurrentThreadId();
                    bool attached = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);

                    keybd_event(0x12, 0, 0, UIntPtr.Zero); // Alt down
                    const uint flags = 0x0001 | 0x0002; // NOSIZE | NOMOVE
                    SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, flags); // HWND_TOPMOST
                    SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, flags); // HWND_NOTOPMOST
                    SetForegroundWindow(hwnd);
                    BringWindowToTop(hwnd);
                    keybd_event(0x12, 0, 2, UIntPtr.Zero); // Alt up

                    if (attached) AttachThreadInput(curTid, fgTid, false);
                    return;
                }
                Thread.Sleep(120);
            }
        }
    }
}
