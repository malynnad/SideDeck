import json
import os
import re
import shutil
import subprocess
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, ttk
import urllib.request

ROOT = Path(__file__).resolve().parent
CONFIG_FILE = ROOT / 'actions.json'
HISTORY_FILE = ROOT / 'history.json'
ICONS_DIR = ROOT / 'icons'
SLOTS_COUNT = 6
PORT = 8765
BASE = f'http://127.0.0.1:{PORT}'
URL_RE = re.compile(r'https?://[^\s<>"\']+', re.I)
ICON_EXTS = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'}
os.environ['no_proxy'] = '127.0.0.1,localhost'
os.environ['NO_PROXY'] = '127.0.0.1,localhost'


def load_config():
    try:
        with open(CONFIG_FILE, 'r', encoding='utf-8') as f:
            cfg = json.load(f)
    except Exception:
        cfg = {}
    try:
        p = int(cfg.get('port', 8765))
        if not (1 <= p <= 65535):
            p = 8765
    except Exception:
        p = 8765
    cfg['port'] = p
    global PORT, BASE
    PORT = p
    BASE = f'http://127.0.0.1:{PORT}'
    slots = cfg.get('slots') or []
    while len(slots) < SLOTS_COUNT:
        slots.append({'id': f'slot{len(slots) + 1}', 'label': '', 'command': '', 'args': [], 'icon': ''})
    cfg['slots'] = slots[:SLOTS_COUNT]
    cfg.setdefault('token', '563767')
    return cfg


