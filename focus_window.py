import ctypes
import sys
import time
from ctypes import wintypes

pid = int(sys.argv[1])
user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
found = []


def cb(hwnd, _):
    p = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
    if p.value == pid and user32.IsWindowVisible(hwnd):
        if user32.GetWindowTextLengthW(hwnd) > 0:
            found.append(hwnd)
    return True


# 程序窗口可能稍晚才创建，短暂重试
for _ in range(6):
    found.clear()
    user32.EnumWindows(EnumWindowsProc(cb), 0)
    if found:
        break
    time.sleep(0.12)

if found:
    hwnd = found[0]
    user32.ShowWindow(hwnd, 9)  # SW_RESTORE

    fg = user32.GetForegroundWindow()
    fg_tid_d = wintypes.DWORD()
    fg_tid = user32.GetWindowThreadProcessId(fg, ctypes.byref(fg_tid_d))
    cur_tid = kernel32.GetCurrentThreadId()
    attached = False
    if fg_tid and fg_tid != cur_tid:
        attached = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))

    user32.keybd_event(0x12, 0, 0, 0)  # Alt down，绕过前台锁
    # 临时置顶再取消，压过加速器等常驻置顶窗口
    flags = 0x0001 | 0x0002  # NOSIZE | NOMOVE
    user32.SetWindowPos(hwnd, -1, 0, 0, 0, 0, flags)  # HWND_TOPMOST
    user32.SetWindowPos(hwnd, -2, 0, 0, 0, 0, flags)  # HWND_NOTOPMOST
    user32.SetForegroundWindow(hwnd)
    user32.BringWindowToTop(hwnd)
    user32.keybd_event(0x12, 0, 2, 0)  # Alt up

    if attached:
        user32.AttachThreadInput(cur_tid, fg_tid, False)
