import os
import time
import threading

import pytest
from PIL import Image
from PySide6.QtCore import QMimeData, QPoint, QPointF, QRect, Qt, QUrl
from PySide6.QtGui import QDragEnterEvent, QDropEvent, QFontMetrics, QFont
from PySide6.QtWidgets import QApplication

from nekogravity.ui.bubble_overlay import BubbleOverlay
from nekogravity.ui.fonts import ensure_fonts
from nekogravity.ui.pet_window import PetWindow
from nekogravity.ui.preview import capture
from nekogravity.ui.screen_capture import capture_metadata
from nekogravity.server.daemon import Daemon
from nekogravity.server.client import call


@pytest.fixture(scope="module")
def app():
    os.environ["QT_QPA_PLATFORM"]="offscreen"
    a=QApplication.instance() or QApplication([])
    ensure_fonts()
    assert QFontMetrics(QFont("Microsoft YaHei UI")).inFont("星")
    yield a


@pytest.fixture
def pet(app):
    p=PetWindow()
    yield p
    p.close()
    app.processEvents()


def test_real_sprite_hit_and_motion(pet):
    assert pet.windowFlags() & Qt.WindowDoesNotAcceptFocus
    assert pet.testAttribute(Qt.WA_TranslucentBackground)
    assert len(pet.sprite.pixmaps)==36 and pet.sprite.skin.anchor_feet==[160,286]
    assert pet.sprite.skin.default_scale==.42
    assert pet.width()==round(320*.42)
    for zoom in (.5,1.,1.3,2.):
        pet.set_scale(zoom)
        assert pet.width()==round(320*.42*zoom)
        assert not pet.alpha_hit(QPoint(0,0))
        assert pet.alpha_hit(pet.rect().center())
        pet.pose("walk",1,False)
        orig=pet.image.copy()
        pet.pose("walk",1,True)
        assert pet.image==orig.flipped(Qt.Horizontal) and pet.image!=orig
    pet.react("happy")
    pet.step()
    assert pet.particles and pet.particles[0][0]=="heart"
    pet.react("eat")
    for _ in range(75):
        pet.step()
    assert pet.index==3 and any(p[0]=="star" for p in pet.particles)
    pet.react("sleep")
    pet.step()
    assert any(p[0]=="z" for p in pet.particles)
    pet.react("peek")
    pet.place()
    assert pet.y()+pet.anchor.y()==pet.physics.y
    pet.physics.drag_to(250,200)
    pet.physics.release(50,780)
    assert any(pet.step() is None and pet.physics.vy<0 for _ in range(120))
    for _ in range(60):
        pet.step()
    assert pet.physics.state=="dizzy"


def test_bubble_clamp_trace_consent(app):
    b=BubbleOverlay()
    b.show()
    app.processEvents()
    b.result(dict(reply_text="<i>测试</i>",demo_mode=True,trace=dict(source_channel="demo_offline")))
    assert "演示态" in b.badge.text() and b.text.textFormat()==Qt.PlainText
    assert b.look.isHidden()
    b.result(dict(reply_text="测试"*200,inner_thought="小剧场",demo_mode=False,
                  trace=dict(source_channel="env_rpc",model_used="flash_lite",latency_ms=6200,
                      memory_ids_used=["a"],memory_summaries=[dict(summary="摘要",cited=True)])))
    assert "6.2s" in b.badge.text() and "轻量闪思" in b.badge.text() and "记忆×1" in b.badge.text()
    assert "flash_lite" not in b.badge.text() and "env_rpc" not in b.trace_text
    assert "AGY 直连" in b.trace_text and b.badge.width() <= 228
    b.badge.click()
    assert "摘要" in b.text.text() and "小剧场" in b.text.text()
    for x,y in ((0,0),(360,600)):
        work=QRect(0,0,480,800)
        b.follow(QRect(x,y,120,120),work)
        assert work.contains(b.geometry())
        assert b.below==(y==0)
    with pytest.raises(PermissionError):
        capture_metadata(enabled=True)
    with pytest.raises(PermissionError):
        capture_metadata(requested=True)
    sent=[]
    b.submitted.connect(lambda *args:sent.append(args))
    b.input.setText("聊天")
    b.input.returnPressed.emit()
    assert sent==[("聊天",False)]
    b.close()


def pump(app,condition):
    deadline=time.monotonic()+5
    while not condition() and time.monotonic()<deadline:
        app.processEvents()
        time.sleep(.01)
    assert condition()


