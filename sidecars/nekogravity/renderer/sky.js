// A deterministic landscape redrawn on resize or time-of-day shift.
import { star } from './fx.js';

export const SKY_THEMES = ['auto', 'night', 'dawn', 'day', 'dusk'];
export const SKY_THEME_LABELS = {
  auto: '昼夜流转',
  night: '星夜',
  dawn: '晨曦',
  day: '晴昼',
  dusk: '晚霞',
};

const PALETTES = {
  night: {
    sky: [[0,'#11142e'],[.32,'#24295b'],[.59,'#5652a0'],[.73,'#ae85cd'],[.83,'#ffc8b3'],[1,'#443477']],
    glows: [[.18,.45,.45,'#345baf'],[.77,.61,.38,'#ba73f9']],
    veil: 'rgba(97,159,243,',
    veilAlpha: .009,
    stars: 1,
    meteors: true,
    water: [[0,'#e597c6'],[.25,'#756cae'],[1,'#202347']],
    shimmer: ['#fff0fd26','#46427d34'],
    hills: ['#6860a2','#494582','#363268'],
    woods: '#1c2044',
    vignette: [[0,'#12142d00'],[1,'#0d10269c']],
  },
  dawn: {
    sky: [[0,'#2b3368'],[.28,'#5b5c9e'],[.54,'#b57eb8'],[.74,'#f4a79e'],[.86,'#ffe1bd'],[1,'#7d5a8a']],
    glows: [[.74,.74,.44,'#ffd7a3'],[.22,.36,.42,'#8fa8ff']],
    veil: 'rgba(255,212,188,',
    veilAlpha: .007,
    stars: .35,
    meteors: false,
    water: [[0,'#f9c2a8'],[.28,'#a37ba8'],[1,'#383361']],
    shimmer: ['#fff6e834','#5f4c852e'],
    hills: ['#85689b','#665083','#493b6b'],
    woods: '#2a2448',
    vignette: [[0,'#1a173300'],[1,'#18152f66']],
  },
  day: {
    sky: [[0,'#2c6eb8'],[.34,'#5aa1df'],[.64,'#97cef2'],[.82,'#d7eefc'],[1,'#8cb8dc']],
    glows: [[.78,.22,.36,'#fff8d6'],[.24,.52,.44,'#d9f2ff']],
    veil: 'rgba(255,255,255,',
    veilAlpha: .011,
    stars: 0,
    meteors: false,
    water: [[0,'#b4def7'],[.32,'#6ba5d6'],[1,'#2d5585']],
    shimmer: ['#ffffff42','#33609128'],
    hills: ['#6898c4','#4c7da9','#38638c'],
    woods: '#244564',
    vignette: [[0,'#142a4400'],[1,'#11243b54']],
  },
  dusk: {
    sky: [[0,'#1f204d'],[.28,'#56397d'],[.55,'#a9598d'],[.74,'#e8847c'],[.85,'#ffc58f'],[1,'#54376d']],
    glows: [[.26,.74,.46,'#ffb07a'],[.78,.32,.4,'#b678e8']],
    veil: 'rgba(255,176,142,',
    veilAlpha: .008,
    stars: .28,
    meteors: false,
    water: [[0,'#f29b85'],[.28,'#855387'],[1,'#29204a']],
    shimmer: ['#ffe8cf30','#4d2f6333'],
    hills: ['#754f85','#563b6e','#3b2956'],
    woods: '#21183b',
    vignette: [[0,'#16112d00'],[1,'#120e267d']],
  },
};

export function resolveSkyTheme(pref = 'auto', hour = new Date().getHours()) {
  if (Object.hasOwn(PALETTES, pref)) return pref;
  const h = ((Number(hour) % 24) + 24) % 24;
  if (h >= 5 && h < 8) return 'dawn';
  if (h >= 8 && h < 17) return 'day';
  if (h >= 17 && h < 20) return 'dusk';
  return 'night';
}

export function paintSky(canvas,w,h,dpr,theme='auto',hour) {
  canvas.width=Math.round(w*dpr); canvas.height=Math.round(h*dpr);
  const c=canvas.getContext('2d');
  c.scale(dpr,dpr);
  const resolved=resolveSkyTheme(theme,hour);
  const pal=PALETTES[resolved];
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
  fill(0,h,pal.sky);
  function glow(x,y,r,rgb) {
    const g=c.createRadialGradient(x,y,0,x,y,r);
    g.addColorStop(0,rgb+'72'); g.addColorStop(1,rgb+'00');
    c.fillStyle=g; c.fillRect(x-r,y-r,2*r,2*r);
  }
  for (const [gx,gy,gr,col] of pal.glows) glow(gx*w,gy*h,gr*w,col);
  // Long translucent veils of aurora / clouds over the ridge.
  c.globalCompositeOperation='screen';
  for(let i=0;i<190;i++) {
    const f=i/190;
    c.beginPath();c.moveTo(-5,h*(.64-.37*f));
    c.bezierCurveTo(.24*w,h*(.24+.07*f),.66*w,h*(.67-.18*f),w+3,h*(.18-.23*f));
    c.strokeStyle=pal.veil+(pal.veilAlpha*(1-f)**2)+')';
    c.lineWidth=3;c.stroke();
  }
  c.globalCompositeOperation='source-over';
  if (pal.stars > 0) {
    const starCount=Math.floor((w*h/1200)*pal.stars);
    for(let i=0;i<starCount;i++) {
      const x=noise()*w,y=noise()*h*(pal.stars<1 ? .52 : .76),r=noise()**4;
      c.globalAlpha=(.24+noise()*.67)*(pal.stars<1 ? .7 : 1);
      if(r>.978) {
        glow(x,y,10,'#c0dcff'); star(c,x,y,3+noise()*4,'#f9eafe');
      } else {
        c.fillStyle='#f2ebff'; c.beginPath(); c.arc(x,y,.3+r*.86,0,Math.PI*2); c.fill();
      }
    }
    c.globalAlpha=1;
  }
  if (pal.meteors) {
    for(const [x,y,r] of [[.24,.22,.09],[.85,.35,.14],[.16,.51,.05]]) {
      const g=c.createLinearGradient(w*x,h*y,w*(x+r),h*(y-r*.57));
      g.addColorStop(0,'#f5e4ffbd');g.addColorStop(1,'#e9e6ff00');
      c.strokeStyle=g;c.beginPath();c.moveTo(w*x,h*y);c.lineTo(w*(x+r),h*(y-r*.57));c.stroke();
      star(c,w*x,h*y,2.3,'white');
    }
  }
  const horizon=.826*h;
  fill(horizon,h,pal.water);
  for(let i=0;i<830;i++) {
    const n=noise(), y=horizon+n*(h-horizon);
    c.fillStyle=noise()<.5?pal.shimmer[0]:pal.shimmer[1];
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
  hills(2,horizon,h*.13,pal.hills[0]);
  hills(9,horizon,h*.097,pal.hills[1]);
  hills(12,horizon+2,h*.069,pal.hills[2]);
  for(const side of [0,1]) {
    c.save();
    if(side){c.translate(w,0);c.scale(-1,1);}
    c.fillStyle=pal.woods;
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
  fill(.89*h,h,pal.vignette);
  return resolved;
}
