"""Capture and audit the real loopback console using a private offscreen Chromium profile."""
import argparse
from contextlib import contextmanager
import json
import os
import tempfile
import threading
import time
from pathlib import Path

from nekogravity.config import MODELS, model_display_name
from nekogravity.server.daemon import Daemon
from nekogravity.server.selftest import isolated

SIZES = [(1280, 800, "cream"), (480, 800, "night"), (390, 844, "night")]


@contextmanager
def console_browser(server):
    # The offscreen QPA uses software compositing. Confine the renderer to this
    # disposable loopback origin and an in-memory profile, with no external traffic.
    os.environ.update(QT_QPA_PLATFORM="offscreen", QT_SCALE_FACTOR="1",
                      QTWEBENGINE_CHROMIUM_FLAGS="--single-process --disable-gpu --no-proxy-server --disable-background-networking --disable-component-update")
    from PySide6.QtCore import QEventLoop, QTimer, QUrl
    from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile, QWebEngineUrlRequestInterceptor
    from PySide6.QtWebEngineWidgets import QWebEngineView
    from PySide6.QtWidgets import QApplication
    from nekogravity.ui.fonts import ensure_fonts

    app = QApplication.instance() or QApplication(["NekoGravity"])
    ensure_fonts()

    def pause(ms):
        loop = QEventLoop()
        QTimer.singleShot(ms, loop.quit)
        loop.exec()

    def js(script):
        results = []
        page.runJavaScript(script, 0, lambda result: results.append(result))
        end = time.monotonic()+5
        while not results:
            if time.monotonic() > end:
                raise TimeoutError("renderer unavailable")
            pause(10)
        return results[0]

    def wait(condition):
        deadline = time.monotonic()+10
        while not js("Boolean("+condition+")"):
            if time.monotonic() >= deadline:
                raise TimeoutError("console not ready: "+condition)
            pause(40)

    def load(width, height, theme):
        server.api.dispatch("POST", "settings", {"theme": theme})
        view.resize(width, height)
        view.show()
        url = f"http://127.0.0.1:{server.server_port}/?viewport={width}#{server.ticket()}"
        view.load(QUrl(url))
        pause(120)
        wait(f"document.documentElement.dataset.theme==='{theme}' && "
             "document.querySelector('#mascot img')?.naturalWidth && !location.hash")
        pause(550)

    def audit_interactions(width):
        # Exercise actual frame changes and wait for PNG decoding, not just DOM replacement.
        motions = dict(idle="发呆", walk="散步", happy="开心", curious="好奇", sleep="小憩",
                       work="守望", eat="啊呜", drag="拎起", peek="探头")
        for motion, label in motions.items():
            js(f"showMotion('{motion}', 3)")
            wait(f"document.querySelector('#mascot img').dataset.motion==='{motion}' && "
                 f"document.querySelector('#mascot img').src.includes('/{motion}/') && "
                 f"document.querySelector('#mood').innerText.endsWith('{label}')")
        clearances = []
        for i, section in enumerate(("overview", "personas", "memories", "vault", "skins", "game")):
            js(f"document.querySelectorAll('nav button')[{i}].click()")
            wait(f"!document.getElementById('{section}').hidden && !document.querySelectorAll('nav button')[{i}].disabled")
            wait("document.querySelector('.page:not([hidden])').getAnimations().every(a=>a.playState==='finished')")
            if width <= 930:
                if js("document.querySelector('main').scrollTop") != 0:
                    raise RuntimeError(f"{width} {section}: did not reset scroll")
                js("document.querySelector('main').scrollTop=document.querySelector('main').scrollHeight")
            else:
                js("window.scrollTo(0,document.documentElement.scrollHeight)")
            pause(60)
            result = json.loads(js("""JSON.stringify((()=>{
              const page=document.querySelector('.page:not([hidden])');
              const main=document.querySelector('main'), header=document.querySelector('header').getBoundingClientRect();
              const edge=document.querySelector('aside').getBoundingClientRect().top;
              const rect=main.getBoundingClientRect(), card=page.getBoundingClientRect();
              const mask=getComputedStyle(document.querySelector('.workspace'),'::after');
              return {
                overflow:Math.max(document.documentElement.scrollWidth-document.documentElement.clientWidth,
                                  main.scrollWidth-main.clientWidth),
                symmetric:Math.abs(card.left-(innerWidth-card.right))<1,
                docked:scrollY===0 && header.top===0 && rect.top>=header.bottom && Math.abs(rect.bottom-edge)<1,
                mask:mask.height==='28px' && mask.pointerEvents==='none' && mask.backgroundImage.includes('linear-gradient'),
                scrolled:Math.abs(main.scrollHeight-main.clientHeight-main.scrollTop)<1,
                clearance:edge-page.getBoundingClientRect().bottom,
                clipped:[...page.querySelectorAll('button,h2,label,small')].some(b=>b.scrollWidth>b.clientWidth+1 && b.clientWidth>0),
                codes:/demo_offline|env_rpc|sidecar_rpc|flash_lite|gemini-/.test(document.body.innerText),
                failed:!document.querySelector('#notice').hidden
              }
            })())"""))
            if width <= 930:
                clearances.append(round(result["clearance"], 1))
            if (result["overflow"] or result["clipped"] or result["codes"] or result["failed"] or
                    width <= 930 and (result["clearance"] < 40 or
                                      not all(result[k] for k in ("symmetric","docked","mask","scrolled")))):
                raise RuntimeError(f"{width} {section}: {result}")
            if section == "skins":
                labels = json.loads(js("""JSON.stringify([...document.querySelectorAll('#controls select:first-of-type option')]
                    .map(n=>n.textContent))"""))
                if labels[:len(MODELS)] != list(map(model_display_name, MODELS)):
                    raise RuntimeError("invalid model labels")
            if section == "game" and not js("document.getElementById('start').disabled"):
                raise RuntimeError("offline game enabled")
        js("document.querySelector('nav button').click()")
        wait("!document.querySelector('#overview').hidden && !document.querySelector('nav button').disabled")
        if not js("""(() => {
              const form=document.getElementById('chat'), button=form.querySelector('button');
              const notice=document.getElementById('notice'), draft=form.elements.text;
              if(button.disabled || !form.classList.contains('offline') ||
                 getComputedStyle(button).backgroundColor===getComputedStyle(document.getElementById('start')).backgroundColor)
                return false;
              button.click();
              return !notice.hidden && notice.innerText.includes('演示态') && draft.value==='';
            })()"""):
            raise RuntimeError(f"{width}: offline send hint failed")
        wait("!document.getElementById('chat').dataset.busy")
        js("document.querySelector('#chat input').value='明天散步';document.querySelector('#chat button').click()")
        wait("!document.getElementById('chat').dataset.busy && document.getElementById('notice').innerText.includes('已保留输入')")
        if js("document.querySelector('#chat input').value") != "明天散步":
            raise RuntimeError(f"{width}: offline draft lost")
        print(f"{width} · 6 pages / 9 poses / offline send & game / model labels OK",
              f"· min bottom clearance {min(clearances)}px" if clearances else "", flush=True)

    class Local(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):
            url = info.requestUrl()
            if url.scheme() != "data" and (url.scheme(), url.host(), url.port()) != ("http", "127.0.0.1", server.server_port):
                info.block(True)

    profile = QWebEngineProfile(app)
    interceptor = Local(profile)
    profile.setUrlRequestInterceptor(interceptor)
    view = QWebEngineView()
    page = QWebEnginePage(profile, view)
    view.setPage(page)
    try:
        yield view, load, js, wait, pause, audit_interactions
    finally:
        view.close()
        view.deleteLater()
        pause(80)
        profile.deleteLater()
        pause(50)