@pytest.mark.parametrize("copy",[False,True])
def test_drop_through_real_daemon(app,tmp_path,copy):
    source=tmp_path/"drop.txt"
    source.write_bytes(b"hello")
    with Daemon(0) as server:
        t=threading.Thread(target=server.serve_forever,daemon=True)
        t.start()
        pet=PetWindow()
        try:
            mime=QMimeData()
            mime.setUrls([QUrl.fromLocalFile(str(source))])
            mods=Qt.ShiftModifier if copy else Qt.NoModifier
            enter=QDragEnterEvent(QPointF(60,70),Qt.CopyAction|Qt.MoveAction,mime,Qt.LeftButton,mods)
            pet.dragEnterEvent(enter)
            assert enter.isAccepted() and pet.motion=="eat" and pet.index==0
            drop=QDropEvent(QPointF(60,70),Qt.CopyAction|Qt.MoveAction,mime,Qt.LeftButton,mods)
            pet.dropEvent(drop)
            assert drop.isAccepted() and drop.dropAction()==Qt.CopyAction
            pump(app,lambda:"演示态" in pet.bubble.badge.text())
            assert len(call("vault")["items"])==1 and source.exists()==copy
            assert pet.bubble.last_id and pet.bubble.undo.isVisible()
            pet.bubble.undo.click()
            pump(app,lambda:"已吐回" in pet.bubble.body)
            assert source.read_bytes()==b"hello" and not call("vault")["items"]
        finally:
            pet.close()
            server.shutdown()
            t.join()


def test_preview_pngs(app,tmp_path):
    paths=capture(tmp_path)
    assert set(paths)=={"pet_on_dark_ide.png","pet_on_light_desktop.png","pet_bubble_live_trace.png",
                        "pet_bubble_demo_mode.png","pet_drag_and_peek.png","pet_drag_and_peek_dark.png",
                        "pet_sparkles_white.png"}
    for name in paths:
        with Image.open(tmp_path/name) as image:
            assert image.size==(920,560) and len(image.getcolors(1<<20))>1000


    # Sample the actual rendered particles away from the sprite on all four poses.
    def contrast_on_white(rgb):
        r,g,b = [v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4 for v in (c/255 for c in rgb)]
        return 1.05/(.05+.2126*r+.7152*g+.0722*b)

    with Image.open(tmp_path/"pet_sparkles_white.png") as image:
        pixels = image.convert("RGB")
        for offset in range(0,720,180):
            for x,y,edge in ((151,246,(196,101,130)),(145,275,(184,123,30)),
                             (201,234,(184,123,30)),(230,248,(184,123,30))):
                sample = [pixels.getpixel((offset+i,j)) for i in range(x-9,x+9) for j in range(y-9,y+9)]
                assert edge in sample and (255,255,255) in sample
                assert sum(contrast_on_white(c)>=3 for c in sample) >= 18
    with Image.open(tmp_path/"pet_drag_and_peek_dark.png") as image:
        panel = image.convert("RGB")
        for y in (106,107,151,456,457):
            assert {panel.getpixel((x,y)) for x in range(555,880)} == {(28,32,51)}


def test_revocation_is_checked_before_grab(pet,app,monkeypatch):
    captures=[]
    def capture(**kw):
        captures.append(kw)
        return dict(width=40,height=20,brightness=50)
    monkeypatch.setattr("nekogravity.ui.pet_window.capture_metadata",capture)
    pet.apply_settings(pet.settings.model_dump()|{"screen_enabled":True})
    pet.client=lambda *_:{"screen_enabled":False}
    pet.bubble.show()
    pet.submit("检查",True)
    pump(app,lambda:"已关闭" in pet.bubble.body)
    assert not captures and pet.bubble.look.isHidden()


def test_painted_controls_and_keyboard(app):
    b = BubbleOverlay()
    try:
        b.show()
        app.processEvents()
        assert 248 <= b.width() <= 268 and b.send.width() == b.send.height() == 28
        assert b.dismiss.width() == b.dismiss.height() == 22
        sent = []
        b.submitted.connect(lambda *args: sent.append(args))
        b.input.setText("  ")
        assert not b.send.isEnabled()
        b.input.setText(" 星光 ")
        assert b.send.isEnabled() and b.send.pulse.isActive()
        assert not b.dots.isVisible()
        b.send.click()
        b.thinking(True)
        b.send.click()
        b.input.returnPressed.emit()
        assert sent == [("星光", False)] and not b.send.isEnabled() and b.dots.isVisible()
        assert not b.send.pulse.isActive()
        b.thinking(False)
        assert b.send.isEnabled() and b.input.text() == " 星光 "
        for model in ("flash_lite","gemini-4-hydrogen-medium","gemini-helium-medium"):
            b.result(dict(reply_text="你好", demo_mode=False, trace=dict(source_channel="sidecar_rpc",
                model_used=model, latency_ms=10820, memory_ids_used=["a"], warnings=["action_normalized"])))
            app.processEvents()
            assert model not in b.badge.text() and "插件桥接" in b.trace_text
            assert "action_normalized" not in b.trace_text
            assert b.badge.fontMetrics().horizontalAdvance(b.badge.text()) <= b.badge.width()-44
        b.badge.click()
        pump(app,lambda: b.badge.angle == 180.)
        b.badge.click()
        pump(app,lambda: b.badge.angle == 0.)
        b.dismiss.click()
        assert not b.isVisible() and not b.send.pulse.isActive()
    finally:
        b.close()


