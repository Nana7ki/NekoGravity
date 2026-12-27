"""Compact, focus-safe speech bubble. All interactive glyphs are painted in logical pixels."""
import math

from PySide6.QtCore import QEasingCurve, QPointF, QRectF, Qt, QTimer, QVariantAnimation, Signal
from PySide6.QtGui import (QColor, QKeySequence, QLinearGradient, QPainter, QPainterPath,
                           QPalette, QPen, QShortcut)
from PySide6.QtWidgets import (QHBoxLayout, QLabel, QLineEdit, QPushButton, QScrollArea,
                               QSizePolicy, QVBoxLayout, QWidget)

from ..config import TRACE_WARNINGS, channel_display_name, model_display_name


def stroke(color, width):
    return QPen(QColor(color), width, Qt.SolidLine, Qt.RoundCap, Qt.RoundJoin)


class Spark(QWidget):
    """Four-point ✦, including on font stacks without the glyph."""
    def __init__(self):
        super().__init__()
        self.setFixedSize(13, 16)

    def paintEvent(self, event):
        with QPainter(self) as p:
            p.setRenderHint(QPainter.Antialiasing)
            p.setPen(Qt.NoPen)
            p.setBrush(QColor("#ffdb92" if self.window().dark else "#d99226"))
            p.translate(6.5, 8)
            path = QPainterPath(QPointF(0, -7))
            for x,y in ((6,0),(0,7),(-6,0),(0,-7)):
                path.quadTo((path.currentPosition().x()+x)*.23, (path.currentPosition().y()+y)*.23, x, y)
            p.drawPath(path)


class Dots(QWidget):
    def __init__(self):
        super().__init__()
        self.setFixedSize(34, 18)
        self.phase = 0
        self.timer = QTimer(self, interval=50)
        self.timer.timeout.connect(self.advance)
        self.hide()

    def advance(self):
        self.phase += .22
        self.update()

    def showEvent(self, event):
        self.timer.start()

    def hideEvent(self, event):
        self.timer.stop()

    def paintEvent(self, event):
        with QPainter(self) as p:
            p.setRenderHint(QPainter.Antialiasing)
            p.setPen(Qt.NoPen)
            for i in range(3):
                r = math.sin(self.phase-i)
                p.setBrush(QColor(155, 142, 225, round(165+80*r)))
                p.drawEllipse(QPointF(7+i*10, 9-2*r), 3, 3)


class IconButton(QPushButton):
    def __init__(self, send=False):
        super().__init__()
        self.plane = send
        size = 28 if send else 22
        self.setFixedSize(size, size)
        self.setAccessibleName("发送" if send else "收起")
        self.setToolTip("发送 · Enter" if send else "收起 · Esc")
        self.setCursor(Qt.PointingHandCursor)
        self.phase = 0
        self.pulse = QTimer(self, interval=60)
        self.pulse.timeout.connect(self.advance)

    def advance(self):
        self.phase = (self.phase + .12) % math.tau
        self.update()

    def refresh(self):
        if self.plane and self.isEnabled() and self.isVisible():
            self.pulse.start()
        else:
            self.pulse.stop()
        self.update()

    def showEvent(self, event):
        self.refresh()

    def hideEvent(self, event):
        self.pulse.stop()

    def paintEvent(self, event):
        dark = self.window().dark
        hot = self.underMouse() or self.hasFocus()
        with QPainter(self) as p:
            p.setRenderHint(QPainter.Antialiasing)
            p.translate(self.width()/2, self.height()/2)
            if self.isDown():
                p.scale(.92, .92)
            p.setPen(Qt.NoPen)
            if self.plane:
                base = QColor("#8279d5" if dark else "#665cb9")
                if self.isEnabled():
                    base = base.lighter(114 if hot else 104 + round(4*math.sin(self.phase)))
                else:
                    base = QColor("#595c83" if dark else "#d9d7ef")
                p.setBrush(base)
                p.drawEllipse(QPointF(), 14, 14)
                p.setBrush(Qt.NoBrush)
                p.setPen(stroke("#ffffff" if self.isEnabled() else "#c5c6e4" if dark else "#817dbc", 1.55))
                plane = QPainterPath(QPointF(-7, -1.4))
                plane.lineTo(6.4, -6.4)
                plane.lineTo(1.4, 7)
                plane.lineTo(-1.1, 1.1)
                plane.closeSubpath()
                plane.moveTo(-1.1, 1.1)
                plane.lineTo(6.4, -6.4)
                p.drawPath(plane)
            else:
                if hot:
                    p.setBrush(QColor(153, 145, 227, 60 if dark else 38))
                    p.drawEllipse(QPointF(), 11, 11)
                p.setPen(stroke("#d9d8f1" if dark else "#7c7498", 1.55))
                for s in (-1, 1):
                    p.drawLine(QPointF(-3.6, -3.6*s), QPointF(3.6, 3.6*s))


