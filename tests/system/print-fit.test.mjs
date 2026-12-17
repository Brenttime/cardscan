import test from 'node:test';
import assert from 'node:assert/strict';
import {paperFaces,imprintRows} from '../../frontend/src/engine/host/printFit.mjs';
function canvas(){
  const width=900, height=720;
  const data=new Uint8ClampedArray(width*height*4);
  return {width,height,data,fill(x,y,w,h,value){
    for(let j=y;j<y+h;j++) for(let i=x;i<x+w;i++)data[4*(j*width+i)+1]=value;
  }};
}
const other={regionId:20,trackId:44,bounds:{x:20,y:50,w:220,h:310}};
test('a wide patch of glare is not enough to propose a new face',()=>{
  const f=canvas(); f.fill(320,60,300,160,208);
  assert.deepEqual(paperFaces(f,[other]),[]);
});
test('recover a missing pale face only once and retain separate tracking',()=>{
  const f=canvas(); f.fill(320,60,300,388,208);
  const found=paperFaces(f,[other]); assert.equal(found.length,1);
  assert.notEqual(found[0].trackId,other.trackId);
  assert.ok(Math.abs(found[0].bounds.h-420)<5);
  assert.deepEqual(paperFaces(f,[other,...found]),[]);
});
test('two-line imprint geometry: collector above set, no rows on blank stock',()=>{
  const f=canvas();const q=[{x:100,y:50},{x:460,y:50},{x:460,y:550},{x:100,y:550}];
  assert.equal(imprintRows(f,q),null);
  for(const y of [518,528]) for(let x=120;x<170;x+=5)f.fill(x,y,2,6,200);
  const rows=imprintRows(f,q);
  assert.ok(Math.abs(rows.collector-.942)<.006 && Math.abs(rows.set-.962)<.006);
});
