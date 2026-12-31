import { spawn } from 'node:child_process';
import path from 'node:path';

const SHELL_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow', 'TaskListThumbnailWnd', 'Windows.UI.Core.CoreWindow',
]);
const WS_CAPTION = 0x00C00000;
const WS_THICKFRAME = 0x00040000;
const WS_MAXIMIZE = 0x01000000;

// EnumWindows returns front to back. Clip each top against windows above it.
// Keep physical pixels until the one translation to desktop-local coordinates.
export function parseLedges(input, ownPids=[]) {
  let rows;
  try { rows=typeof input==='string' ? JSON.parse(input) : input; } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const covers=[], edges=[];
  for (const row of rows.slice(0,1024)) {
    if (!row || row.visible!==true || row.minimized || row.cloaked || row.tool ||
        !Number.isSafeInteger(row.pid) || row.pid<1 || ownPids.includes(row.pid)) continue;
    const {left,right,top,bottom}=row;
    if (![left,right,top,bottom].every(n=>Number.isInteger(n) && Math.abs(n)<131072) ||
        right<=left || bottom<=top) continue;
    let spans=[[left,right]];
    for (const c of covers) {
      if (c.top>top || c.bottom<=top) continue;
      spans=spans.flatMap(([l,r])=>[[l,Math.min(r,c.left)],[Math.max(l,c.right),r]].filter(([a,b])=>b-a>=100));
    }
    if (bottom-top>=48) for (const [l,r] of spans) {
      if (r-l>=100) edges.push({id:String(row.id??row.pid),left:l,right:r,top});
    }
    covers.push(row);
  }
  return edges.slice(0,64);
}

// Distinguish true full-screen apps/games/presentations from normal maximized windows.
export function isFullscreenApp({ notificationState = 0, foreground = null, monitor = null, ownPids = [] } = {}) {
  if (foreground && Number.isSafeInteger(foreground.pid) && ownPids.includes(foreground.pid)) return false;
  if (foreground?.className && SHELL_CLASSES.has(foreground.className)) return false;
  // Only QUNS_RUNNING_D3D_FULL_SCREEN (3) and QUNS_PRESENTATION_MODE (4) are unconditionally fullscreen.
  // QUNS_BUSY (2) is also reported by Windows for normal maximized apps when the taskbar auto-hides.
  if (notificationState === 3 || notificationState === 4) return true;
  if (!foreground || foreground.visible === false || foreground.minimized || foreground.cloaked) return false;
  if (!monitor) return false;
  const { left, top, right, bottom, style = 0 } = foreground;
  const { left: ml, top: mt, right: mr, bottom: mb, workLeft, workTop, workRight, workBottom } = monitor;
  if (![left, top, right, bottom, ml, mt, mr, mb].every(n => Number.isInteger(n))) return false;
  if (mr <= ml || mb <= mt || right <= left || bottom <= top) return false;
  const coversMonitor = left <= ml + 2 && top <= mt + 2 && right >= mr - 2 && bottom >= mb - 2;
  if (!coversMonitor) return false;
  const hasCaption = (style & WS_CAPTION) === WS_CAPTION;
  const hasThickFrame = (style & WS_THICKFRAME) !== 0;
  const isMaximized = (style & WS_MAXIMIZE) !== 0;
  if (isMaximized && hasCaption && hasThickFrame) return false;
  const hasWorkArea = [workLeft, workTop, workRight, workBottom].every(n => Number.isInteger(n));
  const taskbarVisible = hasWorkArea && (workLeft > ml || workTop > mt || workRight < mr || workBottom < mb);
  if (taskbarVisible) return true;
  // If taskbar is auto-hidden (workArea == monitor), require a borderless / captionless fullscreen window.
  return !(hasCaption && hasThickFrame);
}

const sig=(...args)=>({arguments:args,return:'int32'});
const ptr='pointer';

