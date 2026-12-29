// node sidecars/nekogravity/renderer/preview_server.mjs [port] [--fixtures]
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { resolve, extname } from 'node:path';
import { checkChain } from '../../../lib/redactor.mjs';
import { serveMedia, safeTarget, sameOrigin } from '../lib/media_serve.mjs';

const renderer=import.meta.dirname;
const root=resolve(renderer,'../../..');
const skin=resolve(root,'skins/gemini-chibi');
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.webp':'image/webp'};

function locate(path) {
  if (path==='/') return resolve(renderer,'stage_preview.html');
  const page=path.match(/^\/(?:(?:sidecars\/nekogravity\/)?renderer\/)?(stage_preview\.(?:html|css|js)|(?:behavior|fx|rig|video_rig|sky|springs)\.js)$/);
  if (page) return resolve(renderer,page[1]);
  const layer=path.match(/^\/skins\/gemini-chibi\/(skin\.json|art\/(?:rig\.json|(?:(?:blink|cut|under|tail)\/)?[a-z_]+\.webp))$/);
  if (layer) return resolve(skin,layer[1]);
}

export function createPreviewServer({fixturesDir=process.env.NEKOGRAVITY_FIXTURES_DIR}={}) {
  return createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const port=req.socket.localPort;
      if (!['127.0.0.1:'+port,'localhost:'+port].includes(req.headers.host) ||
          !sameOrigin(req) || !safeTarget(req.url)) return res.writeHead(403).end();
      if (serveMedia(req,res,{fixturesDir})) return;
      if (!['HEAD','GET'].includes(req.method)) return res.writeHead(405).end();
      const file=locate(req.url.split('?')[0]);
      const info=file && checkChain(file,true);
      if (!info?.isFile()) return res.writeHead(404).end();
      res.writeHead(200,{'Content-Type':types[extname(file)],'Content-Length':info.size});
      if (req.method==='HEAD') return res.end();
      const stream=createReadStream(file);
      res.once('close',()=>stream.destroy());
      stream.on('error',()=>res.destroy()).pipe(res);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(404).end();
    }
  });
}

if (import.meta.main) {
  const args=process.argv.slice(2);
  const fixturesDir=args.includes('--fixtures')?resolve(root,'out/m1_fixtures'):process.env.NEKOGRAVITY_FIXTURES_DIR;
  const server=createPreviewServer({fixturesDir});
  server.listen(Number(args.find(arg=>!arg.startsWith('--'))??4176),'127.0.0.1',()=>{
    console.log('NekoGravity  http://127.0.0.1:'+server.address().port+'/stage_preview.html'+(fixturesDir?'?fixtures=1':''));
  });
}
