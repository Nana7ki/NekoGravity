import fs from 'node:fs';
import path from 'node:path';
import { checkChain, safeName } from '../../../lib/redactor.mjs';

const skins=path.resolve(import.meta.dirname,'../../../skins');
const media=/^\/(?:skins\/([a-zA-Z0-9_-]+)|fixtures)\/art_webm\/(manifest\.json|[a-zA-Z0-9_-]+\.webm)$/;

// Check the original request target, before URL parsing can remove dot segments.
export function safeTarget(target) {
  const raw=target.split('?')[0];
  return raw.startsWith('/') && !/(?:\/\/|\\|%|#|[\x00-\x20]|\.\.|\/\.(?:\/|$))/.test(raw);
}

export function sameOrigin(req) {
  const {host,origin,'sec-fetch-site':site}=req.headers;
  return (!origin || origin===(req.socket?.encrypted?'https://':'http://')+host)
    && (!site || site==='same-origin' || site==='none');
}

function byteRange(header,size) {
  const match=/^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !(match[1] || match[2]) || !size) return null;
  const start=match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const end=match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
  return start<=end ? {start,end} : null;
}

// Returns false only for routes belonging to another handler. A query parameter
// can select an enabled fixture, but cannot enable access to local test files.
export function serveMedia(req,res,{fixturesDir,skinsDir=skins}={}) {
  const raw=req.url.split('?')[0];
  if (!raw.startsWith('/fixtures/') && !raw.startsWith('/skins/')) return false;
  const stop=(status,headers={})=>{
    res.writeHead(status,{'Content-Length':0,...headers}).end();
    return true;
  };
  if (!safeTarget(req.url) || !sameOrigin(req)) return stop(403);
  const match=media.exec(raw);
  if (!match) return raw.startsWith('/fixtures/') || raw.includes('/art_webm/') ? stop(404) : false;
  const [,skin,name]=match;
  if (!skin && !fixturesDir) return stop(404);
  if (!['GET','HEAD'].includes(req.method)) return stop(405,{Allow:'GET, HEAD'});
  let fd;
  try {
    const dir=skin ? path.join(skinsDir,safeName(skin),'art_webm')
      : path.basename(fixturesDir)==='art_webm' ? fixturesDir : path.join(fixturesDir,'art_webm');
    const file=path.join(dir,safeName(name));
    const info=checkChain(file,true);
    if (!info?.isFile()) return stop(404);
    fd=fs.openSync(file,'r');
    const {size,dev,ino,nlink,mtimeMs}=fs.fstatSync(fd);
    if (info.dev!==dev || info.ino!==ino || nlink!==1) return stop(403);
    const etag=`W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
    const headers={
      'Content-Type':name==='manifest.json'?'application/json; charset=utf-8':'video/webm',
      'Accept-Ranges':'bytes','Cache-Control':'private, max-age=86400','ETag':etag,
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'
    };
    const partial=req.headers.range!==undefined;
    const inm=req.headers['if-none-match'];
    if (!partial && typeof inm==='string' && inm.split(',').some(t=>t.trim()===etag || t.trim()==='*')) {
      res.writeHead(304,{
        'Cache-Control':headers['Cache-Control'],'ETag':etag,
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'
      }).end();
      return true;
    }
    const range=partial ? byteRange(req.headers.range,size) : {start:0,end:size-1};
    if (!range) return stop(416,{...headers,'Content-Range':'bytes */'+size});
    const {start,end}=range;
    if (partial) headers['Content-Range']='bytes '+start+'-'+end+'/'+size;
    res.writeHead(partial?206:200,{...headers,'Content-Length':end-start+1});
    if (req.method==='HEAD' || !size) res.end();
    else {
      const stream=fs.createReadStream(file,{fd,start,end});
      fd=undefined; // stream owns this exact, checked descriptor until close
      res.once('close',()=>stream.destroy());
      stream.on('error',()=>res.destroy()).pipe(res);
    }
    return true;
  } catch {
    if (!res.headersSent) return stop(404);
    res.destroy();
    return true;
  } finally {
    if (fd!==undefined) fs.closeSync(fd);
  }
}