function psEnv() {
  const {SystemRoot,TEMP,TMP}=process.env;
  return {SystemRoot,TEMP,TMP};
}
function psExe() {
  return path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
}

// Single persistent PowerShell probe for Node 22/24: scale + window ledges + fullscreen detection.
const unifiedProbePs=String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class NekoProbe {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] private struct PT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] private struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] private static extern IntPtr MonitorFromPoint(PT pt, uint flags);
  [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] private static extern bool GetMonitorInfoW(IntPtr mon, ref MONITORINFO info);
  [DllImport("shcore.dll")] private static extern int GetScaleFactorForMonitor(IntPtr mon, out int scale);
  [DllImport("shell32.dll")] private static extern int SHQueryUserNotificationState(out int state);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern int GetWindowLongW(IntPtr hwnd, int idx);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, out uint val, uint size);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, out RECT val, uint size);
  public static void Init() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
  }
  public static int ReadScale() {
    try {
      var m = MonitorFromPoint(new PT(), 1);
      int s;
      return GetScaleFactorForMonitor(m, out s) == 0 && s > 0 ? s : 100;
    } catch { return 100; }
  }
  private static void AppendEscaped(StringBuilder sb, string s) {
    sb.Append('"');
    for (int i = 0; i < s.Length; i++) {
      char ch = s[i];
      if (ch == '\\' || ch == '"') sb.Append('\\').Append(ch);
      else if (ch >= 32) sb.Append(ch);
    }
    sb.Append('"');
  }
  public static string Poll() {
    var sb = new StringBuilder(2560);
    int ns = 0;
    try { if (SHQueryUserNotificationState(out ns) != 0) ns = 0; } catch { ns = 0; }
    sb.Append("{\"scale\":").Append(ReadScale()).Append(",\"ns\":").Append(ns).Append(",\"fg\":");
    IntPtr fg = GetForegroundWindow();
    MONITORINFO mi = new MONITORINFO();
    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    bool hasMon = false;
    if (fg != IntPtr.Zero && IsWindowVisible(fg) && !IsIconic(fg)) {
      uint fpid;
      GetWindowThreadProcessId(fg, out fpid);
      uint fcloaked = 0;
      DwmGetWindowAttribute(fg, 14, out fcloaked, 4);
      RECT fr;
      if (GetWindowRect(fg, out fr)) {
        var cls = new StringBuilder(128);
        GetClassNameW(fg, cls, cls.Capacity);
        int style = GetWindowLongW(fg, -16);
        sb.Append("{\"visible\":true,\"pid\":").Append(fpid)
          .Append(",\"cloaked\":").Append(fcloaked != 0 ? "true" : "false")
          .Append(",\"style\":").Append(style)
          .Append(",\"className\":");
        AppendEscaped(sb, cls.ToString());
        sb.Append(",\"left\":").Append(fr.left)
          .Append(",\"top\":").Append(fr.top)
          .Append(",\"right\":").Append(fr.right)
          .Append(",\"bottom\":").Append(fr.bottom).Append('}');
        IntPtr mon = MonitorFromWindow(fg, 2);
        if (mon != IntPtr.Zero && GetMonitorInfoW(mon, ref mi)) hasMon = true;
      } else {
        sb.Append("null");
      }
    } else {
      sb.Append("null");
    }
    sb.Append(",\"mon\":");
    if (hasMon) {
      sb.Append("{\"left\":").Append(mi.rcMonitor.left)
        .Append(",\"top\":").Append(mi.rcMonitor.top)
        .Append(",\"right\":").Append(mi.rcMonitor.right)
        .Append(",\"bottom\":").Append(mi.rcMonitor.bottom)
        .Append(",\"workLeft\":").Append(mi.rcWork.left)
        .Append(",\"workTop\":").Append(mi.rcWork.top)
        .Append(",\"workRight\":").Append(mi.rcWork.right)
        .Append(",\"workBottom\":").Append(mi.rcWork.bottom).Append('}');
    } else {
      sb.Append("null");
    }
    sb.Append(",\"ledges\":[");
    bool first = true;
    int count = 0;
    EnumWindows((hwnd, lp) => {
      if (count >= 512) return false;
      if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || ((GetWindowLongW(hwnd, -20) & 0x80) != 0)) return true;
      uint pid;
      if (GetWindowThreadProcessId(hwnd, out pid) == 0 || pid == 0) return true;
      uint cloaked = 0;
      if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      RECT r;
      if (DwmGetWindowAttribute(hwnd, 9, out r, 16) != 0) return true;
      if (!first) sb.Append(',');
      first = false;
      count++;
      sb.Append("{\"visible\":true,\"pid\":").Append(pid)
        .Append(",\"id\":\"").Append(hwnd.ToInt64())
        .Append("\",\"left\":").Append(r.left)
        .Append(",\"top\":").Append(r.top)
        .Append(",\"right\":").Append(r.right)
        .Append(",\"bottom\":").Append(r.bottom).Append('}');
      return true;
    }, IntPtr.Zero);
    sb.Append("]}");
    return sb.ToString();
  }
}
"@
[NekoProbe]::Init()
[Console]::WriteLine("scale:" + [NekoProbe]::ReadScale())
[Console]::Out.Flush()
while ($true) {
  $cmd = [Console]::ReadLine()
  if ($null -eq $cmd -or $cmd -eq 'quit') { break }
  if ($cmd -eq 'poll') {
    [Console]::WriteLine([NekoProbe]::Poll())
    [Console]::Out.Flush()
  }
}
`;

let cachedFallbackScale = null;

function parseScalePct(pct) {
  return Number.isFinite(pct) && pct >= 50 && pct <= 500 ? pct / 100 : null;
}

export function primaryScale({forceFallback=false}={}) {
  if (process.platform!=='win32') return 1;
  const ffi=forceFallback ? null : process.getBuiltinModule?.('node:ffi');
  if (ffi?.dlopen) {
    const user=ffi.dlopen('user32.dll',{MonitorFromPoint:{arguments:['int64','uint32'],return:ptr}});
    const shell=ffi.dlopen('shcore.dll',{GetScaleFactorForMonitor:sig(ptr,ptr)});
    try {
      const value=Buffer.alloc(4);
      const monitor=user.functions.MonitorFromPoint(0n,1);
      if (!shell.functions.GetScaleFactorForMonitor(monitor,value)) return value.readInt32LE()/100 || 1;
      return 1;
    } finally { user.lib.close(); shell.lib.close(); }
  }
  // Never spawnSync a second PowerShell process on Node 22/24; reuse the async probe cache.
  return cachedFallbackScale ?? 1;
}

function createPsLedgeProbe(ownPids) {
  let latest=[], fullscreen=false, scale=cachedFallbackScale ?? 1;
  let closed=false, inFlight=false, lastDone=0, buf='', killTimer;
  const proc=spawn(psExe(),['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',unifiedProbePs],
    {windowsHide:true,env:psEnv(),stdio:['pipe','pipe','ignore']});
  const trigger=()=>{
    if (closed || inFlight || proc.exitCode!==null || !proc.stdin.writable) return;
    inFlight=true;
    try { proc.stdin.write('poll\n'); } catch { inFlight=false; }
  };
  proc.stdin.on('error',()=>{ inFlight=false; });
  proc.on('error',()=>{ closed=true; inFlight=false; });
  proc.on('close',()=>{
    closed=true; inFlight=false;
    if (killTimer) { clearTimeout(killTimer); killTimer=null; }
  });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data',chunk=>{
    buf+=chunk;
    let idx;
    while ((idx=buf.indexOf('\n'))!==-1) {
      const line=buf.slice(0,idx).trim();
      buf=buf.slice(idx+1);
      if (line.startsWith('scale:')) {
        const s=parseScalePct(Number.parseInt(line.slice(6),10));
        if (s) { scale=s; cachedFallbackScale=s; }
        continue;
      }
      inFlight=false;
      lastDone=Date.now();
      if (line.startsWith('{')) {
        try {
          const data=JSON.parse(line);
          const s=parseScalePct(data.scale);
          if (s) { scale=s; cachedFallbackScale=s; }
          latest=parseLedges(data.ledges,ownPids);
          fullscreen=isFullscreenApp({
            notificationState:data.ns,
            foreground:data.fg,
            monitor:data.mon,
            ownPids,
          });
        } catch { /* ignore malformed frame */ }
      } else if (line.startsWith('[')) {
        latest=parseLedges(line,ownPids);
      }
    }
  });
  trigger();
  return {
    read() {
      if (!closed && !inFlight && Date.now()-lastDone>=400) trigger();
      return latest;
    },
    isFullscreen() {
      if (!closed && !inFlight && Date.now()-lastDone>=400) trigger();
      return fullscreen;
    },
    getScale() {
      return scale;
    },
    close() {
      if (closed) return;
      closed=true;
      try { proc.stdin.end('quit\n'); } catch {}
      if (proc.exitCode===null) {
        killTimer=setTimeout(()=>{
          killTimer=null;
          try { if (proc.exitCode===null) proc.kill(); } catch {}
        },500);
        killTimer.unref?.();
      }
    }
  };
}

export function createLedgeProbe(ownPids,{forceFallback=false}={}) {
  if (process.platform!=='win32') return {read:()=>[],isFullscreen:()=>false,getScale:()=>1,close(){}};
  const ffi=forceFallback ? null : process.getBuiltinModule?.('node:ffi');
  if (!ffi?.dlopen) return createPsLedgeProbe(ownPids);
  const word=process.arch==='ia32'?'int32':'int64';
  const user=ffi.dlopen('user32.dll',{
    EnumWindows:sig(ptr,word), IsWindowVisible:sig(ptr), IsIconic:sig(ptr),
    GetWindowLongW:sig(ptr,'int32'), GetWindowThreadProcessId:sig(ptr,ptr),
    GetForegroundWindow:{arguments:[],return:ptr},
    GetWindowRect:sig(ptr,ptr),
    GetClassNameW:sig(ptr,ptr,'int32'),
    MonitorFromWindow:{arguments:[ptr,'uint32'],return:ptr},
    GetMonitorInfoW:sig(ptr,ptr),
  });
  const dwm=ffi.dlopen('dwmapi.dll',{DwmGetWindowAttribute:sig(ptr,'uint32',ptr,'uint32')});
  const shell32=ffi.dlopen('shell32.dll',{SHQueryUserNotificationState:sig(ptr)});
  const u=user.functions, attr=dwm.functions.DwmGetWindowAttribute;
  const out=Buffer.alloc(16);
  const monBuf=Buffer.alloc(40);
  const clsBuf=Buffer.alloc(256);
  const nsBuf=Buffer.alloc(4);
  const rows=[];
  const scale=primaryScale();
  const callback=user.lib.registerCallback(sig(ptr,word),hwnd=>{
    if (!u.IsWindowVisible(hwnd) || u.IsIconic(hwnd) || (u.GetWindowLongW(hwnd,-20)&0x80)) return 1;
    if (!u.GetWindowThreadProcessId(hwnd,out)) return 1;
    const pid=out.readUInt32LE();
    if (ownPids.includes(pid) || (!attr(hwnd,14,out,4) && out.readUInt32LE())) return 1;
    if (!attr(hwnd,9,out,16)) rows.push({visible:true,pid,id:String(hwnd),
      left:out.readInt32LE(0),top:out.readInt32LE(4),right:out.readInt32LE(8),bottom:out.readInt32LE(12)});
    return 1;
  });
  function probeFullscreen() {
    nsBuf.writeInt32LE(0,0);
    const ns=shell32.functions.SHQueryUserNotificationState(nsBuf)===0 ? nsBuf.readInt32LE(0) : 0;
    const fg=u.GetForegroundWindow();
    let foreground=null, monitor=null;
    if (fg && u.IsWindowVisible(fg) && !u.IsIconic(fg)) {
      u.GetWindowThreadProcessId(fg,out);
      const pid=out.readUInt32LE(0);
      const cloaked=!attr(fg,14,out,4) && out.readUInt32LE(0)!==0;
      if (u.GetWindowRect(fg,out)) {
        const len=u.GetClassNameW(fg,clsBuf,127);
        const className=len>0 ? clsBuf.toString('utf16le',0,len*2) : '';
        foreground={
          visible:true,pid,cloaked,className,
          style:u.GetWindowLongW(fg,-16),
          left:out.readInt32LE(0),top:out.readInt32LE(4),
          right:out.readInt32LE(8),bottom:out.readInt32LE(12),
        };
        const mon=u.MonitorFromWindow(fg,2);
        if (mon) {
          monBuf.fill(0);
          monBuf.writeInt32LE(40,0);
          if (u.GetMonitorInfoW(mon,monBuf)) {
            monitor={
              left:monBuf.readInt32LE(4),top:monBuf.readInt32LE(8),
              right:monBuf.readInt32LE(12),bottom:monBuf.readInt32LE(16),
              workLeft:monBuf.readInt32LE(20),workTop:monBuf.readInt32LE(24),
              workRight:monBuf.readInt32LE(28),workBottom:monBuf.readInt32LE(32),
            };
          }
        }
      }
    }
    return isFullscreenApp({notificationState:ns,foreground,monitor,ownPids});
  }
  return {
    read() {
      rows.length=0;
      u.EnumWindows(callback,word==='int32'?0:0n);
      return parseLedges(rows,ownPids);
    },
    isFullscreen:probeFullscreen,
    getScale:()=>scale,
    close() {
      user.lib.unregisterCallback(callback);
      user.lib.close();
      dwm.lib.close();
      shell32.lib.close();
    }
  };
}

// Only on a new desktop file. Ask Explorer's desktop list for the icon center.
// No process memory reads, shell interpolation or inventory of other files.
const locate=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
$n=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$e=[Windows.Automation.AutomationElement]
$scope=[Windows.Automation.TreeScope]
function ByClass($s){ New-Object Windows.Automation.PropertyCondition($e::ClassNameProperty,$s) }
foreach($class in 'Progman','WorkerW'){
  foreach($shell in $e::RootElement.FindAll($scope::Children,(ByClass $class))){
    $list=$shell.FindFirst($scope::Descendants,(ByClass 'SysListView32'))
    if(!$list){continue}
    foreach($name in $n,[IO.Path]::GetFileNameWithoutExtension($n)){
      $cond=New-Object Windows.Automation.PropertyCondition($e::NameProperty,$name)
      $item=$list.FindFirst($scope::Children,$cond)
      if($item){
        $r=$item.Current.BoundingRectangle
        [Console]::WriteLine(('{0},{1}' -f [int]($r.X+$r.Width/2),[int]($r.Y+$r.Height/2)))
        exit
      }
    }
  }
}
`;
export function locateIcon(name,signal) {
  if (process.platform!=='win32') return Promise.resolve(null);
  return new Promise(resolve=>{
    const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const {SystemRoot,TEMP,TMP}=process.env;
    const proc=spawn(exe,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',locate],
      {windowsHide:true,env:{SystemRoot,TEMP,TMP},stdio:['pipe','pipe','ignore'],timeout:3500,signal});
    let text='';
    proc.stdin.on('error',()=>{});
    proc.on('error',()=>resolve(null));
    proc.stdout.on('data',buf=>text+=buf);
    proc.on('close',()=>{
      const match=/^(-?\d+),(-?\d+)$/.exec(text.trim());
      resolve(match ? {x:+match[1],y:+match[2]} : null);
    });
    proc.stdin.end(Buffer.from(name).toString('base64')+'\n');
  });
}
