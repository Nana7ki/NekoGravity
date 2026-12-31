import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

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

const sig=(...args)=>({arguments:args,return:'int32'});
const ptr='pointer';

function psEnv() {
  const {SystemRoot,TEMP,TMP}=process.env;
  return {SystemRoot,TEMP,TMP};
}
function psExe() {
  return path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
}

const scalePs=String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NekoScale {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int x, y; }
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(PT pt, uint flags);
  [DllImport("shcore.dll")] public static extern int GetScaleFactorForMonitor(IntPtr mon, out int scale);
  public static int Read() {
    var m = MonitorFromPoint(new PT(), 1);
    int s;
    return GetScaleFactorForMonitor(m, out s) == 0 && s > 0 ? s : 100;
  }
}
"@
[Console]::WriteLine([NekoScale]::Read())
`;

const ledgePs=String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class NekoLedges {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int left, top, right, bottom; }
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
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
  public static string Poll() {
    var sb = new StringBuilder(2048);
    sb.Append('[');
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
    sb.Append(']');
    return sb.ToString();
  }
}
"@
[NekoLedges]::Init()
while ($true) {
  $cmd = [Console]::ReadLine()
  if ($null -eq $cmd -or $cmd -eq 'quit') { break }
  if ($cmd -eq 'poll') {
    [Console]::WriteLine([NekoLedges]::Poll())
    [Console]::Out.Flush()
  }
}
`;

let cachedFallbackScale;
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
  if (cachedFallbackScale!=null) return cachedFallbackScale;
  try {
    const r=spawnSync(psExe(),['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',scalePs],
      {windowsHide:true,env:psEnv(),encoding:'utf8',timeout:3000});
    const pct=Number.parseInt((r.stdout||'').trim(),10);
    cachedFallbackScale=(Number.isFinite(pct) && pct>=50 && pct<=500) ? pct/100 : 1;
  } catch { cachedFallbackScale=1; }
  return cachedFallbackScale;
}

function createPsLedgeProbe(ownPids) {
  let latest=[], closed=false, inFlight=false, lastDone=0, buf='', killTimer;
  const proc=spawn(psExe(),['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',ledgePs],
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
      inFlight=false;
      lastDone=Date.now();
      if (line.startsWith('[')) latest=parseLedges(line,ownPids);
    }
  });
  trigger();
  return {
    read() {
      if (!closed && !inFlight && Date.now()-lastDone>=400) trigger();
      return latest;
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
  if (process.platform!=='win32') return {read:()=>[],close(){}};
  const ffi=forceFallback ? null : process.getBuiltinModule?.('node:ffi');
  if (!ffi?.dlopen) return createPsLedgeProbe(ownPids);
  const word=process.arch==='ia32'?'int32':'int64';
  const user=ffi.dlopen('user32.dll',{
    EnumWindows:sig(ptr,word), IsWindowVisible:sig(ptr), IsIconic:sig(ptr),
    GetWindowLongW:sig(ptr,'int32'), GetWindowThreadProcessId:sig(ptr,ptr)
  });
  const dwm=ffi.dlopen('dwmapi.dll',{DwmGetWindowAttribute:sig(ptr,'uint32',ptr,'uint32')});
  const u=user.functions, attr=dwm.functions.DwmGetWindowAttribute;
  const out=Buffer.alloc(16);
  const rows=[];
  const callback=user.lib.registerCallback(sig(ptr,word),hwnd=>{
    if (!u.IsWindowVisible(hwnd) || u.IsIconic(hwnd) || (u.GetWindowLongW(hwnd,-20)&0x80)) return 1;
    if (!u.GetWindowThreadProcessId(hwnd,out)) return 1;
    const pid=out.readUInt32LE();
    if (ownPids.includes(pid) || (!attr(hwnd,14,out,4) && out.readUInt32LE())) return 1;
    if (!attr(hwnd,9,out,16)) rows.push({visible:true,pid,id:String(hwnd),
      left:out.readInt32LE(0),top:out.readInt32LE(4),right:out.readInt32LE(8),bottom:out.readInt32LE(12)});
    return 1;
  });
  return {
    read() {
      rows.length=0;
      u.EnumWindows(callback,word==='int32'?0:0n);
      return parseLedges(rows,ownPids);
    },
    close() { user.lib.unregisterCallback(callback); user.lib.close(); dwm.lib.close(); }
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