def capture(dest):
    dest = dest.resolve()
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest) as scratch, isolated(scratch), Daemon(0) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            with console_browser(server) as (view, load, js, wait, pause, audit_interactions):
                for width, height, theme in SIZES:
                    load(width, height, theme)
                    wait("document.querySelector('#mascot img').src.endsWith('/idle/f0.png') && "
                         "document.querySelector('#mascot img').complete")
                    pause(55)
                    file = dest/f"console_{theme}_{width}.png"
                    shot = view.grab()
                    if (shot.width(), shot.height()) != (width, height) or not shot.save(str(file)):
                        raise RuntimeError("invalid console screenshot")
                    audit = json.loads(js("""JSON.stringify({
                        width:innerWidth, height:innerHeight, overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
                        scrollbar:innerWidth-document.documentElement.clientWidth,
                        track:getComputedStyle(document.querySelector('main'),'::-webkit-scrollbar').width,
                        left:document.querySelector('.lounge').getBoundingClientRect().left,
                        right:innerWidth-document.querySelector('.lounge').getBoundingClientRect().right,
                        header:document.querySelector('header').getBoundingClientRect().bottom,
                        runtime:document.querySelector('#runtime').getBoundingClientRect().bottom,
                        insight:document.querySelector('.insight').getBoundingClientRect().top,
                        dock:document.querySelector('aside').getBoundingClientRect().top,
                        nav:[...document.querySelectorAll('nav button')].map(b=>b.innerText.trim()),
                        pose:document.querySelector('#mascot img').dataset.motion, label:document.querySelector('#mood').innerText,
                        gap:innerWidth>=1000 ? document.querySelector('.lounge').getBoundingClientRect().bottom-
                            document.querySelector('.insight').getBoundingClientRect().bottom : null,
                        codes:/demo_offline|env_rpc|sidecar_rpc|flash_lite|gemini-/.test(document.body.innerText)
                    })"""))
                    print(file.name, json.dumps(audit, ensure_ascii=False), flush=True)
                    if (audit["overflow"] or audit["codes"] or audit["nav"] != ["小屋", "灵魂", "记忆", "肚兜", "外观", "猜词"] or
                            audit["pose"] != "idle" or "发呆" not in audit["label"] or
                            width <= 930 and (audit["scrollbar"] != 0 or audit["track"] != "4px" or
                                              abs(audit["left"]-audit["right"]) >= 1 or
                                              audit["runtime"] > audit["dock"]-20 or
                                              audit["insight"] < audit["dock"]) or
                            width >= 1000 and abs(audit["gap"]) > 1):
                        raise RuntimeError("layout regression")
                    audit_interactions(width)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    capture(parser.parse_args().directory)
