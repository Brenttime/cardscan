// Secondary proposal for upright, light full-bleed cards with a dark footer.
// Detect the long, straight transition above the imprint, not artwork contours.
export function propose(data, w, h) {
  const n = 384, l = new Uint8Array(n*n);
  for (let i=0;i<l.length;i++) l[i]=(data[i*4]+2*data[i*4+1]+data[i*4+2])>>2;
  let best=null, score=0;
  for(let y=24;y<n-5;y++){
    let a=0,last=-6,count=0;
    for(let x=2;x<n-1;x++){
      const i=y*n+x;
      if(x<n-2 && l[i-4*n]>150 && l[i-3*n]>145 && l[i+3*n]<132 && l[i-3*n]-l[i+3*n]>72){
        if(x-last>10){a=x;count=0;}
        last=x;count++;
      } else if(x-last===11 || x===n-2){
        const width=last-a+1, height=width*w/h*1.28;
        if(width<22 || count<width*.64 || count<=score || height<38 || y-height<1 || y+height*.09>=n)continue;
        let paper=0,edge=0;
        for(let j=1;j<=10;j++){
          const row=Math.round(y-height*j/11)*n;
          for(let k=1;k<=9;k++)if(l[row+a+Math.round(width*k/10)]>156)paper++;
          if(a>3 && last<n-4 && (l[row+a+3]-l[row+a-3]>38 || l[row+last-3]-l[row+last+3]>38))edge++;
        }
        if(paper<58 || edge<5)continue;
        score=count;best={x:a*w/n,y:y*h/n,width:width*w/n};
      }
    }
  }
  return best;
}

// Fit four straight edges by maximizing contrast across the central span.
// No perspective extrapolation beyond the source frame is accepted.
export function refine(data,w,h,p){
  const line = (vertical, c, b, length, rad, sign) => {
    let best = 0, fit = null;
    const gap = Math.max(1, Math.round(length * .004));
    const stride = vertical ? 4 : 4 * w, across = vertical ? 4 * w : 4;
    // All translations of a slope use the same contrast profile. Sample
    // each possible integer position once per scanline, then slide along
    // the profile. Include the entire sweep: |slope*t| <= .06 * .4 * length.
    const origin = Math.floor(b) - rad - Math.ceil(.024 * length) - 2;
    const pitch = 2 * (rad + Math.ceil(.024 * length) + 3);
    const profile = new Float32Array(49 * pitch);
    const scores = new Float64Array(2 * rad + 1);
    const contrast = (a, z) => Math.min(110, Math.max(-45, sign * (data[a] - data[z])));
    for (let j = -24; j <= 24; j++) {
      const row = Math.round(c + j * length / 60) * across + 1;
      const base = (j + 24) * pitch;
      for (let i = 0; i < pitch; i++) {
        const k = row + (origin + i) * stride;
        profile[base + i] = contrast(k + gap * stride, k - gap * stride);
      }
    }
    for (let slope = -.06; slope < .061; slope += .005) {
      scores.fill(0);
      for (let j = -24; j <= 24; j++) {
        const t = j * length / 60, shift = slope * t;
        const u = b + shift, center = Math.round(u);
        // Near a half-pixel, (b+d)+shift +/- gap can round differently
        // from round(b+shift)+d +/- gap. Keep the original arithmetic
        // there. 1e-7 is much larger than the sum of the rounding errors
        // of these additions for frame coordinates below 2^20.
        if (Math.abs(u - center) >= .5 - 1e-7 || Math.max(w, h) >= 2 ** 20) {
          const row = Math.round(c + t) * across + 1;
          for (let d = -rad; d <= rad; d++) {
            const v = b + d + shift;
            scores[d + rad] += contrast(row + Math.round(v + gap) * stride, row + Math.round(v - gap) * stride);
          }
        } else {
          const start = (j + 24) * pitch + center - rad - origin;
          for (let i = 0; i < scores.length; i++) scores[i] += profile[start + i];
        }
      }
      for (let d = -rad; d <= rad; d++) {
        if (scores[d + rad] > best) {
          best = scores[d + rad];
          fit = { s: slope, b: b + d - c * slope };
        }
      }
    }
    return best > 49 * 30 ? fit : null;
  };
  const size=p.width,cx=p.x+size/2,cy=p.y-.64*size,rad=Math.ceil(size*.11);
  if(p.x<rad*1.5 || p.x+size+rad*1.5>=w || cy-.66*size<0 || p.y+.1*size>=h)return null;
  const left=line(true,cy,p.x,size*1.17,rad,1),right=line(true,cy,p.x+size,size*1.17,rad,-1);
  if(!left||!right)return null;
  const width=(right.s-left.s)*cy+right.b-left.b;
  const topY=p.y-width*1.27;
  if(topY<rad*1.5)return null;
  const top=line(false,cx,topY,width,rad,1),bar=line(false,cx,p.y,width,Math.ceil(size*.035),-1);
  if(!top||!bar||Math.abs(bar.s-top.s)>.035||Math.abs(left.s-right.s)>.035)return null;
  const bottom={...bar,b:bar.b+width*.098};
  function cross(a,b){const x=(a.b+a.s*b.b)/(1-a.s*b.s);return {x,y:b.b+b.s*x};}
  const q=[cross(left,top),cross(right,top),cross(right,bottom),cross(left,bottom)];
  return q.every(({x,y})=>x>=2&&y>=2&&x<w-2&&y<h-2)&&Math.abs((q[3].y-q[0].y)/width-1.38)<.07?q:null;
}
