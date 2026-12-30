import base64
import io
import json
import os
import time

from PIL import ImageGrab, Image
import websocket

os.environ['no_proxy'] = '127.0.0.1,localhost'
os.environ['NO_PROXY'] = '127.0.0.1,localhost'

WS_URL = os.environ.get('PUSH_WS_URL', 'ws://127.0.0.1:8765/ws?role=sender')
FPS = float(os.environ.get('PUSH_FPS', '1'))
MAX_WIDTH = int(os.environ.get('PUSH_MAX_WIDTH', '1280'))
QUALITY = int(os.environ.get('PUSH_QUALITY', '62'))
BBOX = os.environ.get('PUSH_BBOX')


def grab_frame():
    bbox = tuple(int(v) for v in BBOX.split(',')) if BBOX else None
    img = ImageGrab.grab(bbox=bbox, all_screens=False)
    w, h = img.size
    if w > MAX_WIDTH:
        h = round(h * MAX_WIDTH / w)
        img = img.resize((MAX_WIDTH, h), Image.Resampling.BILINEAR)
    buf = io.BytesIO()
    img.convert('RGB').save(buf, format='JPEG', quality=QUALITY)
    data = 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')
    return data, img.width, img.height


def main():
    interval = 1.0 / max(0.2, FPS)
    print(f'[push] target={WS_URL} fps={FPS} maxWidth={MAX_WIDTH} quality={QUALITY}', flush=True)
    while True:
        try:
            ws = websocket.create_connection(WS_URL, timeout=5, http_proxy_host=None)
            print('[push] connected', flush=True)
            while True:
                t0 = time.time()
                try:
                    data, w, h = grab_frame()
                    ws.send(json.dumps({
                        'type': 'frame',
                        'data': data,
                        'w': w,
                        'h': h,
                        'title': 'PC 屏幕',
                    }))
                    print(f'[push] frame {w}x{h} {len(data) // 1024}KB', flush=True)
                except Exception as e:
                    print('[push] capture error:', e, flush=True)
                    break
                dt = time.time() - t0
                if dt < interval:
                    time.sleep(interval - dt)
        except Exception as e:
            print('[push] ws error:', e, 'retry in 2s', flush=True)
            time.sleep(2)
        finally:
            try:
                ws.close()
            except Exception:
                pass


if __name__ == '__main__':
    main()
