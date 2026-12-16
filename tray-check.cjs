// Replay real frames; sample private resident memory of the dedicated browser process tree.
const pw=require('./frontend/node_modules/playwright'),fs=require('node:fs');
const [url,jpg,rounds='5']=process.argv.slice(2);
(async()=>{
 const b=await pw.chromium.launch({headless:true});
 const cd=await b.newBrowserCDPSession();
 const page=await b.newPage({ignoreHTTPSErrors:true,viewport:{width:1330,height:930}});
 const data='data:image/jpeg;base64,'+fs.readFileSync(jpg).toString('base64');
 await page.addInitScript(data=>{Object.defineProperty(navigator,'mediaDevices',{value:{enumerateDevices:async()=>[],getUserMedia:async()=>{const img=new Image();img.src=data;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;const ctx=c.getContext('2d');const draw=()=>ctx.drawImage(img,0,0);draw();setInterval(draw,80);return c.captureStream(12)}}})},data);
 try {
 await page.goto(url,{waitUntil:'domcontentloaded'}); const f=page.frameLocator('#app');const shutter=f.locator('.fs-shutter');await f.locator('.fs-shutter:enabled').click({timeout:20000});await f.locator('.fs-card.is-choice').nth(1).waitFor({timeout:12000});await shutter.click();
 const previews=f.locator('.is-choice canvas.lab-camera-preview');
 await previews.nth(1).waitFor({timeout:3000});
 for (let i=0;i<2;i++) {
   const row=f.locator('.fs-card.is-choice').nth(i);
   console.log(i,await row.innerText());
   await row.screenshot({path:`tray-${i}.png`});
 }
 for (const [name,code,count] of [[/field of the dead/i,'SLC · #33',7],[/ashnod/i,'CMM · #368',18]]) {
 const row=f.locator('.fs-card').filter({hasText:name}).first();
 for(const step of ['initial','reopen']) {
 await row.locator('.fs-card-edit').click({timeout:3000}); const options=f.locator('.fs-print');await options.first().waitFor({timeout:5000});await page.waitForTimeout(550);
 await options.evaluateAll(els=>els.forEach(e=>{const img=e.querySelector('img');if(img)img.loading='eager'}));
 await page.waitForTimeout(1200);
 const state=await options.evaluateAll(els=>({count:els.length,decoded:els.filter(e=>e.querySelector("img")?.naturalWidth>0).length,images:els.filter(e=>e.querySelector('img[src]')).length,pressed:els.filter(e=>e.getAttribute('aria-pressed')==='true').map(e=>e.innerText)}));console.log(String(name),step,state);
 if(state.decoded!==count || state.count!==count || state.images!==count || (step==='initial'?state.pressed.length!==0:state.pressed.length!==1||!state.pressed[0].includes(code)))process.exitCode=2;
 if(step==='initial'){await options.filter({hasText:code}).click({timeout:3000});await row.locator('.fs-card-meta').filter({hasText:code}).waitFor({timeout:3000});await row.locator('.fs-card-art img').evaluate(img=>img.decode());
 if(await row.locator('canvas,.fs-card-choose').count())throw Error('stale preview');
 await row.screenshot({path:`picked-${count}.png`});console.log('picked',await row.innerText());}
 else await f.locator('.fs-sheet-head button').click();
 }
 }
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});