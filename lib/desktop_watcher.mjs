import fs from 'node:fs';
import path from 'node:path';
import { attributes, checkPath } from './redactor.mjs';

export class DesktopWatcher {
  constructor(dir,onFile) {
    this.dir = checkPath(dir,true);
    this.onFile = onFile;
    this.seen = this.snapshot();
    this.watcher = fs.watch(this.dir,{persistent:false},()=>{
      clearTimeout(this.timer);
      this.timer = setTimeout(()=>this.scan(),160);
    });
    this.watcher.on('error',()=>this.close());
  }
  snapshot() {
    const files = new Set();
    for (const e of fs.readdirSync(checkPath(this.dir,true),{withFileTypes:true})) {
      if (!e.isFile() || /^(?:[.~]|desktop\.ini$|thumbs\.db$)|\.(?:tmp|temp|crdownload|part|download|partial|swp|bak)$/i.test(e.name)) continue;
      try {
        const file = checkPath(path.join(this.dir,e.name));
        if (!(attributes(file)&6)) files.add(e.name);
      } catch { /* removed, locked or sensitive */ }
    }
    return files;
  }
  scan() {
    let now;
    try { now = this.snapshot(); } catch { return; }
    const old = this.seen;
    this.seen = now;
    for (const name of now) if (!old.has(name)) this.onFile(name);
  }
  close() { clearTimeout(this.timer); this.watcher.close(); }
}
