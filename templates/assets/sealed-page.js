(async () => {
  'use strict';
  const cryptoUI = MicrobinSealed, t=cryptoUI.t, $=id=>document.getElementById(id);
  const panel=$('sealed-panel'), envelope=JSON.parse(panel.dataset.envelope), status=$('sealed-status');
  let key, manifest, cipher, busy=false;
  const objectURLs=[];
  const message=text=>{status.textContent=t(text);};
  const errorMessage=error=>message(error.name==='AbortError' || error.name==='NotAllowedError' ? '操作已取消' : error.name==='OperationError' ? '密码不正确或加密数据已损坏' : error.message);
  const progress=(loaded,total,label)=>{status.textContent=`${t(label)} ${total?Math.floor(loaded/total*100):100}%`;};
  async function savedState() {
    try { $('sealed-recall').hidden=!(await cryptoUI.stored(envelope.salt)); }
    catch(_) { $('sealed-recall').hidden=true; }
  }
  await savedState();
  async function open(saved) {
    if(busy)return;busy=true;
    const controller=new AbortController();$('sealed-cancel').onclick=()=>controller.abort();
    $('sealed-cancel').hidden=false;
    try {
      cryptoUI.available();message('解锁中…');
      const candidate=saved?await cryptoUI.recall(envelope):await cryptoUI.derive($('sealed-password').value,envelope.salt);
      const decoded=await cryptoUI.unlock(envelope,candidate);
      if(controller.signal.aborted)throw new DOMException('Cancelled','AbortError');
      if(!cipher)cipher=await cryptoUI.downloadCipher(panel.dataset.file,decoded,envelope,candidate,controller.signal,progress);
      key=candidate;manifest=decoded;
      $('sealed-open').hidden=false;$('sealed-unlock').hidden=true;$('sealed-password').value='';
      $('sealed-text').textContent=manifest.text;$('sealed-text').hidden=!manifest.text;
      $('sealed-copy-text').hidden=!manifest.text;
      showFiles();message('已解锁');
    } catch(error){errorMessage(error);}
    finally{busy=false;$('sealed-cancel').hidden=true;}
  }
  $('sealed-unlock').onsubmit=event=>{event.preventDefault();if(!$('sealed-password').value){$('sealed-password').focus();return;}open(false);};
  $('sealed-recall').onclick=()=>open(true);
  $('sealed-save').onclick=async()=>{
    if(busy)return;busy=true;
    try{await cryptoUI.remember(envelope,key,$('sealed-storage').value);message('密钥已保存');await savedState();}
    catch(error){errorMessage(error);}finally{busy=false;}
  };
  $('sealed-forget').onclick=async()=>{
    try{await cryptoUI.forget(envelope.salt);message('已忘记此分享的密钥');await savedState();}catch(error){errorMessage(error);}
  };
  $('sealed-copy-link').onclick=async()=>{try{await navigator.clipboard.writeText($('share-url').value);message('已复制');}catch(error){errorMessage(error);}};
  $('sealed-copy-text').onclick=async()=>{try{await navigator.clipboard.writeText(manifest.text);message('已复制');}catch(error){errorMessage(error);}};
  $('sealed-delete').onclick=async()=>{
    if(busy || !confirm(t('确定删除这条分享及其附件吗？')))return;
    busy=true;
    try{
      const data=new FormData();data.set('password',manifest.deleteToken);
      const response=await fetch(panel.dataset.remove,{method:'POST',body:data});
      if(!response.ok || new URL(response.url).pathname!==new URL(panel.dataset.list,location.href).pathname)throw new Error(t('删除失败，请重试'));
      await cryptoUI.forget(envelope.salt).catch(()=>{});await cipher.dispose();location.href=panel.dataset.list;
    }catch(error){errorMessage(error);}finally{busy=false;}
  };
  function showFiles() {
    $('sealed-files').replaceChildren();
    for(const file of manifest.files){
      const row=document.createElement('div');row.className='sealed-file';
      const label=document.createElement('span');label.setAttribute('translate','no');label.textContent=`${file.name} · ${(file.size/1024/1024).toFixed(2)} MiB`;row.append(label);
      const button=document.createElement('button');button.textContent=t('下载');button.onclick=()=>save(file,false,row);row.append(button);
      if(/^image\/(png|jpeg|gif|webp|bmp|avif)$/.test(file.type) && file.size<=16*1024*1024){
        const preview=document.createElement('button');preview.textContent=t('预览');preview.onclick=()=>save(file,true,row);row.append(preview);
      }
      $('sealed-files').append(row);
    }
  }
  async function save(file,preview,row){
    if(busy)return;busy=true;
    let output;
    try{
      // A save picker runs in the click gesture; plaintext is streamed straight to the chosen file.
      if(!preview && file.size>32*1024*1024 && window.showSaveFilePicker){
        const handle=await window.showSaveFilePicker({suggestedName:file.name});output=await handle.createWritable();
      }else if(file.size>64*1024*1024){throw new Error(t('大文件下载需要 Chrome 文件保存功能'));}
      message('解密中…');const parts=[];
      await cryptoUI.decryptFile(cipher.blob,file,envelope,key,manifest.context,bytes=>output?output.write(bytes):parts.push(bytes));
      if(output){await output.close();output=null;}
      else{
        const url=URL.createObjectURL(new Blob(parts,{type:preview?file.type:'application/octet-stream'}));objectURLs.push(url);
        if(preview){const existing=row.querySelector('img');if(existing)existing.remove();const img=document.createElement('img');img.src=url;img.alt=file.name;row.append(img);}
        else{const link=document.createElement('a');link.href=url;link.download=file.name;link.click();}
      }
      message('已解锁');
    }catch(error){if(output)await output.abort().catch(()=>{});errorMessage(error);}finally{busy=false;}
  }
  window.addEventListener('pagehide',()=>{for(const url of objectURLs)URL.revokeObjectURL(url);cipher?.dispose();});
})();
