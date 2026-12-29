import { mountCompanion } from './companion.js';

const host=window.neko;
const params=new URLSearchParams(location.search);
let stream,version=0,retry;
async function subscribe(partition) {
  const seq=++version;
  clearTimeout(retry);
  stream?.close();
  function reconnect() {
    if (seq!==version) return;
    stream?.close();
    retry=setTimeout(()=>subscribe(partition),1200);
  }
  try {
    const {ticket}=await host.call('events-ticket',{partition});
    if (seq!==version) return;
    stream=new EventSource('/api/events?ticket='+encodeURIComponent(ticket));
    stream.onmessage=e=>{ if (seq===version) pet.receive(JSON.parse(e.data)); };
    stream.onerror=reconnect;
  } catch { reconnect(); }
}
let pet;
try {
  pet=await mountCompanion({host,frame:await host.geometry(),height:Number(params.get('height'))||320,
    mediaBase:params.get('fixtures')==='1'?'/fixtures/art_webm/':undefined,
    rpc:(route,data)=>route==='subscribe'?subscribe(data.partition):host.call(route,data)});
  host.onFrame(pet.layout);
  host.onCursor(pet.cursor);
  host.onVisibility(pet.visibility);
  await subscribe('chat');
  host.ready();
  window.addEventListener('pagehide',()=>{ ++version; clearTimeout(retry); stream?.close(); pet.dispose(); });
} catch { pet?.dispose(); host.failed(); }
