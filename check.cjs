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
 const rec=url.includes(':15301');
 const f=page.frameLocator('#app');
 try{
 await page.goto(url,{waitUntil:'domcontentloaded'});
 if(rec){await page.fill('#runName','browser-check');await page.click('#btnStart'); await page.waitForSelector('#runBadge.live');}
 await f.locator('.fs-shutter:enabled').waitFor({timeout:24000});
 console.log('ready',await f.locator('body').evaluate(el=>[el.ownerDocument.defaultView.crossOriginIsolated,el.innerText.slice(0,220)]));
 assert.equal(await f.locator('input[type=password],.fs-send').count(),0);
 await f.locator('.fs-shutter').click({timeout:4000});
 await f.locator('.fs-card-name').filter({hasText:'Guardian Kirin'}).first().waitFor({timeout:15000});
 await f.locator('.fs-shutter').click({timeout:4000});
 console.log('recognized',await f.locator('.fs-card-meta').allTextContents());
 const img=f.locator('.fs-card-art img').first();await img.scrollIntoViewIfNeeded({timeout:3000});await img.evaluate(el=>el.decode());console.log('art',await img.evaluate(el=>el.naturalWidth));
 assert.match(await f.locator('.fs-card-meta').first().innerText(),/MH2.*15/);
 if(rec){await page.click('#btnSnap');await page.click('#btnStop');await page.waitForSelector('#runBadge:not(.live)');}
 assert.equal(await f.locator('.fs-card-printing').count(),0); // unique physical printing
 const res=await page.request.get(new URL('/api/search?name=Guardian%20Kirin',url).href);assert((await res.json()).some(c=>c.set_id==='mh2'));
 await page.reload({waitUntil:'domcontentloaded'});await f.locator('.fs-tray-empty').waitFor({timeout:6000});
 assert(![...traffic].some(x=>/^\/api\/(auth|collection|lists|cardscan\/frame)/.test(x)));
 console.log('PASS',engine);
 } catch(e){console.log(await f.locator('body').innerText({timeout:2000}).catch(()=>''));throw e}
 finally{console.log([...traffic]);await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});