// Recover upright pale borderless faces from parallel light/dark transitions.
// A dark imprint must span most of the same width at the card aspect ratio.
export function paperFaces({width:w,height:h,data}, regions) {
  if (h < 480 || !regions.length) return [];
  const green = (x,y) => data[(Math.round(y)*w+Math.round(x))*4+1];
  const found=[];
  for(let y=6;y<h-160;y+=3){
    let start=-1;
    for(let x=0;x<w;x+=3){
      if(green(x,y)>165 && green(x,y)-green(x,y-6)>64){if(start<0) start=x;continue;}
      if(start<0) continue;
      const left=start, span=x-left; start=-1;
      if(span<110 || y+span*1.35>=h) continue;
      const edge=(cy,sign)=>{
        let n=0;
        for(let i=1;i<16;i++){
          const u=left+span*i/16;
          if(sign*(green(u,cy+4)-green(u,cy-4))>58)n++;
        }
        return n;
      };
      let bottom=0, best=10;
      for(let b=y+Math.round(span*1.22);b<Math.min(h-5,y+span*1.48);b++){
        const n=edge(b,-1);if(n>best){best=n;bottom=b;}
      }
      if(!bottom) continue;
      // Use the centre of the transition plateau, not the first dark sample.
      let end=bottom;
      while(end<bottom+8 && edge(end+1,-1)>=best-1)end++;
      const top=y-3, height=((bottom+end)/2-top)/0.925, width=height*0.715;
      const mid=left+span/2, l=mid-width/2, r=mid+width/2;
      if(l<0||r>=w||top+height>=h||Math.abs(width-span)>width*0.11)continue;
      if([...regions,...found].some(({bounds:b})=>Math.abs(b.x+b.w/2-mid)<width*.35 && Math.abs(b.y+b.h/2-top-height/2)<height*.3 && b.h>b.w))continue;
      const id=1+Math.max(...regions.map(v=>v.regionId))+found.length;
      found.push({regionId:id,trackId:1+Math.max(...regions.map(v=>v.trackId))+found.length,generation:0,rotationCW:0,layout:'paper',bounds:{x:l,y:top,w:width,h:height},corners:[{x:l,y:top},{x:r,y:top},{x:r,y:top+height},{x:l,y:top+height}]});
      if(found.length>=3)return found;
    }
  }
  return found;
}

// On an oriented whole card, a two-line imprint has number above set.
// Locate the text by horizontal detail rather than assuming a sleeve margin.
export function imprintRows({width,height,data}, q){
  const [a,b,c,d]=q;
  const H=Math.round(Math.hypot(d.x-a.x,d.y-a.y));
  if(H<300)return null;
  const at=(u,v)=>{
    const x=Math.round((a.x+(b.x-a.x)*u)*(1-v)+(d.x+(c.x-d.x)*u)*v);
    const y=Math.round((a.y+(b.y-a.y)*u)*(1-v)+(d.y+(c.y-d.y)*u)*v);
    return x<0||y<0||x>=width||y>=height?0:data[(y*width+x)*4+1];
  };
  const scores=new Float32Array(H);
  for(let i=Math.floor(H*.895);i<H;i++){
    let s=0;
    for(let k=0;k<40;k++){
      const u=.065+k*.003;
      s+=Math.abs(at(u,i/H)-at(u+.006,i/H));
    }
    scores[i]=s/40;
  }
  const gap=Math.round(H*.019),radius=Math.round(H*.005);
  const strength=i=>{let n=0;for(let j=-radius;j<=radius;j++)n+=scores[i+j];return n/(2*radius+1);};
  let best=6,center=0;
  for(let i=Math.round(H*.912);i<H*.959;i++){
    const s=Math.min(strength(i),strength(i+gap))-.45*scores[i+Math.round(gap/2)];
    if(s>best){best=s;center=i;}
  }
  return center?{collector:center/H,set:(center+gap)/H}:null;
}
