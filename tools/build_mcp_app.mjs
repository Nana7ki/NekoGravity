import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root=path.resolve(import.meta.dirname,'..');
const src=path.join(root,'mcp','app_src');
const nodePaths=[
  path.join(root,'node_modules'),
  ...(process.env.NODE_PATH||'').split(path.delimiter).filter(Boolean)
].map(dir=>path.resolve(dir));
const require=createRequire(import.meta.url);
const esbuildDir=nodePaths.map(dir=>path.join(dir,'esbuild')).find(dir=>fs.existsSync(path.join(dir,'package.json')));
if (!esbuildDir) throw Error('Install esbuild locally or provide its parent directory in NODE_PATH');
const esbuild=require(esbuildDir);
const {outputFiles}=await esbuild.build({
  entryPoints:[path.join(src,'app.mjs')],nodePaths,write:false,bundle:true,
  format:'iife',platform:'browser',target:'es2022',minify:true,charset:'utf8',
  supported:{'inline-script':true},legalComments:'inline'
});
const template=fs.readFileSync(path.join(src,'index.html'),'utf8');
const marker='<!-- APP_BUNDLE -->';
if (template.split(marker).length!==2) throw new Error('Expected a single APP_BUNDLE marker');
const html=template.replace(marker,()=>'<script>'+outputFiles[0].text+'</script>');
const size=Buffer.byteLength(html);
if (size>=1024*1024 || /<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=/i.test(html))
  throw new Error('Expected a self-contained MCP App under 1 MiB');
fs.writeFileSync(path.join(root,'mcp','app.html'),html);
console.log('Built mcp/app.html ('+size+' bytes, '+(size/1024).toFixed(1)+' KiB)');
