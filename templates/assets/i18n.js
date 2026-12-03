(() => {
  let override;
  try { override = localStorage.getItem('microbin-language'); } catch (_) {}
  const browserLanguage = (navigator.languages || [navigator.language]).find(tag => /^(zh|en)(-|$)/i.test(tag)) || 'en';
  let language = ['en', 'zh-CN'].includes(override) ? override : (browserLanguage.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en');
  const patterns = [
    [/^已选 (\d+) \/ (\d+) 条$/, 'Selected $1 / $2'],
    [/^已复制 (\d+) 条分享链接。$/, 'Copied $1 share links.'],
    [/^已删除 (\d+) 条分享。$/, 'Deleted $1 shares.'],
    [/^确定删除这 (\d+) 条分享及其文件？$/, 'Delete these $1 shares and their files?'],
    [/^删除未完成：(.*)。可刷新列表确认后重试。$/, 'Deletion incomplete: $1. Refresh the list before retrying.'],
    [/^上传 (\d+)%$/, 'Uploading $1%'], [/^正在上传：(.*)$/, 'Uploading: $1'],
    [/^上传失败（HTTP (\d+)）$/, 'Upload failed (HTTP $1)'],
    [/^连接中断，正在重试当前分片（(\d+)\/2）…$/, 'Connection interrupted. Retrying chunk ($1/2)…'],
    [/^(\d+) 个文件$/, '$1 files'],
    [/^选择分享 (.*)$/, 'Select share $1'],
  ];
  function t(text) {
    const key = text.trim().replace(/\s+/g, ' ');
    const dict = MicrobinMessages[language];
    let value = dict[key];
    if (language === 'en' && value === undefined) {
      for (const [pattern, replacement] of patterns) if (pattern.test(key)) { value = key.replace(pattern, replacement); break; }
      if (key.startsWith('示例 /')) value = key.replace('示例 /','Example /').replace(' · 剩余 ', ' · Available ').replace(' 个编号',' IDs').replace(' · 原版生成规则',' · Original ID generation').replace(' · 支持固定前缀、[a-z]、[abc]、{5}；最多 32 位',' · Prefixes, [a-z], [abc], {5}; up to 32 characters');
      if (key.startsWith('点击文件区域选择附件，')) value = 'Select or drop multiple files. Maximum unencrypted file size: ' + (key.match(/(\d+) MiB/) || [,''])[1] + ' MiB. Uploads over 64 MiB use 16 MiB chunks with retries, progress and cancellation. Keep this page open; refreshing or restarting the server requires a new upload.';
    }
    return value !== undefined ? text.replace(text.trim(), value) : text;
  }
  const selectors = '[data-i18n], #nav, .intro, .help, .visitor-card, #share-panel, .share-toolbar, .site-footer, label, option, optgroup, button, input[type="submit"], th, #selection-count, #batch-status, #link-format-hint, #upload-status, #attach-file-button, #empty-list, .qr-card';
  function translate(root) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {acceptNode: n => n.parentElement.closest('script,style,pre,code,textarea,[translate="no"]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT});
    let node;
    while ((node = walk.nextNode())) { const value = t(node.nodeValue); if (value !== node.nodeValue) node.nodeValue = value; }
    for (const name of ['placeholder','aria-label','label']) if (root.hasAttribute(name)) { const value=t(root.getAttribute(name)); if (value!==root.getAttribute(name)) root.setAttribute(name,value); }
    if (root.matches('input[type="submit"]')) { const value=t(root.value); if(value!==root.value) root.value=value; }
  }
  function refresh() {
    document.documentElement.lang = language;
    document.querySelectorAll(selectors + ', input[placeholder], textarea[placeholder]').forEach(translate);
  }
  const script = document.currentScript;
  const endpoint = new URL('../visitor', script.src);
  const ready = fetch(endpoint, {credentials:'same-origin',cache:'no-store'}).then(r => { if (!r.ok) throw new Error('identity unavailable'); return r.json(); });
  window.MicrobinI18n = {ready: ready.catch(() => null), get language() {return language;}, t, start() {
    const nav=document.getElementById('nav');
    if(nav) {
      const select=document.createElement('select'); select.className='language-select'; select.setAttribute('aria-label','Language / 语言');
      select.innerHTML='<option value="auto">Language · Auto</option><option value="en">English</option><option value="zh-CN">简体中文</option>';
      select.value=override || 'auto'; select.addEventListener('change',()=> {try { if(select.value==='auto') localStorage.removeItem('microbin-language'); else localStorage.setItem('microbin-language',select.value); } catch(_) {} location.reload();});nav.append(select);
    }
    refresh();
    // Observe only interface regions, never uploaded text, code or filenames.
    document.querySelectorAll(selectors).forEach(root => new MutationObserver(()=>translate(root)).observe(root,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['value']}));
    ready.then(data => {
      if (!override || override==='auto') language=data.language;
      const id=document.getElementById('visitor-id'); if(id) { id.setAttribute('translate','no'); id.textContent=data.id || '—'; }
      refresh();
    }).catch(()=> {const id=document.getElementById('visitor-id'); if(id) id.textContent=language==='zh-CN'?'暂不可用':'Unavailable';});
  }};
  // Attach a rejection handler immediately, even if a page fails before startup.
  ready.catch(()=>{});
})();
