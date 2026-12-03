const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || '/data/home/cyrilwu/.cache/ms-playwright/chromium-1232/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
 const base=process.env.TEST_BASE,password='  longer 密码 🔑  ',note='private note <script>window.injected=true</script> 分享链接';
 try{
  const context=await browser.newContext({locale:'en-US'}),page=await context.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const outgoing=[];await page.exposeFunction('captureUpload',data=>outgoing.push(data));
  await page.addInitScript(()=>{const send=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.send=function(body){if(body instanceof FormData)window.captureUpload(JSON.stringify(Array.from(body.entries(),([k,v])=>[k,v instanceof File?v.name:v])));return send.call(this,body);};});
  async function upload(files,text,save='browser',burn='0'){
   await page.goto(base);await page.locator('#privacy').selectOption('sealed');
   await page.locator('#password_field').fill(password);await page.locator('#content-input').fill(text);
   await page.locator('#key-storage').selectOption(save);await page.locator('#burn_after').selectOption(burn);
   await page.locator('#file').setInputFiles(files);
   await page.locator('#submit-button').click();
   try{await page.waitForURL(/\/upload\/[^/]+$/, {timeout:120000});}catch(e){throw new Error(await page.locator('#upload-status').innerText());}
   return page.url().split('/').pop();
  }
  const small=Buffer.alloc(1024*1024+17,93);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=','base64');
  const slug=await upload([{name:'private-name.bin',mimeType:'application/octet-stream',buffer:small},{name:'empty.txt',mimeType:'text/plain',buffer:Buffer.alloc(0)},{name:'image.png',mimeType:'image/png',buffer:png}],note);
  const url=page.url();
  assert(!outgoing[0].includes(password));assert(!outgoing[0].includes(note));assert(!outgoing[0].includes('private-name.bin'));
  assert(!await page.evaluate(()=>document.body.innerText.includes('private note')));
  await page.locator('#sealed-recall').click();await page.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  assert.equal(await page.locator('#sealed-text').textContent(),note);assert.equal(await page.evaluate(()=>window.injected),undefined);
  const record=await page.evaluate(async()=>{const e=JSON.parse(document.getElementById('sealed-panel').dataset.envelope);const r=await MicrobinSealed.stored(e.salt);return {kind:r.kind,extractable:r.key.extractable,length:r.key.algorithm.length};});
  assert.deepEqual(record,{kind:'browser',extractable:false,length:256});
  const download=page.waitForEvent('download');await page.locator('.sealed-file').first().getByRole('button',{name:'Download',exact:true}).click();assert.deepEqual(await fs.readFile(await (await download).path()),small);
  const empty=page.waitForEvent('download');await page.locator('.sealed-file').nth(1).getByRole('button',{name:'Download',exact:true}).click();assert.equal((await fs.readFile(await (await empty).path())).length,0);
  await page.locator('.sealed-file').nth(2).getByRole('button',{name:'Preview',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.sealed-file img')?.naturalWidth===1);
  // Altered frames and metadata must fail authentication.
  assert(await page.evaluate(async password=>{
   const e=JSON.parse(document.getElementById('sealed-panel').dataset.envelope),key=await MicrobinSealed.derive(password,e.salt),m=await MicrobinSealed.unlock(e,key);
   const bytes=new Uint8Array(await (await fetch(document.getElementById('sealed-panel').dataset.file)).arrayBuffer());bytes[30]^=1;
   let failed=false;try{await MicrobinSealed.decryptFile(new Blob([bytes]),m.files[0],e,key,m.context,()=>{});}catch(_){failed=true;}
   e.manifest=e.manifest.slice(0,-2)+(e.manifest.endsWith('00')?'01':'00');
   try{await MicrobinSealed.unlock(e,key);return false;}catch(_){return failed;}
  },password));
  const recipient=await browser.newContext({locale:'zh-CN'}),rp=await recipient.newPage();await rp.goto(base+'/'+slug);
  let downloads=0;rp.on('request',r=>{if(r.url().includes('/file/'))downloads++;});
  await rp.locator('#sealed-password').fill('wrong');await rp.locator('#sealed-unlock button[type=submit]').click();await rp.waitForFunction(()=>document.getElementById('sealed-status').textContent.includes('密码不正确'));
  assert.equal(downloads,0);
  await rp.locator('#sealed-password').fill(password);await rp.locator('#sealed-unlock button[type=submit]').click();await rp.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  assert.equal(await rp.locator('#sealed-text').textContent(),note);
  // Exercise actual Chromium PRF with a virtual CTAP2 authenticator, including reload.
  const cdp=await context.newCDPSession(page);await cdp.send('WebAuthn.enable');await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',ctap2Version:'ctap2_1',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true,hasPrf:true}});
  await page.reload();await page.locator('#sealed-password').fill(password);await page.locator('#sealed-unlock button[type=submit]').click();await page.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  await page.locator('#sealed-storage').selectOption('passkey');await page.locator('#sealed-save').click();
  try{await page.waitForFunction(()=>document.getElementById('sealed-status').textContent==='Key saved',{timeout:20000});}catch(e){throw new Error(await page.locator('#sealed-status').innerText());}
  await page.reload();await page.locator('#sealed-recall').click();await page.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  assert.equal(await page.locator('#sealed-text').textContent(),note);
  await page.locator('#sealed-forget').click();await page.waitForFunction(()=>document.getElementById('sealed-status').textContent.startsWith('Key forgotten'));
  await page.reload();await page.waitForTimeout(200);assert(await page.locator('#sealed-recall').isHidden());
  // A 65 MiB package crosses both the crypto frame and existing HTTP upload chunk boundaries.
  const big=Buffer.alloc(65*1024*1024,47);let chunks=0;page.on('request',r=>{if(r.method()==='PUT' && r.url().includes('/upload/chunks/'))chunks++;});
  const largePath=process.env.TEST_DIRECTORY+'/large.bin';await fs.writeFile(largePath,big);
  const deleted=await upload([largePath],'large test');assert(chunks>=5);
  await page.locator('#sealed-recall').click();await page.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  assert.equal(await page.evaluate(async()=>{
   const panel=document.getElementById('sealed-panel'),e=JSON.parse(panel.dataset.envelope),key=await MicrobinSealed.recall(e),m=await MicrobinSealed.unlock(e,key);
   const c=await MicrobinSealed.downloadCipher(panel.dataset.file,m,e,key,new AbortController().signal,()=>{});let size=0;
   await MicrobinSealed.decryptFile(c.blob,m.files[0],e,key,m.context,b=>{const bytes=new Uint8Array(b);if(!bytes.every(n=>n===47))throw new Error('bad bytes');size+=bytes.length;});await c.dispose();return size;
  }),big.length);
  page.once('dialog',d=>d.accept());await page.locator('#sealed-delete').click();await page.waitForURL(base+'/list');
  const burn=await upload([],'burn note','none','1');
  await recipient.clearCookies();await rp.goto(base+'/'+burn);await rp.locator('#sealed-password').fill(password);await rp.locator('#sealed-unlock button[type=submit]').click();await rp.waitForFunction(()=>!document.getElementById('sealed-open').hidden);
  assert.equal(await rp.locator('#sealed-text').textContent(),'burn note');assert.equal((await recipient.request.get(base+'/'+burn,{maxRedirects:0})).status(),404);
  // Uploaded HTML and filenames cannot access the browser's stored keys.
  const html=await context.request.post(base+'/upload',{multipart:{privacy:'public',content:'',expiration:'1hour',file:{name:'<img src=x onerror=window.injected=true>.html',mimeType:'text/html',buffer:Buffer.from('<script>window.injected=true</script>')}},maxRedirects:0});
  const htmlPath=html.headers().location;await page.goto(htmlPath);assert.equal(await page.evaluate(()=>window.injected),undefined);
  const rawURL=base+'/file/'+htmlPath.split('/').pop()+'?preview=true';const raw=await context.request.get(rawURL);assert.equal(raw.headers()['content-security-policy'],'sandbox');assert.equal(raw.headers()['x-content-type-options'],'nosniff');
  await page.goto(rawURL);assert.equal(await page.evaluate(()=>window.injected),undefined);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({slug,password,deleted}));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
