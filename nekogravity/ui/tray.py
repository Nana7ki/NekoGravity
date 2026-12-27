"""One tray and one pet per local data directory."""
import sys

from PySide6.QtCore import Qt, QTimer
from PySide6.QtGui import QIcon, QPixmap
from PySide6.QtWidgets import QApplication, QFileDialog, QMenu, QMessageBox, QSystemTrayIcon

from ..common import file_lock
from ..config import DEFAULT_SKIN, data_dir
from ..server.client import dashboard, ensure, launch
from ..server.library import folder
from .pet_window import PetWindow


class Tray(QSystemTrayIcon):
    def __init__(self, pet):
        image=QPixmap(str(folder(data_dir(),DEFAULT_SKIN)/"frames/idle/f0.png"))
        super().__init__(QIcon(image.copy(70,85,210,210)),pet)
        self.pet=pet
        self.setToolTip("星米 · NekoGravity")
        self.menu=QMenu()
        self.setContextMenu(self.menu)
        self.activated.connect(self.activate)
        pet.menu_requested.connect(self.menu.popup)
        self.menu.addAction("打开猫窝控制台",self.open)
        self.menu.addAction("聊一句",pet.open_chat)
        self.menu.addAction("喂文件进肚兜…",self.feed)
        self.menu.addAction("吐出最近一件",self.latest)
        self.menu.addSeparator()
        self.checks={}
        for key,title in (("dnd","勿扰模式"),("locked","锁定位置"),("screen_enabled","允许屏幕感知")):
            act=self.menu.addAction(title)
            act.setCheckable(True)
            act.triggered.connect(lambda checked,k=key:self.toggle(k,checked))
            self.checks[key]=act
        scale=self.menu.addMenu("桌宠大小")
        for value in (75,100,130,160):
            scale.addAction(str(value)+"%",lambda n=value:self.change({"scale":n/100}))
        self.skins=self.menu.addMenu("切换皮肤")
        self.skins.aboutToShow.connect(self.fetch)
        self.menu.addSeparator()
        self.menu.addAction("重启桌宠",self.restart)
        self.menu.addAction("退出 NekoGravity",self.quit_all)
        self.pet.settings_changed.connect(self.sync)
        self.sync()
        self.fetch()
        self.show()

    def activate(self,reason):
        if reason==QSystemTrayIcon.DoubleClick:
            self.open()

    def open(self):
        try:
            dashboard()
        except (RuntimeError,OSError):
            self.pet.show_message("无法打开浏览器，请检查本地服务。")

    def sync(self):
        for key,act in self.checks.items():
            act.setChecked(getattr(self.pet.settings,key))

    def toggle(self,key,checked):
        data={key:checked}
        if key=="screen_enabled" and checked:
            if QMessageBox.question(None,"开启屏幕感知？",
                    "仅在你点击「看一眼」后读取活动窗口缩略图。只向本机 AGY 发送尺寸和亮度，不保存或发送图片。",
                    QMessageBox.Yes | QMessageBox.No,QMessageBox.No)!=QMessageBox.Yes:
                self.sync()
                return
            data["confirm_screen"]=True
        self.change(data)

    def fetch(self):
        def render(r,error):
            if error:
                self.pet.show_message(error)
                return
            self.skins.clear()
            for s in r["items"]:
                mark="✓ " if s["id"]==r["active"] else ""
                self.skins.addAction(mark+s["name"].replace("&","&&"),
                    lambda key=s["id"]:self.change({"id":key},"skins/activate"))
        self.pet.request("skins",None,render)

    def change(self,data,name="settings"):
        def done(r,error):
            if error:
                self.sync()
                self.pet.show_message(error)
            else:
                self.pet.apply_settings(r)
        self.pet.request(name,data,done)

    def feed(self):
        paths,_=QFileDialog.getOpenFileNames(None,"喂文件 · 保留原件")
        if paths:
            self.pet.feed(paths,True)

    def latest(self):
        def done(r,error):
            if error or not r["items"]:
                self.pet.show_message(error or "肚兜是空的。")
            else:
                self.pet.spit(max(r["items"],key=lambda item:item["created_at"])["id"])
        self.pet.request("vault",None,done)

    def restart(self):
        QApplication.instance().setProperty("restartPet",True)
        QApplication.quit()

    def quit_all(self):
        self.pet.request("shutdown",{},lambda r,e:self.pet.show_message(e) if e else QApplication.quit())


def run():
    ensure()
    app=QApplication.instance() or QApplication(sys.argv[:1])
    from .fonts import ensure_fonts
    ensure_fonts()
    app.setQuitOnLastWindowClosed(False)
    try:
        with file_lock(data_dir()/"pet.lock",0):
            pet=PetWindow(live=True)
            tray=Tray(pet)
            pet.show()
            code=app.exec()
            tray.hide()
            pet.close()
    except TimeoutError:
        return 0
    if app.property("restartPet"):
        launch("pet")
    return code
