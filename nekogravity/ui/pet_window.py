"""A translucent, foot-anchored, fixed-step desktop sprite."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import math
import time

from PySide6.QtCore import QPoint, QPointF, QRect, Qt, QTimer, Signal
from PySide6.QtGui import QColor, QCursor, QFont, QPainter, QPainterPath, QPen, QPixmap, QRadialGradient
from PySide6.QtWidgets import QApplication, QWidget

from ..common import uid
from ..config import DEFAULT_SKIN, data_dir
from ..physics.desktop_env import DesktopEnv, Ledge, Rect
from ..physics.state_machine import PetPhysics
from ..server.client import call
from ..server.library import Settings, filenames, folder, manifest
from ..skins.loader import validate_skin_dir
from ..skins.schema import REQUIRED
from .bubble_overlay import BubbleOverlay
from .screen_capture import capture_metadata, foreground


_POOL = ThreadPoolExecutor(max_workers=5, thread_name_prefix="neko-local")


def frame_size(skin, user_scale, work):
    """One logical canvas for every pose. Limit only oversized custom skins to the monitor."""
    if not .5 <= user_scale <= 2:
        raise ValueError("scale out of range")
    w, h = skin.canvas_size
    scale = min(skin.default_scale * user_scale, (work.width()-2)/w, (work.height()-2)/h)
    return max(1, round(w*scale)), max(1, round(h*scale))


def soft_ellipse(painter, x, y, width, height, color):
    painter.save()
    painter.translate(x, y)
    painter.scale(width/2, height/2)
    fade = QRadialGradient(0, 0, 1)
    for position, strength in ((0, 1), (.4, .78), (.72, .26), (1, 0)):
        tint = QColor(color)
        tint.setAlpha(round(color.alpha()*strength))
        fade.setColorAt(position, tint)
    painter.setPen(Qt.NoPen)
    painter.setBrush(fade)
    painter.drawEllipse(QPointF(), 1, 1)
    painter.restore()


class Sprite:
    def __init__(self, path):
        report = validate_skin_dir(path)
        if report["errors"]:
            raise ValueError("invalid skin")
        self.skin = manifest(path)
        self.metrics = {v["path"]: v for v in report["metrics"].values()}
        self.footprints = {}
        for motion, anim in self.skin.animations.items():
            grounded = min((self.metrics[f] for f in anim.frames), key=lambda m: abs(m["lift"]))
            left, _, right, _ = grounded["bbox"]
            self.footprints[motion] = (right-left)/self.skin.canvas_size[0]
        self.pixmaps = {}
        for name in self.metrics:
            pix = QPixmap(str(path / name), "PNG")
            if not pix.isNull() and [pix.width(), pix.height()] == self.skin.canvas_size and pix.hasAlphaChannel():
                self.pixmaps[name] = pix
        if not filenames(self.skin).issubset(self.pixmaps):
            raise ValueError("missing frames")


class PetWindow(QWidget):
    settings_changed = Signal()
    menu_requested = Signal(QPoint)

    def __init__(self, *, client=call, live=False, skin=DEFAULT_SKIN):
        super().__init__(None, Qt.Tool | Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint |
                         Qt.WindowDoesNotAcceptFocus)
        self.setWindowTitle("NekoGravity")
        self.setAttribute(Qt.WA_ShowWithoutActivating)
        self.setAttribute(Qt.WA_TranslucentBackground)
        self.setFocusPolicy(Qt.NoFocus)
        self.setAcceptDrops(True)
        self.client, self.live = client, live
        self.settings = Settings(skin=skin)
        self.bubble = BubbleOverlay()
        self.bubble.submitted.connect(self.submit)
        self.bubble.spit.connect(self.spit)
        self.activity = "idle"
        self._press = self.pointer = None
        self._pos = QPointF()
        self.velocity = QPointF()
        self._last_move = self._last_tick = time.monotonic()
        self._remainder = 0.
        self._poll = self.hover_feed = self._transparent = self._near = False
        self._first = True
        self._failures = self._reaction = 0
        self._drag_pose = False
        self._target_hwnd = 0
        self._key = None
        self._retry = {}
        self._feedback = 0
        self._jobs = {}
        self.job_timer = QTimer(self, interval=20)
        self.job_timer.timeout.connect(self.deliver)
        self.motion = "idle"
        self.index, self.flip = 0, False
        self.particles = []
        self.ledges = ()
        self.env = None
        self.win = QApplication.platformName() == "windows" and live
        if self.win:
            from ctypes import wintypes as w
            self.user = ctypes.WinDLL("user32")
            self.user.GetWindowLongW.argtypes = [w.HWND, ctypes.c_int]
            self.user.SetWindowLongW.argtypes = [w.HWND, ctypes.c_int, w.LONG]
            self.user.GetAsyncKeyState.restype = ctypes.c_short
        self.work = QApplication.primaryScreen().availableGeometry()
        self.sprite = Sprite(folder(data_dir(), skin))
        self.physics = PetPhysics(Rect(0,0,1,1))
        self.physics.bounce = True
        self.configure_skin()
        self.physics.x = self.physics.bounds.left+(self.physics.bounds.right-self.physics.bounds.left)*.76
        self.physics.y = self.physics.bounds.bottom
        self.pose("idle")
        self.place()
        self.clock = QTimer(self, interval=16, timerType=Qt.PreciseTimer)
        self.clock.timeout.connect(self.advance)
        self.hit_timer = QTimer(self, interval=32, timerType=Qt.PreciseTimer)
        self.hit_timer.timeout.connect(self.mouse_filter)
        self.refresh = QTimer(self, interval=3500)
        self.refresh.timeout.connect(self.sync)
        self.geometry_clock = QTimer(self, interval=1000)
        self.geometry_clock.timeout.connect(self.geometry_snapshot)
        if live:
            self.clock.start()
            self.refresh.start()
            if self.win:
                self.hit_timer.start()
            self.geometry_clock.start()
            self.geometry_snapshot()
            self.sync()

    def configure_skin(self):
        s = self.sprite.skin
        self.physics.frames = {k: len(a.frames) for k, a in s.animations.items()}
        self.physics.rates = {k:a.fps for k,a in s.animations.items()}
        self.set_scale(self.settings.scale)

    def set_scale(self, value):
        self.setFixedSize(*frame_size(self.sprite.skin, value, self.work))
        self.settings.scale = value
        w,h = self.sprite.skin.canvas_size
        x,y = self.sprite.skin.anchor_feet
        self.anchor = QPoint(round(x*self.width()/w),round(y*self.height()/h))
        self._key = None
        self.set_bounds()
        self.pose(self.motion, self.index, self.flip)
        self.place()

    def set_bounds(self):
        r, a = self.work, self.anchor
        left,top = r.left()+a.x(),r.top()+a.y()
        p = self.physics
        p.bounds = Rect(left,top,max(left+1,r.right()+1-self.width()+a.x()),max(top+1,r.bottom()+1))
        p.x,p.y = p.bounds.clamp(p.x,p.y,0,0)

    def geometry_snapshot(self):
        if self.win:
            try:
                if self.env:
                    self.env.refresh()
                else:
                    self.env = DesktopEnv()
            except (OSError, RuntimeError, ValueError):
                self.env = None
        screen = QApplication.screenAt(QPoint(round(self.physics.x),round(self.physics.y)-1))
        self.set_screen(screen or QApplication.primaryScreen())

    def set_screen(self, screen):
        self.work = screen.availableGeometry()
        self.set_bounds()
        self.ledges = ()
        if not self.env:
            return
        geo = screen.geometry()
        monitor = min(self.env.monitors,key=lambda m:math.hypot(m.bounds.left-geo.left(),m.bounds.top-geo.top()))
        usable = []
        for edge in self.env.ledges:
            if not monitor.work.top < edge.y < monitor.work.bottom:
                continue
            left, y = monitor.physical_to_logical(edge.left,edge.y)
            right = monitor.physical_to_logical(edge.right,edge.y)[0]
            # Leave room for the longest walking tail and for rounded window corners.
            margin = max(self.anchor.x(), self.width()-self.anchor.x()) + 10
            a,b=max(self.physics.bounds.left,left+margin),min(self.physics.bounds.right,right-margin)
            if a < b and self.physics.bounds.top <= y < self.physics.bounds.bottom:
                usable.append(Ledge(round(a),round(b),round(y),edge.hwnd))
        self.ledges = tuple(usable)

    def pose(self, motion, index=0, flip=False):
        if motion not in self.sprite.skin.animations:
            motion = "idle"
        anim = self.sprite.skin.animations[motion]
        self.motion,self.index,self.flip = motion,index % len(anim.frames),flip
        path = anim.frames[self.index]
        self.frame_metric = self.sprite.metrics[path]
        ratio = self.devicePixelRatioF()
        key = (path,flip,self.width(),self.height(),ratio)
        if key != self._key:
            self._key = key
            original = self.sprite.pixmaps[path]
            img = original.toImage().scaled(round(self.width()*ratio),round(self.height()*ratio),
                                            Qt.IgnoreAspectRatio,Qt.SmoothTransformation)
            self.image = img.flipped(Qt.Horizontal) if flip else img
            self.pixmap = QPixmap.fromImage(self.image)
            self.pixmap.setDevicePixelRatio(ratio)
            self.update()

    def alpha_hit(self, point):
        if not self.rect().contains(point):
            return False
        x = min(self.image.width()-1,int(point.x()*self.image.width()/self.width()))
        y = min(self.image.height()-1,int(point.y()*self.image.height()/self.height()))
        return self.image.pixelColor(x,y).alpha() >= 12

    def mouse_filter(self):
        pos = self.mapFromGlobal(QCursor.pos())
        near = bool(self.user.GetAsyncKeyState(1) & 0x8000) and self.rect().contains(pos)
        if near != self._near:
            self._near = near
            self.update()
        transparent = not (self._press is not None or near or self.hover_feed or self.alpha_hit(pos))
        if transparent != self._transparent:
            hwnd = int(self.winId())
            style = self.user.GetWindowLongW(hwnd,-20)
            self.user.SetWindowLongW(hwnd,-20, style | 0x20 if transparent else style & ~0x20)
            self._transparent = transparent

    def nativeEvent(self, event_type, message):
        if getattr(self, "win", False):
            from ctypes import wintypes
            msg = wintypes.MSG.from_address(int(message))
            if msg.message == 0x84 and self._press is None and not self._near and not self.hover_feed:
                if not self.alpha_hit(self.mapFromGlobal(QCursor.pos())):
                    return True, -1  # WM_NCHITTEST / HTTRANSPARENT
        return super().nativeEvent(event_type, message)

    def visible_bounds(self):
        x0,y0,x1,y1 = self.frame_metric["bbox"]
        w,h = self.sprite.skin.canvas_size
        if self.flip:
            x0,x1 = w-x1,w-x0
        return QRect(self.x()+round(x0*self.width()/w), self.y()+round(y0*self.height()/h),
                     round((x1-x0)*self.width()/w), round((y1-y0)*self.height()/h))

    def place(self):
        p = self.physics
        # Original canvas coordinates preserve drag suspension and the peek paw overhang.
        self.move(round(p.x)-self.anchor.x(),round(p.y)-self.anchor.y())
        if self.bubble.isVisible():
            self.bubble.follow(self.visible_bounds(), self.work)

    def advance(self):
        now=time.monotonic()
        self._remainder += min(.12,now-self._last_tick)*60
        self._last_tick=now
        while self._remainder>=1:
            self._remainder-=1
            self.step()
        self.place()

    def step(self):
        p=self.physics
        p.locked=self.settings.locked or not self.settings.roam or self.settings.dnd or self.bubble.isVisible()
        p.allow_peek=self.settings.peek and not self.settings.dnd
        if self.pointer is not None:
            self._drag_pose = False
            dest=QPointF(self.pointer)
            self.velocity = self.velocity*.55+(dest-self._pos)*.26
            self._pos+=self.velocity
            p.drag_to(self._pos.x(),self._pos.y())
        elif self.hover_feed:
            self.pose("eat")
            return
        elif self._reaction:
            self._reaction-=1
            if not self._reaction and p.state in ("curious","work","idle","sleep","walk"):
                p._enter("idle")
                # The idle cooldown starts when the reaction ends, including a visual-only drag.
                p.age = 0
        elif not p.locked and p.state=="walk" and self.activity=="idle" and p.clock%720==0:
            stairs=[l for l in self.ledges if l.left<=p.x<=l.right and 15<p.y-l.y<360]
            if stairs:
                edge=max(stairs,key=lambda l:l.y)
                p.drag_to(p.x,p.y)
                p.release(0,-math.sqrt(3600*(p.y-edge.y+18)))
                p._external=False
            else:
                p.command("idle")
                self._reaction=200
        frame=p.tick(self.activity,self.ledges)
        if self._drag_pose and self._reaction and frame.state == "idle":
            anim = self.sprite.skin.animations["drag"]
            self.pose("drag", int(p.age * anim.fps / 60))
        else:
            self._drag_pose = False
            self.pose(frame.animation,frame.index,frame.flip and frame.animation=="walk")
        if frame.state in ("happy","eat","sleep","dizzy") and p.age%({"sleep":36,"eat":6}.get(frame.state,10))==1:
            self.emit_particle(frame.state)
        if self.physics.state=="dizzy":
            self.update()
        if self.particles:
            self.particles=[(k,x,y,a+1) for k,x,y,a in self.particles if a<59]
            self.update()

    def emit_particle(self, state):
        n=len(self.particles)
        kind="z" if state=="sleep" else "heart" if state=="happy" and n%2==0 else "star"
        self.particles.append((kind,.22 if n%2 else .82, .44 if state!="eat" else .65,0))

    def shadows(self):
        """Soft shadows use the same measured alpha bounds as the ear attachment."""
        box = self.visible_bounds().translated(-self.pos())
        center, ground = self.anchor.x(), self.anchor.y()
        width, height = box.width(), self.height()
        if self.motion == "peek":
            return [(box.left()+width*f, box.bottom()+3, width*.32, height*.046, 35)
                    for f in (.22, .78)]
        if self.motion in ("drag", "thrown"):
            return [(center+width*.14, min(height*.95, ground+height*.054), width*.72, height*.082, 31)]
        lift = max(0, self.frame_metric["lift"] / self.sprite.skin.canvas_size[1])
        flight = min(1, lift*5) if self.motion in ("walk", "happy") else 0
        width = self.width()*self.sprite.footprints[self.motion]
        return [(center, ground, width*.63*(1-.32*flight), height*.065, round(52*(1-.64*flight)))]

    def paintEvent(self,event):
        p=QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        if self._near:
            p.fillRect(self.rect(),QColor(255,255,255,1))
        for x,y,w,h,a in self.shadows():
            soft_ellipse(p, x, y, w, h, QColor(9, 6, 23, a))
        p.drawPixmap(0,0,self.pixmap)
        if self.physics.state=="dizzy":
            for x in (.438,.636):
                p.save()
                p.translate(self.width()*x, self.height()*.53)
                p.rotate(self.physics.age*5)
                p.setPen(QColor("#8664ac"))
                p.setBrush(QColor("#ffda7f"))
                star = QPainterPath()
                for i in range(8):
                    a = i*math.pi/4
                    radius = self.width()*(.057 if not i%2 else .027)
                    (star.lineTo if i else star.moveTo)(radius*math.cos(a),radius*math.sin(a))
                star.closeSubpath()
                p.drawPath(star)
                p.restore()
        for kind,x,y,age in self.particles:
            t=age/60
            p.save()
            # Keep the fine contours opaque during the rise, then ease out.
            fade = max(0., (t-.42)/.58)
            p.setOpacity((1-t)**.65 if kind=="z" else 1-fade*fade*(3-2*fade))
            p.translate(self.width()*(x+.046*math.sin(5*t)),self.height()*(y-.34*t))
            scale=self.width()/130
            p.scale(scale,scale)
            if kind=="z":
                p.setPen(QColor("#aba6f6"))
                p.setFont(QFont("Segoe UI",13,600))
                p.drawText(QPointF(-5,5),"z")
            else:
                edge = "#B87B1E" if kind=="star" else "#C46582"
                p.setPen(QPen(QColor(edge), 1.2/scale, Qt.SolidLine, Qt.RoundCap, Qt.RoundJoin))
                path=QPainterPath()
                if kind=="star":
                    path.moveTo(0,-7)
                    for a,b,x1,y1 in [(1,-1,6,0),(1,1,0,7),(-1,1,-6,0),(-1,-1,0,-7)]:
                        path.quadTo(a,b,x1,y1)
                    soft_ellipse(p, 0, 0, 21, 21, QColor(255, 196, 77, 96))
                    p.setBrush(QColor("#ffc659"))
                else:
                    path.moveTo(0,6)
                    path.cubicTo(-13,-2,-4,-9,0,-4)
                    path.cubicTo(4,-9,13,-2,0,6)
                    p.setBrush(QColor("#ff98b5"))
                path.closeSubpath()
                p.drawPath(path)
            p.restore()
        p.end()

    def mousePressEvent(self,e):
        if e.button()==Qt.RightButton:
            self.menu_requested.emit(e.globalPosition().toPoint())
        elif e.button()==Qt.LeftButton and self.alpha_hit(e.position().toPoint()):
            self._press=e.globalPosition().toPoint()
            self._pos=QPointF(self.physics.x,self.physics.y)
            self.velocity=QPointF()
            self._last_move=time.monotonic()

    def mouseMoveEvent(self,e):
        if self._press is None or self.settings.locked:
            return
        point=e.globalPosition().toPoint()
        if self.pointer is None and (point-self._press).manhattanLength()<QApplication.startDragDistance():
            return
        screen=QApplication.screenAt(point)
        if screen and screen.availableGeometry()!=self.work:
            self.set_screen(screen)
            self._pos=QPointF(point)
        self.pointer=point+QPoint(0,self.anchor.y()-round(self.height()*.10))
        self._last_move=time.monotonic()

    def mouseReleaseEvent(self,e):
        if self._press is None or e.button()!=Qt.LeftButton:
            return
        self._press=None
        if self.pointer is None:
            self.interact("pet")
        else:
            self.pointer=None
            p=self.physics
            if p.state!="drag":
                p.drag_to(self._pos.x(),self._pos.y())
            v=self.velocity*45 if time.monotonic()-self._last_move<.11 else QPointF()
            p.release(max(-1400,min(1400,v.x())),max(-1400,min(1400,v.y())))

    def mouseDoubleClickEvent(self,e):
        if e.button()==Qt.LeftButton:
            self.react("happy")
            if not self.settings.dnd:
                self.open_chat()

    @staticmethod
    def local_files(event):
        urls=event.mimeData().urls()
        return [u.toLocalFile() for u in urls] if urls and all(u.isLocalFile() for u in urls) else []

    def dragEnterEvent(self,event):
        if self.local_files(event):
            self.hover_feed=True
            self.pose("eat",0)
            # Explorer must never delete the source on our behalf.
            event.setDropAction(Qt.CopyAction)
            event.accept()

    def dragMoveEvent(self,event):
        if self.hover_feed:
            event.setDropAction(Qt.CopyAction)
            event.accept()

    def dragLeaveEvent(self,event):
        self.hover_feed=False
        event.accept()

    def dropEvent(self,event):
        self.hover_feed=False
        files=self.local_files(event)
        if files:
            event.setDropAction(Qt.CopyAction)
            event.accept()
            self.feed(files, bool(event.modifiers() & Qt.ShiftModifier))

    def request(self, name, data, finished):
        # Keep all callbacks and Qt object references on the GUI thread.
        future = _POOL.submit(self.client, name, data)
        self._jobs[future] = finished
        self.job_timer.start()

    def deliver(self):
        for future in tuple(self._jobs):
            if not future.done():
                continue
            finished = self._jobs.pop(future)
            try:
                value = future.result()
            except Exception as exc:
                finished(None, str(exc) if type(exc) is RuntimeError else "本地服务暂不可用")
            else:
                finished(value, None)
        if not self._jobs:
            self.job_timer.stop()

    def show_message(self, message, **kwargs):
        if self.settings.screen_enabled and not self.bubble.isActiveWindow():
            self._target_hwnd = foreground()
        self.bubble.message(message,**kwargs)
        self.bubble.show()
        self.place()

    def open_chat(self):
        if self.settings.screen_enabled and not self.bubble.isActiveWindow():
            self._target_hwnd=foreground()
        self.bubble.show()
        self.place()
        self.bubble.activateWindow()
        self.bubble.input.setFocus()

    def react(self, motion):
        if self.physics.state in ("drag","thrown"):
            return
        if motion not in REQUIRED:
            motion="curious"
        # Dialogue may request a suspended pose, never take ownership of the pointer.
        self._drag_pose = motion == "drag"
        if motion == "walk" and (self.settings.locked or not self.settings.roam or self.settings.dnd):
            motion = "idle"
        if motion=="peek" and not self.settings.peek:
            motion="curious"
        self.physics.command("idle" if self._drag_pose else motion)
        self.physics.age=0
        self._reaction=140
        self.pose(motion)

    def feed(self,paths,copy=False):
        key=tuple(paths),copy
        payload=dict(paths=paths,mode="copy" if copy else "move",operation_id=self._retry.setdefault(key,uid()))
        self.react("eat")
        def done(r,error):
            if error:
                self.show_message("收纳未确认，请用相同文件重试。"+error)
                return
            self._retry.pop(key,None)
            rows=r["items"]
            count=len(rows)
            kept=sum(not item["original_removed"] for item in rows)
            prefix=f"已收好 {count} 件"+(f"，保留 {kept} 件原件" if kept else "")+"。\n"
            self.react("eat")
            self.interact("feed",f"已安全收纳 {count} 个文件",rows[-1]["id"],prefix)
        self.request("vault/swallow",payload,done)

    def spit(self,item_id):
        self._feedback += 1
        self.bubble.thinking(False)
        self.bubble.undo.setEnabled(False)
        key=("spit",item_id)
        def done(r,error):
            if error:
                self.show_message(error,item=item_id)
            else:
                self._retry.pop(key,None)
                self.show_message("已吐回原处 · "+r["name"])
                self.react("happy")
        self.request("vault/spit",dict(item_id=item_id,target="original",
                                      operation_id=self._retry.setdefault(key,uid())),done)

    def interact(self,event,text="",item=None,prefix=""):
        if event=="pet":
            self.react("happy")
            if self.settings.dnd:
                return
        self.ask("interact",dict(event=event,text=text),item,prefix)

    def submit(self,text,screen=False):
        if not screen:
            self.ask("chat",{"text":text})
            return
        if not self.settings.screen_enabled or self.bubble.pending:
            return
        handle = self._target_hwnd if self.bubble.isActiveWindow() else foreground()
        self.bubble.thinking(True)

        def permitted(settings, error):
            self.bubble.thinking(False)
            if not self.bubble.isVisible():
                return
            if error or not settings.get("screen_enabled") or not self.settings.screen_enabled:
                self.bubble.look.hide()
                self.show_message(error or "屏幕感知已关闭，未截取窗口。")
                return
            try:
                metadata = capture_metadata(enabled=True, requested=True, hwnd=handle)
            except (PermissionError,RuntimeError,OSError):
                self.show_message("窗口不可用，请重新选择要查看的窗口。")
                return
            self.ask("chat",dict(text=text, include_screen=True, screen=metadata))

        # A tray/browser revocation may have happened since the last heartbeat.
        self.request("settings", None, permitted)

    def ask(self,name,data,item=None,prefix=""):
        if self.bubble.pending and not item:
            return
        self.bubble.thinking(True)
        self._feedback += 1
        generation = self._feedback
        self.show_message(prefix+"正在等待本尊回复…",item=item)
        def done(r,error):
            if generation != self._feedback:
                return
            self.bubble.thinking(False)
            if error:
                self.bubble.message(prefix+error,item=item)
                return
            if name=="chat" and not r["demo_mode"]:
                self.bubble.input.clear()
            self.bubble.result(r,item,prefix)
            if not r["demo_mode"] and self.physics.state!="eat":
                self.react(r["action"] if r["action"] in self.sprite.skin.animations else r["mood"])
            self.place()
        self.request(name,data,done)

    def apply_settings(self,data):
        new=Settings.model_validate(data)
        if new.skin!=self.sprite.skin.id:
            self.sprite=Sprite(folder(data_dir(),new.skin))
            self.configure_skin()
        self.settings=new
        self.set_scale(new.scale)
        self.setWindowOpacity(new.opacity)
        self.bubble.theme(new.theme=="night")
        self.bubble.look.setVisible(new.screen_enabled)
        if not new.screen_enabled:
            self._target_hwnd = 0
        if new.dnd and not self.bubble.pending:
            self.bubble.hide()
        self.settings_changed.emit()

    def sync(self):
        if self._poll:
            return
        self._poll=True
        def done(status,error):
            self._poll=False
            if error:
                self._failures+=1
                if not (data_dir()/"runtime_state.json").is_file():
                    QApplication.quit()
                elif self._failures==2:
                    self.show_message("猫窝连接中断，正在重试…")
                return
            self._failures=0
            self.activity="working" if status["thinking"] else status["activity"]
            self.bubble.title.setText(status["persona"]["name"][:12])
            if status["settings"]!=self.settings.model_dump() or self._first:
                try:
                    self.apply_settings(status["settings"])
                except (OSError,ValueError,KeyError):
                    self.show_message("皮肤加载失败，请在猫窝重新校验。")
            if self._first and self.settings.startup_peek and self.settings.peek and not self.settings.dnd:
                self.react("peek")
            self._first=False
        self.request("status",None,done)

    def closeEvent(self,event):
        self.bubble.close()
        for timer in (self.clock,self.refresh,self.hit_timer,self.geometry_clock,self.job_timer):
            timer.stop()
        self._jobs.clear()
        super().closeEvent(event)
