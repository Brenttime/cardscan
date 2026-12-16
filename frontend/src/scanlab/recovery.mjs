import { cardToFrame, sampleStrip } from '../../../shared/clientScan/imaging.mjs';
import { ctcDecode, normName, findCardByOcr } from '../../../shared/clientScan/text.mjs';
import { packRecBatch } from '../../../shared/clientScan/pipeline.mjs';
import { refine } from './paper.mjs';

// One frozen frame, two independent fields. Repeated bands test OCR stability,
// NOT separate frames. Don't carry any result into another pass.
export function resolve(ix, reads) {
  if (reads.length !== 6 || reads.some(r => !(r.conf >= .80))) return null;
  const [a,b,n,m,s,t] = reads.map(r => r.text.trim());
  if (!/^\d{4}$/.test(n) || m !== n || Number(n) === 0) return null;
  const code = x => /^([A-Z][A-Z0-9]{2})[· •★]?EN$/.exec(x)?.[1]?.toLowerCase();
  const set = code(s);
  if (!set || set !== code(t) || !ix.setLookup.has(set)) return null;
  const num = String(Number(n));
  let pi = -1;
  const pool = ix.regionalRows?.(set);
  for (let j=0; j<(pool || ix.phys).length; j++) {
    const i = pool ? pool[j] : j;
    const k=ix.phys[i];
    if (k.set !== set || !k.num || k.num.replace(/[a-z★]+$/i,'') !== num) continue;
    if (pi >= 0 || k.sheet || k.num !== num) return null;
    pi=i;
  }
  if (pi<0) return null;
  const titles = [a,b].map(normName);
  const token = titles[0].split(' ').pop();
  if (!/^[a-z]{9,}$/.test(token) || titles[1].split(' ').pop() !== token) return null;
  const matches = ix.names.filter(x => x === token || x.endsWith(' '+token));
  if (!matches.length || matches.length > 3) return null;
  const candidates = matches.filter(name => ix.byTitle[name]?.includes(pi));
  if (candidates.length !== 1) return null;
  const title=candidates[0];
  for (const raw of titles) {
    const found=findCardByOcr(ix,raw);
    if (ix.excluded.has(raw) || ix.excluded.has(title) || (found.name && found.name !== title) || (ix.nameIx.has(raw) && raw !== title)) return null;
  }
  const [id,ps,pn]=ix.printings[pi];
  if (ps!==set || String(pn).replace(/^0+(?=\d)/,'')!==num) return null;
  return {ok:true, number:1, title, scryfallId:id, set, num:pn, alts:ix.byTitle[title].length, via:'regional title + set + collector'};
}

const bands=[[.038,.76,.036,.092],[.2,.72,.04,.097],[.016,.172,.923,.953],[.016,.172,.926,.956],[.016,.20,.95,.98],[.016,.185,.948,.978]];
export async function recover(env, data, w,h, p, ox,oy, frame) {
  const start=performance.now();
  const q=refine(data,w,h,p);
  if (!q) return null;
  const matrix=cardToFrame(q);
  const ss=bands.map(r=>sampleStrip(data,w,h,matrix,...r));
  const refine_ms=Math.round(performance.now()-start);
  const reads=[];
  // Short footer bands don't need the title's wide padding.
  for(const ids of [[2,3,4,5],[0,1]]) {
    const W=Math.max(320,...ids.map(i=>ss[i].w));
    const input=new env.ort.Tensor('float32',packRecBatch(ss,ids,W),[ids.length,3,48,W]);
    const out=(await env.rec.run({[env.rec.inputNames[0]]:input}))[env.rec.outputNames[0]];
    ids.forEach((id,k)=>{reads[id]=ctcDecode(out.data,out.dims[1],out.dims[2],env.chars,k);});
  }
  const r=resolve(env.index,reads) || {ok:false,number:1,retry:true,error:'regional evidence unresolved'};
  r.title_raw=reads.slice(0,2).map(x=>[x.text,+x.conf.toFixed(2),1]);r.footer_ocr=reads.slice(2).map(x=>x.text);
  const quad=q.map(({x,y})=>[x+ox,y+oy]);
  const xs=quad.map(a=>a[0]),ys=quad.map(a=>a[1]);
  const box=[Math.min(...xs),Math.min(...ys),Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys)].map(Math.round);
  return {ok:true,engine:'client',frame,candidates:[{number:1,status:'ready',eligible:true,box,quad}],results:[r],timings:{regional:1,refine_ms,total_ms:Math.round(performance.now()-start),rec_calls:2,confidence:reads.map(x=>+x.conf.toFixed(2))}};
}
