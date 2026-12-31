const {contextBridge,ipcRenderer,webUtils}=require('electron');
const listen=channel=>fn=>ipcRenderer.on(channel,(_event,value)=>fn(value));
contextBridge.exposeInMainWorld('neko',{
  geometry:()=>ipcRenderer.invoke('geometry'),
  onFrame:listen('frame'),onCursor:listen('cursor'),onVisibility:listen('visibility'),
  active:(id,stats)=>ipcRenderer.send('active',id,stats),
  pointer:(interactive,captured)=>ipcRenderer.send('pointer',interactive,captured),
  ready:()=>ipcRenderer.send('ready'),failed:()=>ipcRenderer.send('failed'),
  call:(route,data)=>{
    if (route==='vault/swallow' || ![
      'events-ticket','chat','memory/append','pet/express','pet/interact','vault/list','vault/spit','settings','mode',
      'agy/memory/status','agy/memory/search','agy/memory/sync','agy/memory/import'
    ].includes(route))
      throw Error('拒绝访问');
    return ipcRenderer.invoke('call',route,data);
  },
  returnToSidecar:()=>ipcRenderer.invoke('call','mode',{agyOverlay:false,desktopPet:false}),
  hideFor:(minutes=30)=>ipcRenderer.send('hide-for',Number(minutes)||30),
  keep:(offer,partition)=>ipcRenderer.invoke('call','vault/swallow',{offer,partition}),
  feed:(files,move,partition,operation_id)=>{
    const paths=files.map(file=>webUtils.getPathForFile(file));
    if (!paths.length || paths.some(p=>!p)) throw Error('请拖入本机文件。');
    return ipcRenderer.invoke('call','vault/swallow',{paths,partition,operation_id,mode:move?'move':'copy'});
  }
});
