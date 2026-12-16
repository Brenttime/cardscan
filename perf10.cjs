// Replay real frames; sample private resident memory of the dedicated browser process tree.
const pw=require('./frontend/node_modules/playwright'),fs=require('node:fs');
const [url,jpg,rounds='5']=process.argv.slice(2);
(async()=>{
 const b=await pw.chromium.launch({headless:true});
 const cd=await b.newBrowserCDPSession();
 const page=await b.newPage({ignoreHTTPSErrors:true,viewport:{width:1330,height:930}});
 const data='data:image/jpeg;base64,'+fs.readFileSync(jpg).toString('base64');
 await page.addInitScript(data=>{Object.defineProperty(navigator,'mediaDevices',{value:{enumerateDevices:async()=>[],getUserMedia:async()=>{const img=new Image();img.src=data;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;const ctx=c.getContext('2d');const draw=()=>ctx.drawImage(img,0,0);draw();setInterval(draw,80);return c.captureStream(12)}}})},data);
 const readings=[];let sampling=false,phase='blank';async function sample(){if(sampling)return;sampling=true;try{const {processInfo}=await cd.send('SystemInfo.getProcessInfo');let renderer=0,total=0;for(const p of processInfo){try{const m=fs.readFileSync(`/proc/${p.id}/smaps_rollup`,'utf8');const kb=Number(m.match(/^Pss:\s+(\d+)/m)[1]);total+=kb;if(p.type==='renderer')renderer+=kb}catch{}} readings.push({phase,total,renderer})}finally{sampling=false}}
 await sample();const timer=setInterval(sample,125);const results=[],packets=[];
 try{page.on('request',r=>{if(r.url().endsWith('/telemetry'))packets.push(...r.postDataJSON().records)});phase='load';const t=Date.now();await page.goto(url,{waitUntil:'domcontentloaded'});const f=page.frameLocator('#app');await f.locator('.fs-shutter:enabled').waitFor({timeout:20000});const ready=Date.now()-t;
 if(process.env.EXPECTED)await page.evaluate(text=>{document.querySelector('#expected').value=text},process.env.EXPECTED);
 for(let i=0;i<Number(rounds);i++){phase='trial'+i;if(i){const clear=f.locator('.fs-tray-head .fs-ghost');if(await clear.count())await clear.click();await f.locator('.fs-tray-empty').waitFor({timeout:2500})}const text=await page.evaluate(async()=>{await document.querySelector('#trial').onclick();return document.querySelector('#buildInfo').textContent});results.push(JSON.parse(text));await page.evaluate(()=>document.querySelector('#app').contentWindow.flushLab());await page.waitForTimeout(350)}
 const peak=key=>Math.max(...readings.map(x=>x[key]));if(!peak('renderer'))throw Error('missing PSS');console.log(JSON.stringify({jpg,ready,results,blankKiB:readings[0],peakPssKiB:peak('total'),peakRendererKiB:peak('renderer'),samples:readings.length,first:packets[0]?.ms,build:packets[0]?.build,adds:packets.filter(p=>p.outcome==='added').map(p=>[p.local?.title,p.local?.printing])}));
 }finally{clearInterval(timer);await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});