def save_config(cfg):
    with open(CONFIG_FILE, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


def find_node():
    p = shutil.which('node')
    if p:
        return p
    base = Path.home() / '.workbuddy' / 'binaries' / 'node' / 'versions'
    if base.exists():
        for exe in sorted(base.glob('*/node.exe'), reverse=True):
            return str(exe)
    return 'node'


def http_json(path, token=None, timeout=2.5):
    url = BASE + path
    if token:
        url += ('&' if '?' in url else '?') + 'token=' + token
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def http_post(path, body, timeout=4):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status


def ensure_server(token):
    try:
        http_json('/api/status', token, timeout=1.5)
        return True, 'already running'
    except Exception:
        pass
    env = os.environ.copy()
    env['TOKEN'] = str(token)
    flags = getattr(subprocess, 'DETACHED_PROCESS', 0)
    log = open(ROOT / 'server.log', 'a', encoding='utf-8')
    subprocess.Popen(
        [find_node(), 'server.js'],
        cwd=str(ROOT),
        env=env,
        creationflags=flags,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    for _ in range(25):
        time.sleep(0.2)
        try:
            http_json('/api/status', token, timeout=1)
            return True, 'started'
        except Exception:
            continue
    return False, 'failed to start'


def read_clipboard():
    try:
        out = subprocess.check_output(
            ['powershell', '-NoProfile', '-Command', 'Get-Clipboard -Raw'],
            timeout=4,
            stderr=subprocess.DEVNULL,
        )
        return out.decode('utf-8', errors='ignore').strip()
    except Exception:
        return ''


def write_clipboard(text):
    try:
        subprocess.run(
            ['powershell', '-NoProfile', '-Command', 'Set-Clipboard -Value $args[0]', text],
            timeout=4,
            stderr=subprocess.DEVNULL,
            check=True,
        )
        return True
    except Exception:
        return False


def extract_url(text):
    m = URL_RE.search(text or '')
    return m.group(0) if m else (text or '').strip()


def load_history():
    try:
        with open(HISTORY_FILE, 'r', encoding='utf-8') as f:
            return json.load(f)[:6]
    except Exception:
        return []


def save_history(items):
    try:
        with open(HISTORY_FILE, 'w', encoding='utf-8') as f:
            json.dump(items[:6], f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def prepare_icon(src_path, slot_id):
    """把用户选择的图标归一化保存到 icons/<slot_id>.png（SVG 直接复制），返回图标文件名。"""
    src = Path(src_path)
    if not src.is_file() or src.suffix.lower() not in ICON_EXTS:
        return ''
    ICONS_DIR.mkdir(exist_ok=True)
    for old in ICONS_DIR.glob(slot_id + '.*'):
        old.unlink()
    ext = src.suffix.lower()
    if ext == '.svg':
        dst = ICONS_DIR / (slot_id + '.svg')
        shutil.copy2(src, dst)
        return dst.name
    try:
        from PIL import Image
        with Image.open(src) as im:
            if ext == '.ico':
                frames = []
                idx = 0
                while True:
                    try:
                        im.seek(idx)
                        frames.append(im.copy())
                        idx += 1
                    except EOFError:
                        break
                if frames:
                    im = max(frames, key=lambda x: x.width * x.height)
            im.thumbnail((256, 256))
            if im.mode not in ('RGBA', 'RGB'):
                im = im.convert('RGBA')
            dst = ICONS_DIR / (slot_id + '.png')
            im.save(dst, 'PNG')
            return dst.name
    except Exception:
        pass
    dst = ICONS_DIR / (slot_id + ext)
    shutil.copy2(src, dst)
    return dst.name


def clear_icon(slot_id):
    if not ICONS_DIR.exists():
        return
    for old in ICONS_DIR.glob(slot_id + '.*'):
        old.unlink()


class App:
    def __init__(self, root):
        self.root = root
        self.cfg = load_config()
        self.token = str(self.cfg['token'])
        self.history = load_history()
        self.slot_vars = []
        self.icon_preview_imgs = {}
        self._save_timer = None
        self._building = True
        self.topmost = tk.BooleanVar(value=True)
        self.mode = tk.StringVar(value='auto')

        root.title('iPad 副屏 · 控制台')
        root.geometry('640x720')
        root.minsize(560, 600)
        root.attributes('-topmost', True)

        top = ttk.Frame(root, padding=(12, 10, 12, 6))
        top.pack(fill='x')
        self.dot = tk.Canvas(top, width=12, height=12, highlightthickness=0)
        self.dot.pack(side='left')
        self.dot_id = self.dot.create_oval(2, 2, 10, 10, fill='#ffc857')
        self.status = ttk.Label(top, text='检查服务…')
        self.status.pack(side='left', padx=(6, 0))
        self.viewer_label = ttk.Label(top, text='iPad 未连接', foreground='#8b93a7')
        self.viewer_label.pack(side='right', padx=(0, 10))
        ttk.Checkbutton(top, text='置顶', variable=self.topmost, command=self.toggle_topmost).pack(side='right')

        info = ttk.Frame(root, padding=(12, 0, 12, 8))
        info.pack(fill='x')
        ttk.Label(info, text='iPad 地址：').pack(side='left')
        self.addr_var = tk.StringVar(value='http://...:8765/?token=' + self.token)
        ttk.Entry(info, textvariable=self.addr_var, state='readonly', font=('Consolas', 9)).pack(side='left', fill='x', expand=True)
        ttk.Button(info, text='复制链接', width=9, command=self.copy_addr).pack(side='left', padx=(6, 0))

        nb = ttk.Notebook(root)
        nb.pack(fill='both', expand=True, padx=(12, 12), pady=(0, 10))
        self.nb = nb
        self.page_push = ttk.Frame(nb, padding=12)
        self.page_slots = ttk.Frame(nb, padding=12)
        nb.add(self.page_push, text='链接推送')
        nb.add(self.page_slots, text='程序与图标（6 槽位）')

        self.build_push_page()
        self.build_slots_page()
        self._building = False

        self.ui_call(lambda: self.fill_from_clipboard(silent=True))
        self.poll_status()
        self.poll_timer = threading.Thread(target=self.poll_loop, daemon=True)
        self.poll_timer.start()

    def build_push_page(self):
        ttk.Label(self.page_push, text='攻略网址（可直接粘贴，或点「读剪贴板」）').pack(anchor='w')
        self.url_var = tk.StringVar()
        self.entry = ttk.Entry(self.page_push, textvariable=self.url_var, font=('Microsoft YaHei UI', 10))
        self.entry.pack(fill='x', pady=(5, 8))
        self.entry.bind('<Return>', lambda e: self.push())

        row = ttk.Frame(self.page_push)
        row.pack(fill='x')
        ttk.Button(row, text='读剪贴板', width=11, command=self.fill_from_clipboard).pack(side='left')
        ttk.Button(row, text='推送到 iPad', width=13, command=self.push).pack(side='left', padx=(8, 0))
        ttk.Label(row, text='打开方式:').pack(side='left', padx=(14, 4))
        ttk.Combobox(row, textvariable=self.mode, values=['auto', 'embed', 'full'], width=7, state='readonly').pack(side='left')
        self.mode.set('auto')

        self.push_msg = ttk.Label(self.page_push, text='', foreground='#18965a', padding=(0, 8, 0, 0))
        self.push_msg.pack(fill='x')

        ttk.Separator(self.page_push).pack(fill='x', pady=10)
        ttk.Label(self.page_push, text='最近推送（点一下重推）').pack(anchor='w')
        self.hist_box = ttk.Frame(self.page_push)
        self.hist_box.pack(fill='both', expand=True, pady=(6, 0))
        self.render_history()

        ttk.Label(
            self.page_push,
            text='提示：iPad 副屏页上的 6 个图标在「程序与图标」页配置，保存后自动同步显示。',
            foreground='#8b93a7',
            wraplength=560,
            justify='left',
        ).pack(anchor='w', side='bottom', pady=(10, 0))

    def build_slots_page(self):
        outer = ttk.Frame(self.page_slots)
        outer.pack(fill='both', expand=True)

        canvas = tk.Canvas(outer, highlightthickness=0, bd=0)
        scroll = ttk.Scrollbar(outer, orient='vertical', command=canvas.yview)
        canvas.configure(yscrollcommand=scroll.set)
        wrap = ttk.Frame(canvas, padding=(0, 0, 6, 0))
        canvas.create_window((0, 0), window=wrap, anchor='nw')
        wrap.bind('<Configure>', lambda e: canvas.configure(scrollregion=canvas.bbox('all')))
        canvas.pack(side='left', fill='both', expand=True)
        scroll.pack(side='right', fill='y')
        self.slot_canvas = canvas
        self.root.bind_all('<MouseWheel>', self.on_wheel)

        ttk.Label(
            wrap,
            text='每个槽位可设置名称、本机程序（.exe / .lnk）与图标文件。改动会自动保存并同步到 iPad。',
            foreground='#8b93a7', wraplength=580, justify='left',
        ).pack(anchor='w', pady=(0, 8))

        for i in range(SLOTS_COUNT):
            slot = self.cfg['slots'][i]
            sid = slot.get('id') or f'slot{i + 1}'
            box = ttk.LabelFrame(wrap, text=f' 槽位 {i + 1} ', padding=(8, 6, 8, 8))
            box.pack(fill='x', pady=4)

            line1 = ttk.Frame(box)
            line1.pack(fill='x')
            ttk.Label(line1, text='名称', width=4).pack(side='left')
            name_var = tk.StringVar(value=slot.get('label', ''))
            ttk.Entry(line1, textvariable=name_var, width=14).pack(side='left', padx=(0, 8))

            ttk.Label(line1, text='程序', width=4).pack(side='left')
            cmd_var = tk.StringVar(value=slot.get('command', ''))
            ttk.Entry(line1, textvariable=cmd_var).pack(side='left', fill='x', expand=True, padx=(0, 6))
            ttk.Button(line1, text='浏览…', width=7, command=lambda idx=i: self.choose_program(idx)).pack(side='left')

            line2 = ttk.Frame(box)
            line2.pack(fill='x', pady=(5, 0))
            ttk.Label(line2, text='参数', width=4).pack(side='left')
            args_var = tk.StringVar(value=' '.join(slot.get('args') or []))
            ttk.Entry(line2, textvariable=args_var).pack(side='left', fill='x', expand=True, padx=(0, 8))

            ttk.Label(line2, text='图标', width=4).pack(side='left')
            preview = ttk.Label(line2, text='无', width=3)
            preview.pack(side='left', padx=(0, 4))
            icon_var = tk.StringVar(value=slot.get('icon', ''))
            ttk.Button(line2, text='选择图标…', width=11, command=lambda idx=i: self.choose_icon(idx)).pack(side='left')
            ttk.Button(line2, text='清除', width=5, command=lambda idx=i: self.clear_slot_icon(idx)).pack(side='left', padx=(4, 0))
            self.refresh_icon_preview(preview, icon_var.get())

            for var in (name_var, cmd_var, args_var):
                var.trace_add('write', lambda *a: self.schedule_save())

            self.slot_vars.append({
                'id': sid,
                'name': name_var,
                'command': cmd_var,
                'args': args_var,
                'icon': icon_var,
                'preview': preview,
            })

        bar = ttk.Frame(self.page_slots)
        bar.pack(fill='x', pady=(8, 0))
        ttk.Button(bar, text='立即同步', width=12, command=lambda: self.save_slots(auto=False)).pack(side='left')
        self.slot_msg = ttk.Label(bar, text='', foreground='#18965a')
        self.slot_msg.pack(side='left', padx=(10, 0))

    def on_wheel(self, event):
        try:
            if self.nb.index(self.nb.select()) != 1:
                return
            self.slot_canvas.yview_scroll(int(-1 * (event.delta / 120)), 'units')
        except Exception:
            pass

    def schedule_save(self):
        if self._building:
            return
        if self._save_timer:
            try:
                self.root.after_cancel(self._save_timer)
            except Exception:
                pass
        self._save_timer = self.root.after(350, lambda: self.save_slots(auto=True))

    def refresh_icon_preview(self, label, filename):
        if not filename:
            label.config(image='', text='无')
            return
        p = ICONS_DIR / filename
        if not p.is_file():
            label.config(image='', text='无')
            return
        try:
            img = tk.PhotoImage(file=str(p))
            img = img.subsample(max(1, img.width() // 32), max(1, img.height() // 32))
            self.icon_preview_imgs[filename] = img
            label.config(image=img, text='')
        except Exception:
            label.config(image='', text='?')

    def choose_program(self, idx):
        path = filedialog.askopenfilename(
            parent=self.root,
            title='选择要打开的程序或快捷方式',
            filetypes=[('程序与快捷方式', '*.exe *.lnk *.bat *.cmd'), ('所有文件', '*.*')],
        )
        if path:
            self.slot_vars[idx]['command'].set(path)
            if not self.slot_vars[idx]['name'].get().strip():
                self.slot_vars[idx]['name'].set(Path(path).stem)
            self.schedule_save()

    def choose_icon(self, idx):
        path = filedialog.askopenfilename(
            parent=self.root,
            title='选择图标文件（PNG / JPG / ICO / SVG / WebP）',
            filetypes=[('图标文件', '*.png *.jpg *.jpeg *.gif *.webp *.svg *.ico'), ('所有文件', '*.*')],
        )
        if not path:
            return
        sid = self.slot_vars[idx]['id']
        name = prepare_icon(path, sid)
        if name:
            self.slot_vars[idx]['icon'].set(name)
            self.refresh_icon_preview(self.slot_vars[idx]['preview'], name)
            self.schedule_save()
        else:
            self.slot_msg.config(text='图标格式不支持或文件无法读取', foreground='#d64545')

    def clear_slot_icon(self, idx):
        sid = self.slot_vars[idx]['id']
        clear_icon(sid)
        self.slot_vars[idx]['icon'].set('')
        self.refresh_icon_preview(self.slot_vars[idx]['preview'], '')
        self.schedule_save()

    def save_slots(self, auto=False):
        slots = []
        for v in self.slot_vars:
            args = [a for a in v['args'].get().split() if a]
            slots.append({
                'id': v['id'],
                'label': v['name'].get().strip(),
                'command': v['command'].get().strip(),
                'args': args,
                'icon': v['icon'].get().strip(),
            })
        self.cfg['slots'] = slots
        try:
            save_config(self.cfg)
            ts = time.strftime('%H:%M:%S')
            text = ('已自动同步到 iPad · ' if auto else '已保存并同步到 iPad · ') + ts
            if hasattr(self, 'slot_msg'):
                self.slot_msg.config(text=text, foreground='#18965a')
        except Exception as e:
            if hasattr(self, 'slot_msg'):
                self.slot_msg.config(text='保存失败：' + str(e), foreground='#d64545')

    def toggle_topmost(self):
        self.root.attributes('-topmost', self.topmost.get())

    def ui_call(self, fn):
        try:
            self.root.after(0, fn)
        except RuntimeError:
            pass

    def set_status(self, ok, text, viewers=None):
        self.dot.itemconfig(self.dot_id, fill='#4fd18b' if ok else '#ff5f5f')
        self.status.config(text=text)
        if viewers is not None:
            self.viewer_label.config(
                text=f'iPad 已连接 {viewers} 台' if viewers else '等待 iPad 连接',
                foreground='#18965a' if viewers else '#8b93a7',
            )

    def poll_status(self):
        try:
            st = http_json('/api/status', self.token, timeout=1.5)
            ip = st.get('ip') or '127.0.0.1'
            self.addr_var.set(f'http://{ip}:{PORT}/?token={self.token}')
            self.ui_call(lambda: self.set_status(True, '服务已就绪', st.get('viewerCount', 0)))
        except Exception:
            self.ui_call(lambda: self.set_status(False, '服务未启动', 0))

    def poll_loop(self):
        while True:
            time.sleep(1.5)
            self.poll_status()

    def copy_addr(self):
        if write_clipboard(self.addr_var.get()):
            self.push_msg.config(text='iPad 地址与配对码已复制', foreground='#18965a')

    def fill_from_clipboard(self, silent=False):
        url = extract_url(read_clipboard())
        if url:
            self.url_var.set(url)
            if not silent:
                self.push_msg.config(text='已从剪贴板读取网址', foreground='#18965a')
        elif not silent:
            self.push_msg.config(text='剪贴板里没有网址，请手动粘贴', foreground='#d64545')

    def push(self):
        url = extract_url(self.url_var.get())
        if not url:
            self.push_msg.config(text='请先输入或粘贴网址', foreground='#d64545')
            return
        if not url.lower().startswith(('http://', 'https://')):
            url = 'https://' + url
        self.url_var.set(url)
        body = {'url': url, 'mode': self.mode.get()}

        def work():
            err = ''
            try:
                ok = http_post('/api/open', body) == 200
            except Exception as e:
                ok = False
                err = str(e)
            if ok:
                self.history = [u for u in self.history if u != url][:5]
                self.history.insert(0, url)
                save_history(self.history)
                self.ui_call(lambda: (
                    self.set_status(True, '服务已就绪'),
                    self.push_msg.config(text='已推送到 iPad：' + url, foreground='#18965a'),
                    self.render_history(),
                ))
            else:
                self.ui_call(lambda: self.set_status(False, '服务未启动'))
                self.ui_call(lambda: self.push_msg.config(text='推送失败：' + err, foreground='#d64545'))

        threading.Thread(target=work, daemon=True).start()

    def render_history(self):
        for w in self.hist_box.winfo_children():
            w.destroy()
        for u in self.history:
            label = u if len(u) <= 62 else u[:59] + '...'
            tk.Button(
                self.hist_box, text=label, anchor='w',
                relief='flat', bg='#f3f4f6', activebackground='#e5e9f0',
                font=('Microsoft YaHei UI', 9), cursor='hand2',
                command=lambda target=u: (self.url_var.set(target), self.push()),
            ).pack(fill='x', pady=1)


def main():
    cfg = load_config()
    ok, how = ensure_server(cfg['token'])
    if not ok:
        print('服务启动失败，请检查 node 与 8765 端口')
    else:
        print('服务已就绪（' + how + '），配对码：' + str(cfg['token']))
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == '__main__':
    main()
