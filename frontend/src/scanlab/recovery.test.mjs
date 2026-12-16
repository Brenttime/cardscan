import test from 'node:test';
import assert from 'node:assert/strict';
import {loadIndex} from '../../../shared/clientScan/text.mjs';
import {resolve} from './recovery.mjs';
import {propose,refine} from './paper.mjs';

const fixture = {
  names:['demonic consultation','aesthetic consultation'],sets:['slc','abc'],excluded:[],canon:{},uniqueAlias:{},
  printings:[['first','slc','4'],['variant','slc','31'],['similar','abc','4']],
  byTitle:{'demonic consultation':[0,1],'aesthetic consultation':[2]},
};
const ix=loadIndex(fixture);
const bands=()=>['Pemmone Consultation','one Consultation','0004','0004','SLCEN','SLC·EN'].map(text=>({text,conf:.93}));

test('partial title and stable footer resolve the actual number, never the most common printing',()=>{
  const b=bands();assert.equal(resolve(ix,b)?.scryfallId,'first');
  b[2].text=b[3].text='0031';assert.equal(resolve(ix,b)?.scryfallId,'variant');
});
test('never accept disagreement, missing fields, weak reads, wrong title or excluded names',()=>{
  for(const [i,text] of [[0,'Aesthetic Consultation'],[1,'consult'],[2,'0031'],[3,'004'],[4,'ABCEN'],[5,'SLDEN'],[0,'']]){
    const b=bands();b[i].text=text;assert.equal(resolve(ix,b),null);
  }
  for(const r of bands().keys()){const b=bands();b[r].conf=.79;assert.equal(resolve(ix,b),null);}
  assert.equal(resolve(loadIndex({...fixture,excluded:['demonic consultation']}),bands()),null);
});
test('physical collisions cannot be resolved by title suffix',()=>{
  for(const extra of [['twin','slc','4'],['letter','slc','4a'],['reprint','plst','SLC-4']]){
    assert.equal(resolve(loadIndex({...fixture,printings:[...fixture.printings,extra]}),bands()),null);
  }
});
test('reject featureless or clipped scenes',()=>{
  for(const light of [0,128,255])assert.equal(propose(new Uint8ClampedArray(384*384*4).fill(light),1920,1080),null);
  assert.equal(refine(new Uint8ClampedArray(640*720*4),640,720,{x:0,y:500,width:320}),null);
});

test('regional edge profiles retain subpixel fits either side of a rounding boundary', () => {
  const w = 440, h = 570, x = 118, y = 438, width = 200;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let j = y - 254; j < y; j++) {
    for (let i = x; i < x + width; i++) data[(j * w + i) * 4 + 1] = 225;
  }
  const expected = [[x, y - 254], [x + width, y - 254], [x + width, y + 20], [x, y + 20]];
  for (const dx of [.5 - 1e-12, .5, .5 + 1e-12]) {
    const q = refine(data, w, h, { x: x + dx, y: y + .5, width });
    assert.equal(q.length, 4);
    expected.forEach(([a, b], i) => assert.ok(Math.hypot(q[i].x - a, q[i].y - b) < 4));
  }
});
