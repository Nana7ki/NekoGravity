// A deterministic landscape redrawn only on resize.
import {star} from './fx.js';
export function paintSky(canvas,w,h,dpr) {
  canvas.width=Math.round(w*dpr); canvas.height=Math.round(h*dpr);
  const c=canvas.getContext('2d');
  c.scale(dpr,dpr);
  let seed=13945;
  function noise() {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/4294967296;
  }
  const fill=(y,b,colors)=>{
    const grad=c.createLinearGradient(0,y,0,b);
    colors.forEach(([v,col])=>grad.addColorStop(v,col));
    c.fillStyle=grad;c.fillRect(0,y,w,b-y);
  };
  fill(0,h,[[0,'#11142e'],[.32,'#24295b'],[.59,'#5652a0'],[.73,'#ae85cd'],[.83,'#ffc8b3'],[1,'#443477']]);
  function glow(x,y,r,rgb) {
    const g=c.createRadialGradient(x,y,0,x,y,r);
    g.addColorStop(0,rgb+'72'); g.addColorStop(1,rgb+'00');
    c.fillStyle=g; c.fillRect(x-r,y-r,2*r,2*r);
  }
  glow(.18*w,.45*h,.45*w,'#345baf');
  glow(.77*w,.61*h,.38*w,'#ba73f9');
  // Long translucent veils of aurora over the ridge.
  c.globalCompositeOperation='screen';
  for(let i=0;i<190;i++) {
    const f=i/190;
    c.beginPath();c.moveTo(-5,h*(.64-.37*f));
    c.bezierCurveTo(.24*w,h*(.24+.07*f),.66*w,h*(.67-.18*f),w+3,h*(.18-.23*f));
    c.strokeStyle='rgba(97,159,243,'+.009*(1-f)**2+')';
    c.lineWidth=3;c.stroke();
  }
  c.globalCompositeOperation='source-over';
  for(let i=0;i<w*h/1200;i++) {
    const x=noise()*w,y=noise()*h*.76,r=noise()**4;
    c.globalAlpha=.24+noise()*.67;
    if(r>.978) {
      glow(x,y,10,'#c0dcff'); star(c,x,y,3+noise()*4,'#f9eafe');
    } else {
      c.fillStyle='#f2ebff'; c.beginPath(); c.arc(x,y,.3+r*.86,0,Math.PI*2); c.fill();
    }
  }
  c.globalAlpha=1;
  for(const [x,y,r] of [[.24,.22,.09],[.85,.35,.14],[.16,.51,.05]]) {
    const g=c.createLinearGradient(w*x,h*y,w*(x+r),h*(y-r*.57));
    g.addColorStop(0,'#f5e4ffbd');g.addColorStop(1,'#e9e6ff00');
    c.strokeStyle=g;c.beginPath();c.moveTo(w*x,h*y);c.lineTo(w*(x+r),h*(y-r*.57));c.stroke();
    star(c,w*x,h*y,2.3,'white');
  }
  const horizon=.826*h;
  fill(horizon,h,[[0,'#e597c6'],[.25,'#756cae'],[1,'#202347']]);
  for(let i=0;i<830;i++) {
    const n=noise(), y=horizon+n*(h-horizon);
    c.fillStyle=noise()<.5?'#fff0fd26':'#46427d34';
    c.fillRect(w*noise(),y,(3+noise()*38)*(.5+n),.5+noise()*.9);
  }
  function hills(level,base,amplitude,paint) {
    c.beginPath(); c.moveTo(0,base);
    let v=0;
    for(let x=0;x<=w+4;x+=3) {
      const u=x/w;
      v=.84*v+noise()-.5;
      const ridge=.44*Math.sin(u*17+level)+.18*Math.sin(u*38+level)+.08*Math.sin(u*97+level);
      const high=(Math.abs(u-.53)*1.45+.3+ridge*.55+v*.062)*amplitude;
      c.lineTo(x,base-high);
    }
    c.lineTo(w,base);c.closePath();c.fillStyle=paint;c.fill();
  }
  hills(2,horizon,h*.13,'#6860a2');
  hills(9,horizon,h*.097,'#494582');
  hills(12,horizon+2,h*.069,'#363268');
  for(const side of [0,1]) {
    c.save();
    if(side){c.translate(w,0);c.scale(-1,1);}
    c.fillStyle='#1c2044';
    c.beginPath(); c.moveTo(0,h*.77); c.quadraticCurveTo(.115*w,h*.864,.31*w,h*.893);
    c.lineTo(0,h*.93); c.fill();
    for(let i=0;i<210;i++) {
      const x=noise()*.235*w, k=1-x/(w*.245);
      const y=h*(.895-.06*k), size=(.02+.127*noise())*h*k;
      for(let j=0;j<4;j++) {
        const a=y-size+j*size*.19, b=size*(.06+j*.027);
        c.beginPath();c.moveTo(x,a);c.lineTo(x+b,a+size*.42);c.lineTo(x-b,a+size*.42);c.fill();
      }
    }
    c.restore();
  }
  fill(.89*h,h,[[0,'#12142d00'],[1,'#0d10269c']]);
}
