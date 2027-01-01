import json
import os
import re
import subprocess
import sys
import urllib.request

os.environ['no_proxy'] = '127.0.0.1,localhost'
os.environ['NO_PROXY'] = '127.0.0.1,localhost'

def configured_port():
    try:
        with open(os.path.join(os.path.dirname(__file__), 'actions.json'), encoding='utf-8') as f:
            return int(json.load(f).get('port', 8765))
    except Exception:
        return 8765


API = os.environ.get('PUSH_API', 'http://127.0.0.1:%d/api/open' % configured_port())
URL_RE = re.compile(r'https?://[^\s<>"\']+', re.I)


def clipboard_text():
    out = subprocess.check_output(
        ['powershell', '-NoProfile', '-Command', 'Get-Clipboard -Raw'],
        timeout=4,
        stderr=subprocess.DEVNULL,
    )
    return out.decode('utf-8', errors='ignore').strip()


def main():
    raw = sys.argv[1] if len(sys.argv) > 1 else clipboard_text()
    m = URL_RE.search(raw or '')
    target = m.group(0) if m else (raw or '').strip()
    if not target:
        print('没有找到网址：请把攻略链接复制到剪贴板，或作为参数传入')
        return
    if not target.lower().startswith(('http://', 'https://')):
        target = 'https://' + target
    req = urllib.request.Request(
        API,
        data=json.dumps({'url': target}).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(req, timeout=4) as resp:
        print('已推送到 iPad:', target, resp.status)


if __name__ == '__main__':
    main()