class TracePill(QPushButton):
    def __init__(self):
        super().__init__()
        self.setFixedHeight(26)
        self.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Fixed)
        self.angle = 0.
        self.turn = QVariantAnimation(self, duration=200)
        self.turn.setEasingCurve(QEasingCurve.InOutCubic)
        self.turn.valueChanged.connect(self.rotate)

    def rotate(self, value):
        self.angle = value
        self.update()

    def toggle_detail(self, opened):
        self.turn.stop()
        self.turn.setStartValue(self.angle)
        self.turn.setEndValue(180. if opened else 0.)
        self.turn.start()
        self.setToolTip("收起溯源" if opened else "展开溯源")

    def paintEvent(self, event):
        dark, offline = self.window().dark, self.property("offline")
        hot = self.isEnabled() and (self.underMouse() or self.hasFocus())
        ink = ("#ffd594" if dark else "#875417") if offline else ("#ddd8ff" if dark else "#5c5497")
        tint = QColor("#f7b453" if offline else "#9891e8")
        tint.setAlpha((53 if hot else 28) if dark else (46 if hot else 24))
        with QPainter(self) as p:
            p.setRenderHint(QPainter.Antialiasing)
            p.setPen(Qt.NoPen)
            p.setBrush(tint)
            p.drawRoundedRect(QRectF(self.rect()), 8, 8)
            p.setBrush(QColor("#f5b756" if offline else "#6dceb7" if dark else "#3b9984"))
            p.drawEllipse(QPointF(11, 13), 3, 3)
            p.setPen(QColor(ink))
            bounds = self.rect().adjusted(20, 0, -24, 0)
            text = p.fontMetrics().elidedText(self.text(), Qt.ElideRight, bounds.width())
            p.drawText(bounds, Qt.AlignVCenter | Qt.AlignLeft | Qt.TextSingleLine, text)
            if self.isEnabled():
                p.translate(self.width()-13, 13)
                p.rotate(self.angle)
                p.setBrush(Qt.NoBrush)
                p.setPen(stroke(ink, 1.55))
                path = QPainterPath(QPointF(-4.25, -2))
                path.lineTo(0, 2.25)
                path.lineTo(4.25, -2)
                p.drawPath(path)


