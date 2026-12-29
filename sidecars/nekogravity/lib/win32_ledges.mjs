import { spawn } from 'node:child_process';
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
export function primaryScale() {
  if (process.platform!=='win32') return 1;
  const ffi=process.getBuiltinModule?.('node:ffi');
  if (!ffi?.dlopen) return 1;
  const user=ffi.dlopen('user32.dll',{MonitorFromPoint:{arguments:['int64','uint32'],return:ptr}});
  const shell=ffi.dlopen('shcore.dll',{GetScaleFactorForMonitor:sig(ptr,ptr)});
  try {
    const value=Buffer.alloc(4);
    const monitor=user.functions.MonitorFromPoint(0n,1);
    if (!shell.functions.GetScaleFactorForMonitor(monitor,value)) return value.readInt32LE()/100 || 1;
    return 1;
  } finally { user.lib.close(); shell.lib.close(); }
}

export function createLedgeProbe(ownPids) {
  if (process.platform!=='win32') return {read:()=>[],close(){}};
  const ffi=process.getBuiltinModule?.('node:ffi');
  if (!ffi?.dlopen) return {read:()=>[],close(){}};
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
