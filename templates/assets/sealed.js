/* Sealed v1: PBKDF2-SHA256 (600,000), AES-256-GCM, 1 MiB authenticated frames.
 * Counter 0 encrypts the manifest, counter 1 authenticates the empty package marker,
 * counters 2+ encrypt files in manifest order (including one frame for empty files).
 * The manifest hash is AAD for every payload frame; salt/nonces are fresh per upload.
 */
window.MicrobinSealed = (() => {
  'use strict';
  const CHUNK = 1024 * 1024, ITERATIONS = 600000, MEMORY_LIMIT = 64 * CHUNK;
  const utf8 = new TextEncoder(), decode = new TextDecoder('utf-8', {fatal:true});
  const t = text => MicrobinI18n.t(text);
  const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
  function unhex(text) {
    if (typeof text !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(text)) throw new Error(t('加密数据无效'));
    return Uint8Array.from(text.match(/../g) || [], b => parseInt(b,16));
  }
  const random = size => crypto.getRandomValues(new Uint8Array(size));
  const digest = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
  function available() {
    if (!globalThis.isSecureContext || !crypto.subtle) throw new Error(t('请通过 HTTPS 使用加密分享'));
  }
  function params(envelope, counter, context) {
    const iv = new Uint8Array(12); iv.set(unhex(envelope.nonce));
    new DataView(iv.buffer).setUint32(8,counter);
    return {name:'AES-GCM',iv,additionalData:utf8.encode(`microbin-sealed-v1|${envelope.salt}|${envelope.nonce}|${envelope.delete_hash}|${context}`),tagLength:128};
  }
  async function derive(password, salt) {
    available();
    const material = await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt:unhex(salt),iterations:ITERATIONS},material,{name:'AES-GCM',length:256},true,['encrypt','decrypt']);
  }
  async function localKey(key) {
    return crypto.subtle.importKey('raw',await crypto.subtle.exportKey('raw',key),'AES-GCM',false,['encrypt','decrypt']);
  }
  async function dbAction(mode, action) {
    const db = await new Promise((resolve,reject) => {
      const request = indexedDB.open('microbin-keys',1);
      request.onupgradeneeded = () => request.result.createObjectStore('keys');
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve,reject) => {
        const tx = db.transaction('keys',mode), request = action(tx.objectStore('keys'));
        tx.oncomplete = () => resolve(request.result); tx.onerror = tx.onabort = () => reject(tx.error || new Error(t('密钥保存失败')));
      });
    } finally { db.close(); }
  }
  const stored = id => dbAction('readonly',s => s.get(id));
  const forget = id => dbAction('readwrite',s => s.delete(id));
  async function prf(salt, credentialId) {
    if (!window.PublicKeyCredential) throw new Error(t('此设备未提供通行密钥，请选择浏览器保存'));
    const extensions = {prf:{eval:{first:salt}}};
    let credential;
    if (credentialId) {
      credential = await navigator.credentials.get({publicKey:{challenge:random(32),allowCredentials:[{type:'public-key',id:unhex(credentialId)}],userVerification:'required',extensions}});
    } else {
      credential = await navigator.credentials.create({publicKey:{challenge:random(32),rp:{name:'MicroBin'},user:{id:random(32),name:location.hostname,displayName:'MicroBin keys'},pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],authenticatorSelection:{residentKey:'preferred',userVerification:'required'},attestation:'none',extensions}});
    }
    if (!credential) throw new Error(t('已取消设备验证'));
    const result = credential.getClientExtensionResults().prf;
    if (!result?.results?.first) {
      if (!credentialId && result?.enabled) return prf(salt,hex(credential.rawId));
      throw new Error(t('此通行密钥不支持加密，请选择浏览器保存'));
    }
    return {credentialId:hex(credential.rawId),key:await crypto.subtle.importKey('raw',result.results.first,'AES-GCM',false,['encrypt','decrypt'])};
  }
  async function remember(envelope, key, mode) {
    if (mode === 'none') return;
    available();
    let record;
    if (mode === 'browser') {
      record = {kind:'browser',key:key.extractable ? await localKey(key) : key};
    } else {
      if (!key.extractable) throw new Error(t('请先用密码解锁，再保存到通行密钥'));
      const vault = await stored('@passkey'), salt = random(32), iv = random(12);
      const unlocked = await prf(salt,vault?.credentialId);
      const wrapped = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode(envelope.salt)},unlocked.key,await crypto.subtle.exportKey('raw',key));
      record = {kind:'passkey',credentialId:unlocked.credentialId,salt:hex(salt),iv:hex(iv),wrapped:hex(wrapped)};
      await dbAction('readwrite',s => s.put({credentialId:unlocked.credentialId},'@passkey'));
    }
    await dbAction('readwrite',s => s.put(record,envelope.salt));
  }
  async function recall(envelope) {
    const record = await stored(envelope.salt);
    if (!record) throw new Error(t('此浏览器未保存这条分享的密钥'));
    if (record.kind === 'browser') return record.key;
    const unlocked = await prf(unhex(record.salt),record.credentialId);
    const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:unhex(record.iv),additionalData:utf8.encode(envelope.salt)},unlocked.key,unhex(record.wrapped));
    return crypto.subtle.importKey('raw',raw,'AES-GCM',true,['encrypt','decrypt']);
  }
  // Only encrypted bytes go into OPFS. Old interrupted jobs expire after a day.
  async function temporary() {
    let root, handle, writer, name;
    if (navigator.storage?.getDirectory) {
      root = await (await navigator.storage.getDirectory()).getDirectoryHandle('microbin-encrypted',{create:true});
      for await (const [entry] of root.entries()) {
        const stamp = Number(entry.split('-')[0]);
        if (stamp && Date.now()-stamp > 86400000) await root.removeEntry(entry).catch(()=>{});
      }
      name = `${Date.now()}-${hex(random(8))}`;
      handle = await root.getFileHandle(name,{create:true}); writer = await handle.createWritable();
    }
    const parts = []; let size=0, closed=false;
    return {
      async write(bytes) { size+=bytes.byteLength; if(writer) await writer.write(bytes); else { if(size>MEMORY_LIMIT) throw new Error(t('大文件加密需要浏览器文件存储')); parts.push(bytes); } },
      async finish() { if(writer) {await writer.close();closed=true;return handle.getFile();} return new Blob(parts); },
      async dispose() { if(writer && !closed) await writer.abort().catch(()=>{}); if(root) await root.removeEntry(name).catch(()=>{}); parts.length=0; }
    };
  }
  function checkAbort(signal) { if(signal?.aborted) throw new DOMException('Cancelled','AbortError'); }
  async function prepare(data, form, signal, progress) {
    available();
    const password = document.getElementById('password_field').value;
    if (!password) throw new Error(t('请设置加密密码'));
    const files = data.getAll('file').filter(f => f instanceof File && f.name);
    const total = files.reduce((n,f)=>n+f.size,0);
    const frames = files.reduce((n,f)=>n+Math.max(1,Math.ceil(f.size/CHUNK)),0);
    if (total + 16*(frames+1) > Number(form.dataset.fileLimit)*CHUNK) throw new Error(t('加密包超过站点大小限制'));
    progress(0,total,'加密中…');
    const envelope = {v:1,salt:hex(random(16)),nonce:hex(random(8)),delete_hash:'',manifest:''};
    const deleteToken = hex(random(32)); envelope.delete_hash = await digest(utf8.encode(deleteToken));
    const key = await derive(password,envelope.salt);
    const manifest = {text:data.get('content') || '',files:files.map(f=>({name:f.name,size:f.size,type:f.type})),deleteToken};
    const plain = utf8.encode(JSON.stringify(manifest));
    if(plain.length>1900000) throw new Error(t('加密文本过长'));
    envelope.manifest = hex(await crypto.subtle.encrypt(params(envelope,0,'manifest'),key,plain));
    const context = await digest(unhex(envelope.manifest));
    const temp = await temporary();
    try {
      let counter=1, completed=0;
      await temp.write(await crypto.subtle.encrypt(params(envelope,counter++,context),key,new Uint8Array()));
      for (const file of files) {
        for(let offset=0;offset<file.size || offset===0;offset+=CHUNK) {
          checkAbort(signal);
          const bytes = await file.slice(offset,offset+CHUNK).arrayBuffer();
          await temp.write(await crypto.subtle.encrypt(params(envelope,counter++,context),key,bytes));
          completed+=bytes.byteLength;progress(completed,total,'加密中…');
        }
      }
      checkAbort(signal);
      await remember(envelope,key,document.getElementById('key-storage').value);
      checkAbort(signal);
      const ciphertext = await temp.finish();
      for(const field of ['file','content','plain_key','random_key','encrypted_random_key','encrypt_client']) data.delete(field);
      data.set('sealed',JSON.stringify(envelope));
      data.append('file',ciphertext,'encrypted.bin');
      return temp;
    } catch(error) {await temp.dispose();throw error;}
  }
  async function unlock(envelope,key) {
    let manifest;
    try { manifest = JSON.parse(decode.decode(await crypto.subtle.decrypt(params(envelope,0,'manifest'),key,unhex(envelope.manifest)))); }
    catch(_) { throw new Error(t('密码不正确或加密数据已损坏')); }
    if (!Array.isArray(manifest.files) || typeof manifest.text!=='string' || !/^[a-f0-9]{64}$/.test(manifest.deleteToken)) throw new Error(t('加密数据无效'));
    let offset=16, counter=2;
    for(const file of manifest.files) {
      if(!Number.isSafeInteger(file.size) || file.size<0 || typeof file.name!=='string' || typeof file.type!=='string') throw new Error(t('加密数据无效'));
      file.offset=offset;file.counter=counter;file.frames=Math.max(1,Math.ceil(file.size/CHUNK));
      offset+=file.size+file.frames*16;counter+=file.frames;
    }
    if(!Number.isSafeInteger(offset) || counter>0xffffffff) throw new Error(t('加密数据无效'));
    manifest.size=offset;manifest.context=await digest(unhex(envelope.manifest));
    if(await digest(utf8.encode(manifest.deleteToken)) !== envelope.delete_hash) throw new Error(t('加密数据无效'));
    return manifest;
  }
  async function downloadCipher(url,manifest,envelope,key,signal,progress) {
    const temp = await temporary();
    try {
      const response = await fetch(url,{signal});
      if(!response.ok || !response.body) throw new Error(t('文件已过期或下载失败'));
      const reader=response.body.getReader();let received=0;
      try {
        for(;;) { const {done,value}=await reader.read();if(done) break;
          received+=value.length;if(received>manifest.size) throw new Error(t('加密数据无效'));
          await temp.write(value);progress(received,manifest.size,'下载中…');
        }
      } finally {await reader.cancel().catch(()=>{});}
      if(received!==manifest.size) throw new Error(t('文件下载不完整，请重试'));
      const blob=await temp.finish();
      await crypto.subtle.decrypt(params(envelope,1,manifest.context),key,await blob.slice(0,16).arrayBuffer());
      return {blob,dispose:()=>temp.dispose()};
    } catch(error) {await temp.dispose();throw error;}
  }
  async function decryptFile(blob,file,envelope,key,context,write) {
    let offset=file.offset;
    for(let chunk=0;chunk<file.frames;chunk++) {
      const length=Math.min(CHUNK,file.size-chunk*CHUNK)+16;
      const bytes=await crypto.subtle.decrypt(params(envelope,file.counter+chunk,context),key,await blob.slice(offset,offset+length).arrayBuffer());
      await write(bytes);offset+=length;
    }
  }
  function setupUpload() {
    const privacy=document.getElementById('privacy'), box=document.getElementById('sealed-options');
    const refresh=()=> {box.hidden=privacy.value!=='sealed'; document.getElementById('password-option').hidden=['public','unlisted'].includes(privacy.value);}; privacy.addEventListener('change',refresh);refresh();
    document.getElementById('generate-password').onclick=()=> {available();const input=document.getElementById('password_field');input.value=hex(random(16));input.type='text';};
  }
  return {prepare,derive,remember,recall,stored,forget,unlock,downloadCipher,decryptFile,setupUpload,available,t};
})();
