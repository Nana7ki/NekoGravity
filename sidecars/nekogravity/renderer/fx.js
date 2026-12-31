import { clamp } from './springs.js';

const rand=(a,b)=>a+Math.random()*(b-a);
export function star(ctx,x,y,r,color) {
  ctx.save(); ctx.translate(x,y);
  ctx.fillStyle=color;
  ctx.beginPath(); ctx.moveTo(0,-r);
  for(let i=0;i<4;i++) {
    ctx.quadraticCurveTo(r*.12,-r*.12,r,0);
    ctx.rotate(Math.PI/2);
  }
  ctx.fill(); ctx.restore();
}
function shape(c,kind,r,color) {
  c.fillStyle=c.strokeStyle=color;
  c.lineCap='round'; c.lineWidth=r*.16;
  if(kind==='heart') {
    c.beginPath(); c.moveTo(0,r*.89);
    c.bezierCurveTo(-2*r,-r*.4,-.48*r,-1.37*r,0,-r*.52);
    c.bezierCurveTo(.48*r,-1.37*r,2*r,-r*.4,0,r*.89); c.fill();
  } else if(kind==='puff'||kind==='drop') {
    c.beginPath(); c.arc(0,0,r*.68,0,Math.PI); c.quadraticCurveTo(-r*.76,-r*.48,0,-r*(kind==='drop'?1.55:.78));
    c.quadraticCurveTo(.76*r,-.48*r,.68*r,0); c.fill();
  } else if(kind==='vein') {
    for(let i=0;i<4;i++) {
      c.beginPath(); c.moveTo(r,r*.23); c.quadraticCurveTo(.17*r,.15*r,.23*r,r);
      c.stroke(); c.rotate(Math.PI/2);
    }
  } else if(kind==='note'||kind==='z') {
    c.font='700 '+Math.round(1.7*r)+'px system-ui';
    c.fillText(kind==='z'?'Z':'♪',0,0);
  }
}

function drawCard(c,name) {
  const ext=/\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase();
  const color=({PDF:'#c24859',DOC:'#385fc0',DOCX:'#385fc0',XLSX:'#128366',
    PNG:'#9c52b4',JPG:'#9c52b4',ZIP:'#a95e17'})[ext]??'#6552b4';
  c.shadowColor='#18153942'; c.shadowBlur=12; c.shadowOffsetY=5;
  c.fillStyle='#fcfbff';
  c.beginPath(); c.roundRect(-87,-25,174,50,12); c.fill();
  c.shadowBlur=c.shadowOffsetY=0;
  c.strokeStyle='#46336032'; c.lineWidth=1; c.stroke();
  c.fillStyle=color;
  c.beginPath(); c.roundRect(-79,-17,43,34,7); c.fill();
  c.fillStyle='#ffffff48';
  c.beginPath(); c.moveTo(-47,-17); c.lineTo(-36,-6); c.lineTo(-47,-6); c.fill();
  c.textAlign='center'; c.textBaseline='middle';
  c.fillStyle='#fff'; c.font='bold 11px system-ui';
  c.fillText(ext?.slice(0,5)??'FILE',-57,2,35);
  c.textAlign='left'; c.fillStyle='#29263e'; c.font='600 14px "Microsoft YaHei",sans-serif';
  const chars=Array.from(name);
  let label=name;
  while (chars.length && c.measureText(label).width>105) {
    chars.pop();
    label=chars.join('')+'…';
  }
  c.fillText(label,-26,1);
}

export function wrapBubbleLines(ctx,text,maxWidth,maxLines=2) {
  const source=String(text??'').replace(/\r?\n+/g,' ').trim();
  if (!source) return [];
  const limit=Math.max(40,maxWidth);
  const chars=Array.from(source);
  const lines=[];
  let current='';
  let i=0;
  while (i<chars.length && lines.length<maxLines) {
    const ch=chars[i];
    const next=current+ch;
    if (!current || ctx.measureText(next).width<=limit) {
      current=next;
      i++;
    } else if (lines.length<maxLines-1) {
      lines.push(current);
      current='';
    } else {
      break;
    }
  }
  if (current) lines.push(current);
  if (i<chars.length && lines.length) {
    const lastChars=Array.from(lines[lines.length-1]);
    while (lastChars.length>1 && ctx.measureText(lastChars.join('')+'…').width>limit) lastChars.pop();
    lines[lines.length-1]=lastChars.join('')+'…';
  }
  return lines;
}

