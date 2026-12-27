"""Offline visual QA. Only generated scenery and real widget renders, no desktop capture."""
from pathlib import Path

from PySide6.QtCore import QPoint, QRect, Qt
from PySide6.QtGui import QColor, QFont, QImage, QLinearGradient, QPainter
from PySide6.QtWidgets import QApplication

from ..soul_engine import OFFLINE
from .pet_window import PetWindow


def scene(dark, label):
    image=QImage(920,560,QImage.Format_ARGB32_Premultiplied)
    p=QPainter(image)
    p.setRenderHint(QPainter.Antialiasing)
    grad=QLinearGradient(0,0,920,560)
    grad.setColorAt(0,QColor("#292e48" if dark else "#f3e5d9"))
    grad.setColorAt(1,QColor("#151827" if dark else "#d7dbf4"))
    p.fillRect(image.rect(),grad)
    p.setPen(Qt.NoPen)
    if dark:
        p.setBrush(QColor("#1c2033"))
        p.drawRoundedRect(36,60,848,424,15,15)
        p.fillRect(38,107,171,363,QColor("#24283e"))
        p.setFont(QFont("Consolas",12))
        p.setPen(QColor("#a8aece"))
        p.drawText(63,91,"EXPLORER                motion.py       ×")
        for i,name in enumerate(["  src","  ├─ physics","  ├─ ui","  └─ skins","  tests"]):
            p.drawText(47,142+i*30,name)
        for i,line in enumerate(["from math import sin, tau","","def breathe(t):",
                                   "    rhythm = tau * t / 3.2","    return sin(rhythm)","",
                                   "def follow(cursor, origin):","    offset = cursor - origin",
                                   "    return offset * 0.24"]):
            p.setPen(QColor("#767f9c"))
            p.drawText(229,145+i*31,str(i+1))
            p.setPen(QColor("#bcadf7" if line.startswith(("def","from")) else "#9acbc7"))
            p.drawText(265,145+i*31,line)
    else:
        for x,y,r in ((120,104,190),(810,350,260),(330,519,195)):
            p.setBrush(QColor(255,255,255,53))
            p.drawEllipse(QPoint(x,y),r,r)
        p.setBrush(QColor("#fffaf5"))
        p.drawRoundedRect(70,152,406,265,20,20)
        p.setPen(QColor("#585473"))
        p.setFont(QFont("Microsoft YaHei UI",17,600))
        p.drawText(101,207,"今天的小事")
        for i,text in enumerate(("给窗边的植物浇水","整理本周的灵感","傍晚去散个步")):
            p.setPen(QColor("#796e8b"))
            p.setFont(QFont("Microsoft YaHei UI",12))
            p.drawText(137,267+i*49,text)
            p.setBrush(QColor("#f9d193" if not i else "#e0dcf1"))
            p.setPen(Qt.NoPen)
            p.drawEllipse(103,252+i*49,16,16)
    p.fillRect(0,510,920,50,QColor("#323750" if dark else "#fffbf5"))
    p.setPen(QColor("#c9cbec" if dark else "#635f81"))
    p.setFont(QFont("Microsoft YaHei UI",11,600))
    p.drawText(34,32,"NekoGravity    /    "+label)
    for i in range(5):
        p.setBrush(QColor(["#ada9e1","#f4c888","#edacac","#99c5bb","#9daee1"][i]))
        p.setPen(Qt.NoPen)
        p.drawRoundedRect(368+40*i,524,22,22,6,6)
    p.end()
    return image


def capture(directory):
    app=QApplication.instance() or QApplication([])
    if app.platformName()!="offscreen":
        raise RuntimeError("offscreen platform required")
    from .fonts import ensure_fonts
    ensure_fonts()
    dest=Path(directory)
    dest.mkdir(parents=True,exist_ok=True)
    pet=PetWindow()
    bubble=pet.bubble
    paths=[]

    pet.work = QRect(0, 0, 920, 560)
    pet.set_scale(pet.settings.scale)

    def draw(img, x, y, motion, i=0, *, sparkles=False):
        pet.pose(motion, i)
        pet.particles.clear()
        if sparkles:
            pet.particles = [("heart", .17, .35, 14), ("star", .76, .35, 12),
                             ("star", .14, .52, 6), ("star", .55, .23, 9)]
        pet.move(x-pet.anchor.x(), y-pet.anchor.y())
        pet.render(img, pet.pos())
        pet.particles.clear()

    def save(img, name):
        file = dest / ("pet_"+name+".png")
        if not img.save(str(file), "PNG"):
            raise OSError("preview failed")
        paths.append(file.name)

    try:
        image = scene(True, "守望")
        draw(image, 729, 484, "work", 1)
        save(image, "on_dark_ide")
        image = scene(False, "开心")
        draw(image, 674, 510, "happy", 2, sparkles=True)
        save(image, "on_light_desktop")
        for demo in (False, True):
            image = scene(not demo, "离线陪伴" if demo else "溯源样式预览 · 示例数据")
            draw(image, 704, 510 if demo else 484, "curious" if demo else "idle", 1)
            bubble.theme(not demo)
            bubble.input.setText("" if demo else "好呀，一起去！")
            bubble.result(dict(demo_mode=demo, reply_text=(OFFLINE if demo else
                "记得你想留点时间散步。等这段写完，一起去看看晚霞吧。"),
                trace=dict(source_channel="demo_offline" if demo else "env_rpc", model_used="flash_lite",
                           latency_ms=6200, memory_ids_used=[] if demo else ["example"])))
            app.processEvents()
            bubble.follow(pet.visible_bounds(), image.rect())
            bubble.render(image, bubble.pos())
            save(image, "bubble_demo_mode" if demo else "bubble_live_trace")
        for dark in (False, True):
            image = scene(dark, "拎起与探头")
            if dark:
                with QPainter(image) as painter:
                    painter.fillRect(566, 238, 317, 2, QColor("#414764"))
                draw(image, 730, 238, "peek", 2)
                draw(image, 616, 407, "drag", 2)
            else:
                draw(image, 192, 152, "peek", 2)
                draw(image, 607, 308, "drag", 2)
            draw(image, 784, 510, "peek", 1)
            save(image, "drag_and_peek_dark" if dark else "drag_and_peek")
        image = QImage(920, 560, QImage.Format_ARGB32_Premultiplied)
        image.fill(QColor("#FFFFFF"))
        for i, x in enumerate((190, 370, 550, 730)):
            draw(image, x, 330, "happy", i, sparkles=True)
        save(image, "sparkles_white")
        return paths
    finally:
        pet.close()
