# Gemini Chibi 舞台

在 NekoGravity 仓库根目录启动本地预览。

```powershell
node sidecars/nekogravity/renderer/preview_server.mjs
```

打开 [预览页](http://127.0.0.1:4176/stage_preview.html)。可选端口作为第一个参数传入。加上 `?canvas2d` 可单独检验二维回退。预览服务只监听回环地址，优先提供 `skins/gemini-chibi/art/rig.json` 所在目录，缺少该文件时提供 `renderer/.preview/art/`。

## 只在渲染器目录内重建

```powershell
python tools/build_v2_rig.py --input-dir art_raw/gemini_v2 --out-dir sidecars/nekogravity/renderer/.preview/art --audit sidecars/nekogravity/renderer/.preview/stage1_rig_audit.png
```

加上 `--only idle,walk_a` 可以保留其余索引。正式皮肤的资源目录约定为 `skins/gemini-chibi/art/`，构建器默认检查图位置为 `out/stage1_rig_audit.png`。检查图右侧依次显示闭眼合成、独立尾层和移除尾巴后的身体。尾巴和手、飘带或裙摆重叠且无法可靠分割时，索引以 `noTail` 标出。可选标注格式见构建器文件头。

## 接入浏览器宿主

每个实例使用两张等大的透明画布，特效画布在上层，设置 `pointer-events: none`。宿主可使用以下最小循环。画布的 CSS 尺寸、视口和所有指针坐标均以 CSS 像素为单位。传给 `load` 的目录 URL 以斜杠结尾。

```js
import { Rig } from './rig.js';
import { Behavior } from './behavior.js';
import { Effects } from './fx.js';

export async function mount(body, overlay, skinURL) {
  const rig = await new Rig(body).load(skinURL);
  const fx = new Effects(overlay);
  const view = {width: 320, height: 420, floor: 390, scale: .56};
  const actor = new Behavior(view);
  rig.resize(view);
  fx.resize(view);
  let last = performance.now(), id;
  function frame(now) {
    const dt = Math.max(0, Math.min(.1, (now - last) / 1000));
    last = now;
    const pose = actor.update(dt);
    const face = rig.render(pose);
    fx.render(pose, face, dt);
    id = requestAnimationFrame(frame);
  }
  frame(last);
  return {rig, actor, fx, dispose() { cancelAnimationFrame(id); rig.dispose(); }};
}
```

- 窗口变化时向三个对象的 `resize` 传入同一份视口。传给行为对象的时间单位是秒。
- `rig.opaqueAt(x,y)` 供宿主判断鼠标穿透。按下命中后捕获指针并调用 `actor.down(x,y,t,rig.face)`，悬停或移动时调用 `actor.move(x,y,t,rig.face)`，释放或取消时调用 `actor.up(t)`。
- `actor.play(name)` 选定原画。`actor.walk()` 连续巡逻，`actor.peek(-1)` 和 `actor.peek(1)` 分别贴左右边。投喂只需 `actor.fileMove(x,y,rig.face)` 和 `actor.drop()`。引擎不接收文件内容，也不访问账户额度。
- 可选透明 WebM 与同名 PNG 的归一化画布对齐，放在皮肤的 `art_webm/`。浏览器按视频自身时间轴解码。若宿主不支持 HEAD，可传 `load(skinURL,{videos:['happy']})` 指明视频槽位，或传入空数组关闭探测。预览服务器自动列出本地槽位。
- AGY、CDP 或 Electron 宿主负责注入画布、转发事件和设置窗口穿透。此目录不启动宿主进程，不注册系统级钩子。