export class Effects {
  particles=[];
  next=0;
  constructor(canvas,{safeTopRight}={}) {
    this.canvas=canvas; this.c=canvas.getContext('2d'); this.safeTopRight=safeTopRight;
  }
  resize(view,dpr=globalThis.devicePixelRatio||1) {
    this.view=view;
    this.canvas.width=Math.round(view.width*dpr); this.canvas.height=Math.round(view.height*dpr);
    this.c.setTransform(dpr,0,0,dpr,0,0);
  }
  say(text,duration=1.8) { this.text=text; this.duration=duration; }
  startFeedCard(name,from) {
    this.card={name:this.filename(name),from,age:0,kind:'eating'};
  }
  startSpitCard(name,hint) {
    this.card={name:this.filename(name),age:0,kind:'spit_proud'};
    const place=['桌面','原目录','指定目录'].find(s=>hint===s || hint==='已放回'+s);
    if (place) this.say('已放回'+place,2.1);
  }
  filename(name) {
    return typeof name==='string' && name ? name.split(/[\\/]/).pop().slice(0,256)||'文件' : '文件';
  }
  previewCard(x,y,name) { this.hover={x,y,name:this.filename(name)}; }
  cardFrame(p,{mouth},dt) {
    const c=this.c,{width,height}=this.view;
    const scale=clamp((width-16)/174,.1,1);
    const radius=87*scale+6;
    const side=mouth.x<width/2?1:-1;
    const endX=clamp(mouth.x+side*width*.24,radius,width-radius);
    const draw=(x,y,size,angle,alpha)=>{
      c.save(); c.translate(x,y); c.rotate(angle); c.scale(size*scale,size*scale);
      c.globalAlpha=alpha; drawCard(c,this.card?.name??this.hover?.name??'文件'); c.restore();
    };
    const card=this.card;
    if (!card) {
      if (this.hover && ['feed_open','curious_peek'].includes(p.pose))
        draw(clamp(this.hover.x,radius,width-radius),clamp(this.hover.y-40,32,height-32),1,0,1);
      else this.hover=null;
      return;
    }
    this.hover=null;
    card.age+=dt;
    const feed=card.kind==='eating';
    const t=clamp(card.age/(feed ? .86 : .78));
    const u=feed ? t*t : 1-(1-t)**2;
    const origin=card.from??{x:endX,y:clamp(mouth.y+94,34,height-34)};
    card.source??={...mouth};
    const start=feed?origin:card.source;
    const end=feed?mouth:{x:endX,y:clamp(p.y-26,36,height-36)};
    const arc=4*t*(1-t)*Math.min(110,height*.19,Math.max(0,Math.min(start.y,end.y)-32));
    const bounce=feed?0:Math.sin(Math.PI*clamp((card.age-.78)/.28))*12;
    draw(start.x+(end.x-start.x)*u,start.y+(end.y-start.y)*u-arc-bounce,
      feed?1-u:.14+.86*u,side*(feed?-.13*(1-t):.22*Math.sin(t*Math.PI)),
      feed?clamp((1-t)*6):clamp((1.96-card.age)*4));
    if (card.age>=(feed ? .86 : 1.96)) this.card=null;
  }
  emit(kind,x,y,vx,vy,r,color,life=1.12,gravity=0) {
    if(this.particles.length>=96) return;
    this.particles.push({kind,x,y,vx,vy,r,gravity,life,age:0,color});
  }
  bubble(face,dt) {
    if(!this.text || (this.duration-=dt)<=0) return;
    const c=this.c;
    c.save();
    c.font='500 14px "Microsoft YaHei",sans-serif';
    const maxOuter=Math.max(108,Math.min(268,this.view.width-22));
    const lines=wrapBubbleLines(c,this.text,maxOuter-32,2);
    if (!lines.length) { c.restore(); return; }
    const textW=Math.max(...lines.map(line=>c.measureText(line).width));
    const w=Math.min(maxOuter,Math.ceil(textW)+32);
    const lineHeight=19;
    const h=lines.length===1 ? 39 : 20+lines.length*lineHeight;
    let x=clamp(face.x+face.gap*1.6,10,this.view.width-w-10);
    let y=clamp(face.top+10,12,this.view.height-h-16);
    const safe=this.view.safeTopRight??this.safeTopRight??{width:106,height:66};
    const left=safe.left??safe.x??this.view.width-safe.width;
    const bottom=safe.bottom??(safe.y??safe.top??0)+safe.height;
    if (x+w+12>left && y<bottom+12) {
      if (left>=w+22) x=left-w-12;
      else if (bottom+h+18<=this.view.height) y=bottom+12;
      else { c.restore(); return; }
    }
    c.globalAlpha=clamp(this.duration*5);
    c.fillStyle='rgba(252,249,255,.97)'; c.shadowColor='#14123542'; c.shadowBlur=18; c.shadowOffsetY=5;
    c.beginPath(); c.roundRect(x,y,w,h,16); c.fill(); c.shadowBlur=c.shadowOffsetY=0;
    const tx=clamp(face.x-x,14,w-23)+x;
    c.beginPath(); c.moveTo(tx,y+h-2); c.lineTo(tx-3,y+h+7); c.lineTo(tx+13,y+h-2); c.fill();
    c.fillStyle='#443561'; c.textBaseline='middle';
    const startY=y+h/2-((lines.length-1)*lineHeight)/2;
    lines.forEach((line,idx)=>c.fillText(line,x+16,startY+idx*lineHeight));
    c.restore();
  }
  render(p,face,dt) {
    const {x,y,gap:g,top}=face, {pose,t}=p, c=this.c;
    const s=clamp(p.scale,.5,1.35);
    c.clearRect(0,0,this.view.width,this.view.height);
    if (p.filePointer) this.previewCard(p.filePointer.x,p.filePointer.y,p.filePointer.name);
    if(p.revision!==this.last) {
      this.last=p.revision;
      this.next=0;
      const file=p.fileEvent;
      // A preview can pre-stage its own card. An ordinary proud tap has no
      // receipt and must neither create a file nor inherit the previous one.
      if (!this.card || this.card.kind!==pose || this.card.age>0) {
        if (pose==='eating') this.startFeedCard(file?.fileName??file?.name??this.hover?.name,this.hover);
        else if (pose==='spit_proud' && file) this.startSpitCard(file.fileName??file.name,file.restoreHint);
        else this.card=null;
      }
    }
    if(t>this.next) {
      this.next=t+.21;
      if(pose==='petting'||pose==='coaxed') {
        const note=Math.random()<.32;
        this.emit(note?'note':'heart',x+rand(-1.7,1.7)*g,top+g,rand(-30,30),-55,rand(8,15)*s,note?'#e4c3ff':'#ff81af',1.35);
      } else if(pose==='error_sweat') this.emit('drop',x+1.32*g,y-g,20,12,10*s,'#83dfff',.79,135);
      else if(pose==='annoyed') this.emit('puff',x+1.12*g,y,40,-38,14*s,'#fff4fe',.73);
      else if(pose==='sleeping') {
        this.next=t+.55;
        this.emit('z',x+g,y-g,15,-39,14*s,'#b1bdfd',2.3);
      }
    }
    if(pose==='annoyed') {
      c.save(); c.translate(x+1.07*g,y-1.15*g); shape(c,'vein',14*s,'#ff7d90'); c.restore();
    }
    for(let i=this.particles.length-1;i>=0;i--) {
      const b=this.particles[i];
      b.age+=dt;
      if(b.age>=b.life) {this.particles.splice(i,1);continue;}
      b.vy+=dt*b.gravity; b.y+=dt*b.vy; b.x+=dt*b.vx;
      c.save(); c.translate(b.x+Math.sin(b.age*6)*3,b.y);
      c.globalAlpha=Math.sin(Math.PI*b.age/b.life);
      c.rotate(.2*Math.sin(b.age*4));
      shape(c,b.kind,b.r,b.color);
      c.restore();
    }
    this.cardFrame(p,face,dt);
    this.bubble(face,dt);
  }
}
