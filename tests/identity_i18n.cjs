// Run via identity_i18n.py against an isolated server.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || '/data/home/cyrilwu/.cache/ms-playwright/chromium-1232/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
 const base=process.env.TEST_BASE;
 try {
  const context=await browser.newContext({locale:'en-US'});
  const page=await context.newPage(); const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base);await page.waitForFunction(()=>/^[a-f0-9]{16}$/.test(document.querySelector('#visitor-id').textContent));
  const id=await page.locator('#visitor-id').innerText();
  assert.equal(await page.locator('html').getAttribute('lang'),'en');
  assert.equal(await page.locator('#link-format-label').innerText(),'Short link format');
  assert.match(await page.locator('.intro').innerText(),/Share anywhere/);
  const cookies=await context.cookies();const cookie=cookies.find(c=>c.name==='microbin_visitor');assert(cookie.httpOnly);assert.notEqual(cookie.value,id);
  const result=await context.request.post(base+'/upload',{multipart:{content:'分享链接\nNew\n复制链接',expiration:'1hour',privacy:'public',burn_after:'0'},maxRedirects:0});
  assert.equal(result.status(),302);const path=result.headers().location;
  await page.goto(path);assert.match(await page.locator('.visitor-card').innerText(),new RegExp(id));
  assert.match(await page.locator('#code').innerText(),/分享链接\s+New\s+复制链接/);
  assert.equal(await page.locator('#copy-url-button').innerText(),'Copy URL');
  await page.locator('.language-select').selectOption('zh-CN');await page.waitForFunction(()=>document.documentElement.lang==='zh-CN');
  assert.equal(await page.locator('#copy-url-button').innerText(),'复制链接');
  assert.match(await page.locator('#code').innerText(),/分享链接\s+New\s+复制链接/);
  await page.goto(base+'/list');assert.equal(await page.locator('#delete-selected').innerText(),'删除所选');
  const other=await browser.newContext({locale:'fr-FR'});const otherPage=await other.newPage();await otherPage.goto(base);await otherPage.waitForFunction(()=>/^[a-f0-9]{16}$/.test(document.querySelector('#visitor-id').textContent));
  assert.equal(await otherPage.locator('html').getAttribute('lang'),'en');assert.notEqual(await otherPage.locator('#visitor-id').innerText(),id);
  const zh=await browser.newContext({locale:'zh-CN'});const zp=await zh.newPage();await zp.goto(base);await zp.waitForFunction(()=>/^[a-f0-9]{16}$/.test(document.querySelector('#visitor-id').textContent));assert.equal(await zp.locator('#link-format-label').innerText(),'短链接格式');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({id,slug:path.split('/').pop()}));
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