class BubbleOverlay(QWidget):
    submitted = Signal(str, bool)
    spit = Signal(str)
    WIDTH = 268
    TIP_INSET = 4
    TIP_GAP = 7

    def __init__(self):
        super().__init__(None, Qt.Tool | Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint)
        self.setAttribute(Qt.WA_TranslucentBackground)
        self.setAttribute(Qt.WA_ShowWithoutActivating)
        self.setFixedWidth(self.WIDTH)
        self.dark = self.below = self.pending = False
        self.tail = self.WIDTH//2
        self.last_id = None
        self.trace_text = ""
        layout = QVBoxLayout(self)
        layout.setContentsMargins(20, 21, 20, 25)
        layout.setSpacing(7)
        header = QHBoxLayout()
        header.addWidget(Spark())
        self.title = QLabel("星米")
        self.title.setObjectName("title")
        self.title.setTextFormat(Qt.PlainText)
        self.title.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Preferred)
        self.dots = Dots()
        self.dismiss = IconButton()
        self.dismiss.clicked.connect(self.hide)
        header.addWidget(self.title, 1)
        header.addWidget(self.dots)
        header.addWidget(self.dismiss)
        layout.addLayout(header)
        self.text = QLabel()
        self.text.setWordWrap(True)
        self.text.setTextFormat(Qt.PlainText)
        self.text.setTextInteractionFlags(Qt.TextSelectableByMouse)
        self.text.setAlignment(Qt.AlignLeft | Qt.AlignTop)
        self.area = QScrollArea()
        self.area.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.area.setWidget(self.text)
        layout.addWidget(self.area)
        self.badge = TracePill()
        self.badge.clicked.connect(self.expand)
        layout.addWidget(self.badge)
        tools = QHBoxLayout()
        self.undo = QPushButton("吐回原处")
        self.undo.clicked.connect(lambda: self.spit.emit(self.last_id) if self.last_id else None)
        self.look = QPushButton("看一眼当前窗口")
        self.look.clicked.connect(lambda: self.submit(True))
        for btn in (self.undo, self.look):
            tools.addWidget(btn)
            btn.hide()
        tools.addStretch()
        layout.addLayout(tools)
        line = QHBoxLayout()
        self.input = QLineEdit()
        self.input.setPlaceholderText("聊一句…")
        self.input.setMaxLength(4096)
        self.input.setMinimumWidth(0)
        self.input.setFixedHeight(30)
        self.input.returnPressed.connect(self.submit)
        line.addWidget(self.input, 1)
        self.send = IconButton(send=True)
        self.send.clicked.connect(lambda: self.submit(False))
        self.input.textChanged.connect(self.update_send)
        line.addWidget(self.send)
        layout.addLayout(line)
        QShortcut(QKeySequence("Escape"), self, activated=self.hide)
        self.theme(False)
        self.message("想聊点什么？")
        self.update_send()

    def theme(self, dark):
        self.dark = dark
        ink, accent, bg = (("#fff9f4", "#d8d4ff", "#484b6c") if dark else
                           ("#423b58", "#685da1", "#f1eef9"))
        self.setStyleSheet(f"""
            QWidget {{color:{ink};background:transparent;border:none;font:14px 'Microsoft YaHei UI'}}
            QLabel#title {{font-weight:700;color:{accent}}}
            QPushButton {{font-size:12px;color:{accent};padding:3px 5px;border-radius:9px}}
            QPushButton:hover {{background:{bg}}}
            QLineEdit {{background:{bg};padding:3px 10px;border-radius:14px;font-size:13px;border:1px solid transparent}}
            QLineEdit:focus {{border-color:{accent}}}
            QScrollBar:vertical {{width:6px;margin:0}}
            QScrollBar::handle:vertical {{background:{accent};border-radius:3px;min-height:16px}}
            QScrollBar::add-line:vertical,QScrollBar::sub-line:vertical {{height:0}}
        """)
        pal = self.input.palette()
        pal.setColor(QPalette.PlaceholderText, QColor("#d4d3ed" if dark else "#756e92"))
        self.input.setPalette(pal)
        self.update()

    def render_text(self):
        self.text.setFixedWidth(max(1, self.width()-48))
        self.text.setText(self.body)
        detail_start = self.text.heightForWidth(self.text.width())
        if self.expanded:
            self.text.setText(self.body+"\n\n"+self.trace_text)
        height = max(22, self.text.heightForWidth(self.text.width())+3)
        self.text.setFixedHeight(height)
        self.area.setFixedHeight(min(height, 172))
        self.layout().activate()
        self.adjustSize()
        bar = self.area.verticalScrollBar()
        bar.setValue(detail_start if self.expanded else 0)

    def message(self, body, *, badge="", offline=False, detail="", item=None):
        self.body, self.trace_text, self.expanded = body, detail, False
        self.last_id = item
        self.undo.setVisible(bool(item))
        self.undo.setEnabled(True)
        self.badge.setVisible(bool(badge))
        self.badge.setProperty("offline", offline)
        self.badge.setText(badge)
        self.badge.setEnabled(bool(detail))
        self.badge.setCursor(Qt.PointingHandCursor if detail else Qt.ArrowCursor)
        self.badge.turn.stop()
        self.badge.rotate(0.)
        self.badge.setToolTip("展开溯源" if detail else badge)
        self.render_text()

    def result(self, reply, item=None, prefix=""):
        t, demo = reply["trace"], reply["demo_mode"]
        channel = channel_display_name(t["source_channel"])
        badge = channel if demo else (f"{model_display_name(t['model_used'])} · "
                f"{t['latency_ms']/1000:.1f}s · 记忆×{len(t['memory_ids_used'])}")
        details = ["演示期间没有调用模型，也没有写入记忆。" if demo else channel]
        for m in t.get("memory_summaries", []):
            kind = "引用" if m.get("cited") else "上下文"
            details.append(kind+(" · 近期补入" if m.get("reason") == "recency_fallback" else "")+"  "+m["summary"])
        if reply.get("inner_thought"):
            details.append("小剧场  "+reply["inner_thought"])
        details.extend(TRACE_WARNINGS.get(w, "推理时出现提示，请检查连接") for w in t.get("warnings", []))
        self.message(prefix+reply["reply_text"], badge=badge, offline=demo, detail="\n".join(details), item=item)

    def expand(self):
        if self.trace_text:
            self.expanded = not self.expanded
            self.badge.toggle_detail(self.expanded)
            self.render_text()

    def update_send(self):
        self.send.setEnabled(bool(self.input.text().strip()) and not self.pending)
        self.send.refresh()

    def submit(self, screen=False):
        text = self.input.text().strip()
        if not self.pending and (text or screen):
            self.submitted.emit(text or "看一眼当前窗口的状态", screen)

    def thinking(self, pending):
        self.pending = pending
        self.dots.setVisible(pending)
        self.input.setReadOnly(pending)
        self.look.setEnabled(not pending)
        self.update_send()

    def follow(self, pet, work):
        width = max(1, min(self.WIDTH, work.width()-8))
        if self.width() != width:
            self.setFixedWidth(width)
            self.render_text()
        left = max(work.left()+4, min(pet.center().x()-self.width()//2, work.right()-self.width()-3))
        above = pet.top()-self.TIP_GAP-self.height()+self.TIP_INSET
        old = self.below, self.tail
        self.below = above < work.top()
        y = pet.bottom()+1+self.TIP_GAP-self.TIP_INSET if self.below else above
        y = max(work.top(), min(y, work.bottom()-self.height()+1))
        self.tail = max(34, min(self.width()-34, pet.center().x()-left))
        self.move(left, y)
        if old != (self.below, self.tail):
            self.update()

    def paintEvent(self, event):
        with QPainter(self) as p:
            p.setRenderHint(QPainter.Antialiasing)
            box = QRectF(7, 13, self.width()-14, self.height()-26)
            path = QPainterPath()
            path.addRoundedRect(box, 18, 18)
            y, sign = (box.top(), -1) if self.below else (box.bottom(), 1)
            x, tip = self.tail, y+sign*(13-self.TIP_INSET)
            tri = QPainterPath(QPointF(x-12, y-sign))
            tri.cubicTo(x-6, y, x-4, tip, x, tip)
            tri.cubicTo(x+4, tip, x+6, y, x+12, y-sign)
            tri.closeSubpath()
            path = path.united(tri)
            for width, alpha in ((14, 5), (10, 7), (6, 10), (3, 13)):
                p.setPen(stroke(QColor(25, 21, 57, alpha), width))
                p.drawPath(path.translated(0, 2))
            glass = QLinearGradient(0, box.top(), 0, box.bottom())
            glass.setColorAt(0, QColor(61, 64, 96, 226) if self.dark else QColor(255, 254, 251, 241))
            glass.setColorAt(1, QColor(37, 40, 65, 232) if self.dark else QColor(252, 248, 248, 235))
            p.setBrush(glass)
            p.setPen(stroke(QColor(210, 212, 255, 41) if self.dark else QColor(255, 255, 255, 210), 1))
            p.drawPath(path)
            p.setClipPath(path)
            p.setBrush(Qt.NoBrush)
            p.setPen(stroke(QColor(255, 255, 255, 26 if self.dark else 150), 1))
            p.drawPath(path.translated(0, 1))