def test_per_pose_shadow_and_attachment(pet,app):
    from PySide6.QtGui import QImage
    from nekogravity.ui.pet_window import frame_size
    from nekogravity.skins.schema import REQUIRED
    pet.work = QRect(0,0,920,560)
    pet.bubble.show()
    for scale in (.5, 1., 1.6, 2.):
        pet.set_scale(scale)
        for pose in REQUIRED:
            pet.pose(pose, 2)
            pet.place()
            assert frame_size(pet.sprite.skin, scale, pet.work) == (round(320*.42*scale),)*2
            assert pet.size().toTuple() == frame_size(pet.sprite.skin, scale, pet.work)
            bounds = pet.visible_bounds()
            tip = pet.bubble.y()+pet.bubble.height()-pet.bubble.TIP_INSET
            assert 6 <= bounds.top()-tip <= 8
            img = QImage(pet.size(), QImage.Format_ARGB32_Premultiplied)
            img.fill(Qt.transparent)
            pet.render(img)
            shadows = pet.shadows()
            assert len(shadows) == (2 if pose == "peek" else 1)
            for x,y,w,h,opacity in shadows:
                assert 0 < opacity <= 52 and w > h > 0
                point = QPoint(round(x), round(y))
                assert img.pixelColor(point).alpha() > 0
                if pose in ("happy", "walk", "peek", "drag"):
                    assert not pet.alpha_hit(point)
                if pose == "peek":
                    assert 2 <= y+pet.y()-bounds.bottom() <= 4
                if pose == "drag":
                    assert x > pet.anchor.x() and y > pet.anchor.y()
        for pose in ("walk", "happy"):
            pet.pose(pose, 0)
            grounded = pet.shadows()[0]
            pet.pose(pose, 2)
            airborne = pet.shadows()[0]
            assert airborne[2] < grounded[2] and airborne[-1] < grounded[-1]


def test_star_on_white_and_background(pet):
    from PySide6.QtGui import QImage
    pet.pose("happy", 2)
    image = QImage(pet.size(), QImage.Format_ARGB32_Premultiplied)
    image.fill(Qt.white)
    pet.particles = [("star", .12, .22, 0)]
    pet.render(image)
    colors = [image.pixelColor(x, y) for x in range(4, 28) for y in range(17, 41)]
    assert any(c.red() > 230 and 150 < c.green() < 205 and c.blue() < 140 for c in colors)
    assert any(230 < c.green() < 255 and c.blue() < c.green() for c in colors)


@pytest.mark.parametrize("kind", ["heart", "star"])
@pytest.mark.parametrize("zoom", [.5, 1., 2.])
def test_particle_on_dark_ide_and_fade(pet, kind, zoom):
    from PySide6.QtGui import QColor, QImage

    pet.set_scale(zoom)
    pet.pose("happy", 2)

    def render(particles):
        pet.particles = particles
        image = QImage(pet.size(), QImage.Format_ARGB32_Premultiplied)
        image.fill(QColor("#1C2033"))
        pet.render(image)
        return image

    background = render([])
    # Measure actual compositing, separating moving particles from all sprite pixels.
    strength = []
    for age in (0, 20, 43, 59):
        frame = render([(kind, .14, .45, age)])
        deltas = [frame.pixelColor(x,y).lightness()-background.pixelColor(x,y).lightness()
                  for y in range(pet.height()//2 + pet.height()//10)
                  for x in range(pet.width()//3)]
        strength.append(max(deltas))
    assert min(strength[:2]) > 100
    assert min(strength[:2]) > strength[2] > strength[3] >= 0
    assert strength[3] < 5


def test_dialogue_animation_does_not_claim_pointer(pet):
    pet.react("drag")
    for _ in range(60):
        pet.step()
    assert pet.motion == "drag" and pet.physics.state == "idle" and pet.pointer is None
    for _ in range(81):
        pet.step()
    assert pet.motion == "idle"
    pet.react("walk")
    pet.step()
    assert pet.motion == "walk"
    pet.physics.drag_to(200, 200)
    pet.react("happy")
    assert pet.physics.state == "drag"


def test_ledge_corner_clearance(app, pet):
    from nekogravity.physics.desktop_env import DesktopEnv, Ledge, Monitor, Rect
    screen = app.primaryScreen()
    geo = screen.availableGeometry()
    work = Rect(geo.left(), geo.top(), geo.right()+1, geo.bottom()+1)
    monitor = Monitor("preview", work, work, 96)
    edge = Ledge(work.left+40, work.right-40, work.bottom-40)
    pet.env = DesktopEnv(lambda: ([monitor], [edge]))
    pet.set_screen(screen)
    ledge, = pet.ledges
    for x in (ledge.left, ledge.right):
        pet.physics.x, pet.physics.y = x, ledge.y
        for flip in (True, False):
            pet.pose("walk", 1, flip)
            pet.place()
            assert edge.left+10 <= pet.visible_bounds().left()
            assert pet.visible_bounds().right() <= edge.right-10
