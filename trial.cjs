// Inject only camera pixels. Exercise the hosted reader, catalog and tray.
const pw = require('./frontend/node_modules/playwright'), fs = require('node:fs'), assert = require('node:assert');
(async()=>{
 const [url,engine,jpg]=process.argv.slice(2);
 const b=await pw[engine].launch({headless:true,executablePath:process.env.LAB_BROWSER});
 const page=await b.newPage({ignoreHTTPSErrors:true,viewport:engine==='webkit'?{width:390,height:844}:{width:1330,height:930}});
 const traffic=new Set();
 page.on('request',r=>{if(r.url().includes('/api/'))traffic.add(new URL(r.url()).pathname)});
 page.on('pageerror',e=>console.log('error',e.message));
 page.on('console',m=>{if(['error','warning','info'].includes(m.type()))console.log(m.text().slice(0,180))});
 page.on('response',r=>{if(r.status()>=400)console.log(r.status(),r.url().slice(0,120))});
 await page.addInitScript(data=>{
   Object.defineProperty(navigator,'mediaDevices',{value:{enumerateDevices:async()=>[],getUserMedia:async()=>{
    const img=new Image();img.src=data;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;
    const ctx=c.getContext('2d'); const draw=()=>ctx.drawImage(img,0,0); draw();setInterval(draw,80);return c.captureStream(12);
   }}});
 },'data:image/jpeg;base64,'+fs.readFileSync(jpg).toString('base64'));
 if(process.env.THREADS)await page.addInitScript(n=>localStorage.setItem('scan.threads',n),process.env.THREADS);
 const f=page.frameLocator('#app');
 try{
 await page.goto(url,{waitUntil:'domcontentloaded'});
 const button=f.locator('.fs-shutter:enabled');await button.waitFor({timeout:20000});
 const packets=[];page.on('request',r=>{if(r.url().endsWith('/telemetry'))packets.push(...r.postDataJSON().records)});
 if(process.env.SERIES){
   await page.click('#series');await page.waitForFunction(()=>document.querySelector('#buildInfo').textContent.includes(' rows · '),null,{timeout:53000});
   const stats=await page.locator('#buildInfo').innerText();console.log(engine,stats);assert.equal(stats.split(' · ').length,5);assert.equal(await f.locator('.fs-card-name').count(),1);assert.match(await f.locator('.fs-card-meta').first().innerText(),/SLC.*4/);return;
 }
 const start=Date.now();await page.click("#trial");
 let added=false;try {await f.locator('.fs-card-name').first().waitFor({timeout:6600});added=true}catch{}
 console.log(engine,jpg.split('/').pop(),Date.now()-start,await f.locator('.fs-card-name').allTextContents(),await f.locator('.fs-card-meta').allTextContents());
 await page.waitForSelector('#trial:enabled',{timeout:12000});console.log(await page.locator('#buildInfo').innerText());await page.evaluate(()=>document.getElementById('app').contentWindow.flushLab());await page.waitForTimeout(180);
 console.log(packets.slice(0,3).map(p=>[p.outcome,p.local?.status,p.local?.timings?.regional,p.local?.title_raw,p.local?.footer,p.local?.timings?.confidence,p.total_ms,p.ms?.probe_ms]).map(x=>JSON.stringify(x)));
 if(added) {assert.equal(await f.locator('.fs-card-name').count(),1);assert.match(await f.locator('.fs-card-meta').first().innerText(),/SLC.*4/);}
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});