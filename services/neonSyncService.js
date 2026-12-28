/* 台股損益管理 Neon Rev3 — account-scoped local recovery cache + revision-checked cloud storage. */
(function(window){
  'use strict';
  const ACTIVE_KEY='stock_neon_active_account_v1';
  const LANDING_KEY='stock_neon_google_landing_v1';
  const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const FIELDS=Object.freeze(['tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions','portfolios','settings','custom','names','categories','stockCategories','categoryMaster']);
  const ARRAYS=new Set(['tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions','portfolios','custom','categories']);
  const POLL_MS=90000, DEBOUNCE_MS=1800;
  const endpoint='/.netlify/functions/stock-cloud';
  const get=(k)=>{try{return localStorage.getItem(k)||'';}catch(_){return '';}};
  const rawAccount=get(ACTIVE_KEY);
  const accountId=UUID.test(rawAccount)?rawAccount:'';
  const storageKey=(k)=>accountId?'stock_neon_cache_v1:'+accountId+':'+k:k;
  const metaKey=storageKey('neon_sync_meta_v1');
  const recoveryKey=storageKey('neon_recovery_v1');
  const rt={vm:null,verified:false,working:false,applying:false,conflict:false,meta:null,config:null,timer:null,interval:null,lastCheck:0,googleInitialized:false,renderSerial:0,stopped:false};
  const clone=(v)=>JSON.parse(JSON.stringify(v));
  const obj=v=>v && typeof v==='object' && !Array.isArray(v);
  function canonical(v){
    if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
    if(obj(v)) return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
    return JSON.stringify(v);
  }
  async function fingerprint(v){
    const text=canonical(v);
    // WebCrypto SHA-256 compares normalized local data; auth is handled exclusively by the server.
    if(window.crypto?.subtle){
      const buffer=await window.crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
    }
    // Only for non-secure local development; retain the full canonical string rather than use a weak hash.
    return 'raw:'+text;
  }
  function initialState(){
    return {mode:accountId?'cloud':'local',status:'checking',message:'正在確認雲端服務…',enabled:false,configLoaded:false,account:null,
      revision:0,updatedAt:null,busy:false,conflict:false,history:[],historyLoaded:false,showLocalLogin:false,hasRecovery:!!get(recoveryKey)};
  }
  function state(){return rt.vm?.neonState;}
  function set(status,message){const s=state();if(s){s.status=status;s.message=message||'';s.busy=rt.working;s.conflict=rt.conflict;}}
  function readMeta(){
    try{const m=JSON.parse(get(metaKey));return obj(m)&&Number.isSafeInteger(m.revision)&&m.revision>=0&&typeof m.hash==='string'?m:null;}catch(_){return null;}
  }
  function saveMeta(revision,hash,updatedAt){
    const m={revision,hash,updatedAt:updatedAt||null};
    // Save baseline only after successful server write or complete local application.
    localStorage.setItem(metaKey,JSON.stringify(m));
    rt.meta=m;
    const s=state();s.revision=revision;s.updatedAt=m.updatedAt;
  }
  function makeSnapshot(vm){
    const backup=window.StockStorage.buildBackupPayload(vm), result={schemaVersion:window.StockStorage.SCHEMA_VERSION};
    FIELDS.forEach(k=>result[k]=backup[k]);
    return clone(result);
  }
  function validateSnapshot(snapshot){
    if(!obj(snapshot)||snapshot.schemaVersion!==window.StockStorage.SCHEMA_VERSION)throw Error('雲端資料版本不相容，已停止同步。');
    for(const k of FIELDS){if(ARRAYS.has(k)?!Array.isArray(snapshot[k]):!obj(snapshot[k]))throw Error('雲端資料不完整：'+k);}
    if(!snapshot.portfolios.some(p=>String(p?.id)==='main'))throw Error('雲端帳本結構不正確。');
    return snapshot;
  }
  function validateBackup(payload){
    if(!obj(payload)||!Array.isArray(payload.tx)||!Array.isArray(payload.cashBook)||('portfolios' in payload&&!Array.isArray(payload.portfolios)))throw Error('備份缺少交易或資金資料，已取消還原。');
    const version=Number(payload.schemaVersion||payload.version||0);
    if(version>window.StockStorage.SCHEMA_VERSION)throw Error('備份來自較新版本，請先升級網站。');
    if(version===window.StockStorage.SCHEMA_VERSION){
      for(const k of FIELDS){if(ARRAYS.has(k)?!Array.isArray(payload[k]):!obj(payload[k]))throw Error('備份資料分區缺失：'+k);}
      if(!payload.portfolios.some(p=>String(p?.id)==='main'))throw Error('備份缺少主要帳本。');
    }
    return payload;
  }
  function hasRecords(snapshot){
    return ['tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions','custom'].some(k=>snapshot[k]?.length) ||
      snapshot.portfolios?.length>1 || Object.keys(snapshot.stockCategories||{}).length>0;
  }
  async function api(action,body=null){
    const isPost=action!=='config';
    if(isPost && body===null)body={};
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),16000);
    try{
      const url=endpoint+(isPost?'':'?action='+encodeURIComponent(action));
      const response=await fetch(url,{method:isPost?'POST':'GET',cache:'no-store',credentials:'same-origin',
        headers:isPost?{'Content-Type':'application/json','Accept':'application/json','X-Stock-Request':'1'}:{Accept:'application/json'},
        ...(isPost?{body:JSON.stringify({action,...body})}:{}),signal:controller.signal});
      let result;try{result=await response.json();}catch(_){throw Error('雲端服務尚未部署或回應格式不正確。');}
      if(!response.ok){const error=Error(result.message||'雲端服務暫時無法使用。');error.status=response.status;error.code=result.error;error.detail=result;throw error;}
      return result;
    }finally{clearTimeout(timer);}
  }
  async function apiVersion(revision){return api('version',{revision});}
  function assertAccount(res){
    if(!accountId || get(ACTIVE_KEY)!==accountId || res?.account?.id!==accountId){const e=Error('目前 Google 帳號已切換，已停止同步，請重新登入。');e.code='account_changed';e.status=401;throw e;}
  }
  function notify(title,msg){if(rt.vm?.openInfoModal && rt.vm.isLoggedIn)rt.vm.openInfoModal(title,msg);else set('error',msg);}
  function conflict(revision,updatedAt,message){
    rt.conflict=true; const s=state();s.revision=Number(revision)||0;s.updatedAt=updatedAt||null;
    set('conflict',message||'其他裝置有新版資料，已暫停同步。請選擇保留的版本。');
  }
  function authGate(message){
    rt.verified=false;rt.conflict=false;clearTimeout(rt.timer);
    const s=state();s.account=null;s.history=[];s.historyLoaded=false;
    rt.vm.isLoggedIn=false;rt.vm.showNeonModal=false;
    set('auth',message||'請使用 Google 登入雲端帳本。');
    rt.vm.$nextTick(()=>renderGoogleButton(rt.vm,rt.vm.$refs.neonGoogleLogin));
  }
  function handleError(error){
    if(error.code==='revision_conflict'){
      conflict(error.detail?.revision,error.detail?.updatedAt,error.message);return;
    }
    if(error.status===401||error.code==='account_changed'){
      authGate(error.message);return;
    }
    set(navigator.onLine?'error':'offline',(error.message||'Neon 暫時無法連線。')+' 本機資料保留，尚未完成雲端同步。');
  }
  function persistLocal(){
    if(!rt.vm||rt.applying)return;
    window.StockStorage.saveCoreData(rt.vm);
    window.StockStorage.saveSettings(rt.vm.settings);
    window.StockStorage.saveMarketData(rt.vm);
  }
  function saveRecovery(){
    const recovery={savedAt:new Date().toISOString(),payload:window.StockStorage.buildBackupPayload(rt.vm)};
    // Don't overwrite local edits until a recovery copy was actually persisted.
    localStorage.setItem(recoveryKey,JSON.stringify(recovery));state().hasRecovery=true;
  }
  function backupForSnapshot(snapshot){
    return {...window.StockStorage.buildBackupPayload(rt.vm),...snapshot,version:snapshot.schemaVersion,exportedAt:new Date().toISOString()};
  }
  async function applyRemote(res,{recover=false}={}){
    assertAccount(res);if(!res.snapshot)throw Error('雲端目前沒有已儲存版本。');
    const validated=validateSnapshot(res.snapshot),rollback=window.StockStorage.buildBackupPayload(rt.vm);
    if(recover)saveRecovery();
    rt.applying=true;
    try{
      window.StockStorage.applyBackupPayload(backupForSnapshot(validated),rt.vm);
      if(rt.vm.recomputeAllTradesAndValidate && rt.vm.recomputeAllTradesAndValidate()===false)
        throw Error('雲端交易校驗未通過，本機未被取代。');
      window.StockStorage.saveCoreData(rt.vm);
      await rt.vm.$nextTick();
      const applied=makeSnapshot(rt.vm), appliedCanonical=canonical(applied), hash=await fingerprint(applied);
      saveMeta(res.revision,hash,res.updatedAt);
      rt.conflict=false;
      if(canonical(makeSnapshot(rt.vm))!==appliedCanonical)set('pending','雲端已載入，仍有新變更待同步。');
      else set('synced','已載入 Neon 雲端資料。');
    }catch(e){
      try{window.StockStorage.applyBackupPayload(rollback,rt.vm);}catch(_){}
      throw e;
    }finally{rt.applying=false;}
  }
  async function push({expected=null,explicit=false}={}){
    if(!rt.verified || (!explicit&&rt.conflict))return;
    const snapshot=makeSnapshot(rt.vm),hash=await fingerprint(snapshot), base=rt.meta;
    if(!explicit && base && hash===base.hash){set('synced',base.revision?'已與 Neon 同步。':'雲端帳本尚無資料，新增後將自動儲存。');return;}
    if(expected===null && !base)throw Error('缺少同步基準，請先重新載入雲端。');
    persistLocal();
    set('saving','正在將變更儲存到 Neon…');
    const res=await api('save',{accountId,expectedRevision:expected===null?base.revision:expected,snapshot});
    assertAccount(res);saveMeta(res.revision,hash,res.updatedAt);
    rt.conflict=false;
    const current=await fingerprint(makeSnapshot(rt.vm));
    if(current!==hash){
      set('pending','仍有新變更待同步。');schedule(rt.vm);
    }else set('synced','已儲存至 Neon。');
  }
  async function syncNow(vm,{force=false}={}){
    if(vm!==rt.vm||!accountId||!rt.verified||!vm.isLoggedIn||rt.working||rt.applying||rt.conflict)return;
    if(!navigator.onLine){set('offline','離線中，已保留本機資料；恢復連線後同步。');return;}
    if(!force && document.hidden)return;
    rt.working=true;state().busy=true;rt.lastCheck=Date.now();
    try{
      const before=makeSnapshot(vm), beforeCanonical=canonical(before), hash=await fingerprint(before);
      if(!rt.meta){throw Error('同步基準缺失，請重新登入');}
      if(hash!==rt.meta.hash){await push();return;}
      const remote=await api('meta');assertAccount(remote);
      if(remote.revision===rt.meta.revision){if(canonical(makeSnapshot(vm))!==beforeCanonical){set('pending','仍有新變更待同步。');return;}set('synced',remote.revision?'已與 Neon 同步。':'雲端帳本尚無資料，新增後將自動儲存。');return;}
      const full=await api('snapshot');assertAccount(full);
      if(canonical(makeSnapshot(vm))!==beforeCanonical){
        conflict(full.revision,full.updatedAt);return;
      }
      await applyRemote(full);
    }catch(e){handleError(e);}
    finally{rt.working=false;state().busy=false;
      // A mutation could arrive while the request was in flight.
      if(!rt.conflict&&rt.verified&&state().status==='pending')schedule(vm);
    }
  }
  function schedule(vm){
    if(vm!==rt.vm||!accountId||!rt.verified||rt.applying||!vm.isLoggedIn||rt.conflict)return;
    clearTimeout(rt.timer);
    if(!rt.working){
      set(navigator.onLine?'pending':'offline',navigator.onLine?'正在檢查本機變更…':'離線中，待恢復連線同步。');
    }
    rt.timer=setTimeout(()=>{
      if(rt.working){schedule(vm);return;}
      syncNow(vm,{force:false});
    },DEBOUNCE_MS);
  }
  async function bootAccount(){
    set('checking','正在驗證 Google 工作階段及雲端版本…');
    rt.vm.isLoggedIn=false;
    try{
      const remote=await api('snapshot');assertAccount(remote);
      if(remote.snapshot)validateSnapshot(remote.snapshot);
      state().account=remote.account;
      const local=makeSnapshot(rt.vm),hash=await fingerprint(local);
      rt.meta=readMeta();
      if(!rt.meta){
        if(hasRecords(local)){
          // Unknown local draft: never silently upload or overwrite even if the cloud is empty.
          conflict(remote.revision,remote.updatedAt,'此裝置有尚未建立同步基準的本機資料，請先選擇版本。');
        }else if(remote.snapshot) await applyRemote(remote);
        else {saveMeta(0,hash,null);set('synced','已連接空白 Neon 帳本。');}
      }else if(remote.revision===rt.meta.revision){
        state().revision=remote.revision;state().updatedAt=remote.updatedAt;
        set(hash===rt.meta.hash?'synced':'pending',hash===rt.meta.hash?'已與 Neon 同步。':'此裝置尚有未同步資料。');
      }else if(hash!==rt.meta.hash){
        conflict(remote.revision,remote.updatedAt);
      }else if(remote.snapshot)await applyRemote(remote);
      else conflict(remote.revision,remote.updatedAt,'雲端版本缺失，已停止自動覆蓋。');
      rt.verified=true;rt.vm.isLoggedIn=true;
      if(state().status==='pending')schedule(rt.vm);
    }catch(e){
      rt.verified=false;rt.vm.isLoggedIn=false;handleError(e);
    }
  }
  async function loadConfig(){
    if(rt.config)return rt.config;
    const config=await api('config');rt.config=config;
    state().enabled=!!config.enabled;state().configLoaded=true;
    return config;
  }
  async function renderGoogleButton(vm,target){
    if(!target||!target.isConnected)return;
    const serial=++rt.renderSerial;
    try{
      const cfg=await loadConfig();
      if(!cfg.enabled){set('unconfigured','Neon 尚未設定完成，原本本機帳本仍可使用。');return;}
      for(let i=0;i<40&&!window.google?.accounts?.id;i++)await new Promise(r=>setTimeout(r,250));
      if(serial!==rt.renderSerial||!target.isConnected)return;
      if(!window.google?.accounts?.id){set('error','Google 登入程式未載入，請檢查網路再重試。');return;}
      if(!rt.googleInitialized){
        window.google.accounts.id.initialize({client_id:cfg.clientId,callback:onGoogleCredential,auto_select:false});
        rt.googleInitialized=true;
      }
      target.replaceChildren();
      window.google.accounts.id.renderButton(target,{theme:'outline',size:'large',type:'standard',shape:'rectangular',text:'signin_with',locale:'zh_TW',width:Math.min(320,Math.max(200,target.clientWidth||280))});
    }catch(e){set('error',e.message||'無法載入 Neon 登入。');}
  }
  async function onGoogleCredential(result){
    if(rt.working)return;
    rt.working=true;state().busy=true;set('checking','正在驗證 Google 帳號…');
    try{
      const session=await api('login',{credential:result.credential});
      const id=session.account?.id;
      if(!UUID.test(id||''))throw Error('雲端帳號識別不正確。');
      // Migration is explicit and permitted only from the already unlocked legacy ledger and only into empty cloud data.
      if(!accountId && rt.vm.isLoggedIn && session.revision===0){
        const local=makeSnapshot(rt.vm);
        const approved=await window.StockDialog.confirm({variant:'info',title:'將舊本機帳本移轉至 Neon？',
          description:'目前 Google 帳號尚無雲端資料。可將已解鎖的本機帳本一次匯入；舊本機資料仍會保留，不會刪除。',
          details:[{label:'Google 帳號',value:session.account.email},{label:'交易紀錄',value:String(local.tx.length)},{label:'資金紀錄',value:String(local.cashBook.length)},{label:'帳本',value:String(local.portfolios.length)}],
          confirmText:'匯入並啟用同步',cancelText:'不匯入，開啟空白帳本'});
        if(approved){persistLocal();await api('save',{accountId:id,expectedRevision:0,snapshot:local});}
      }else if(!accountId && rt.vm.isLoggedIn && session.revision>0){
        await window.StockDialog.alert({title:'此 Google 帳號已有雲端帳本',description:'將開啟 Neon 已有的資料，舊本機帳本仍然保留，不會自動覆蓋或合併。'});
      }
      localStorage.setItem(ACTIVE_KEY,id);localStorage.removeItem(LANDING_KEY);
      window.location.reload();
    }catch(e){set('error',e.message+' 舊本機資料未被刪除。');}
    finally{rt.working=false;state().busy=false;}
  }
  async function start(vm){
    rt.vm=vm;rt.stopped=false;
    if(accountId)vm.isLoggedIn=false;
    else if(get(LANDING_KEY)==='1')vm.isLoggedIn=false;
    try{
      const cfg=await loadConfig();
      if(!cfg.enabled)set('unconfigured','Neon 尚未設定完成。');
      else if(accountId)await bootAccount();
      else set('local','可使用 Google 登入，啟用 Neon 雲端帳本。');
    }catch(e){handleError(e);}
    if(!vm.isLoggedIn)await vm.$nextTick(()=>renderGoogleButton(vm,vm.$refs.neonGoogleLogin));
    rt.interval=setInterval(()=>{if(!document.hidden && rt.verified)syncNow(vm);},POLL_MS);
    window.addEventListener('online',resume);
    window.addEventListener('offline',wentOffline);
    window.addEventListener('focus',resume);
    document.addEventListener('visibilitychange',resume);
    window.addEventListener('pagehide',onPageHide);
    window.addEventListener('storage',onStorage);
  }
  function resume(){
    if(rt.verified&&!document.hidden&&Date.now()-rt.lastCheck>3000)syncNow(rt.vm);
  }
  function wentOffline(){if(rt.verified&&!rt.conflict)set('offline','離線中，本機變更保留，連線後同步。');}
  function onPageHide(){if(rt.verified&&rt.vm?.isLoggedIn&&!rt.applying){try{persistLocal();}catch(_){}}}
  function onStorage(event){
    if(event.key===ACTIVE_KEY && accountId && event.newValue!==accountId){
      onPageHide();authGate('另一個分頁已切換帳號，請重新登入。');
    }
  }
  function stop(){
    clearTimeout(rt.timer);clearInterval(rt.interval);rt.stopped=true;
    window.removeEventListener('online',resume);window.removeEventListener('offline',wentOffline);
    window.removeEventListener('focus',resume);document.removeEventListener('visibilitychange',resume);
    window.removeEventListener('pagehide',onPageHide);window.removeEventListener('storage',onStorage);
  }
  async function open(vm){
    vm.showNeonModal=true;
    await vm.$nextTick();
    if(!accountId)await renderGoogleButton(vm,vm.$refs.neonGoogleModal);
  }
  async function retryLogin(vm,target){
    if(!rt.config?.enabled){rt.config=null;state().configLoaded=false;}
    return renderGoogleButton(vm,target);
  }
  function shouldGate(){return !!accountId||get(LANDING_KEY)==='1';}
  function openLegacyLogin(vm){
    localStorage.removeItem(LANDING_KEY);state().showLocalLogin=true;
    if(!accountId && vm.securityConfig?.enabled===false)vm.isLoggedIn=true;
  }
  async function logout(vm,{toLegacy=false}={}){
    if(rt.working)return;
    if(accountId && rt.verified){
      // Flush once before logout; if conflict/offline, explicitly warn that cache remains on this browser.
      if(!rt.conflict && navigator.onLine)await syncNow(vm,{force:true});
      const hash=await fingerprint(makeSnapshot(vm));
      if(rt.conflict||!rt.meta||hash!==rt.meta.hash){
        const approved=await window.StockDialog.confirm({variant:'warning',title:'本機還有未完成同步的變更',
          description:'登出後本機待同步資料仍將保留在此瀏覽器中。可先下載 JSON 備份，重新登入同一帳號再處理。',
          confirmText:'仍然登出',cancelText:'先不要登出'});
        if(!approved)return;
        try{persistLocal();}catch(e){notify('本機儲存失敗','請先下載本機 JSON 備份，再嘗試登出。');return;}
      }
    }
    rt.working=true;state().busy=true;
    try{
      await api('logout',{});
      // remove destination marker only after server session revoked.
      localStorage.removeItem(ACTIVE_KEY);
      if(toLegacy)localStorage.removeItem(LANDING_KEY);else localStorage.setItem(LANDING_KEY,'1');
      window.google?.accounts?.id?.disableAutoSelect?.();
      window.location.reload();
    }catch(e){
      // When setup is incomplete, the prior local ledger is still available (no server session can be confirmed).
      if(toLegacy&&!rt.verified){
        const approved=await window.StockDialog.confirm({variant:'warning',title:'離開雲端登入畫面？',
          description:'目前無法確認雲端工作階段是否已登出。僅切換到獨立的舊本機帳本，不會開啟雲端快取。',
          confirmText:'切換到舊本機帳本',cancelText:'保留目前畫面'});
        if(approved){localStorage.removeItem(ACTIVE_KEY);localStorage.removeItem(LANDING_KEY);window.location.reload();}
      }else notify('登出失敗',e.message+' 請在網路恢復後再登出。');
    }finally{rt.working=false;state().busy=false;}
  }
  async function resolveCloud(){
    if(!rt.verified||!rt.conflict||rt.working)return;
    rt.working=true;state().busy=true;
    try{
      const remote=await api('snapshot');assertAccount(remote);
      if(!remote.snapshot){notify('尚無雲端版本','雲端是空白帳本，可選擇將此裝置資料存入 Neon。');return;}
      const yes=await window.StockDialog.confirm({variant:'warning',title:'使用 Neon 雲端版本？',description:'將先把目前裝置帳本保存為本機救援快照，再載入 Neon 第 '+remote.revision+' 版；不會刪除雲端歷史。',confirmText:'建立救援並載入',cancelText:'取消'});
      if(!yes)return;
      await applyRemote(remote,{recover:true});
    }catch(e){handleError(e);}
    finally{rt.working=false;state().busy=false;}
  }
  async function resolveLocal(){
    if(!rt.verified||!rt.conflict||rt.working)return;
    rt.working=true;state().busy=true;
    try{
      const remote=await api('meta');assertAccount(remote);
      const yes=await window.StockDialog.confirm({variant:'danger',title:'以此裝置資料更新 Neon？',description:'這將以目前裝置完整帳本取代雲端第 '+remote.revision+' 版，既有雲端版會先保存至 Neon 歷史。若其他裝置又更新，操作會中止。',confirmText:'確定更新',cancelText:'取消'});
      if(!yes)return;
      await push({expected:remote.revision,explicit:true});
    }catch(e){handleError(e);}
    finally{rt.working=false;state().busy=false;}
  }
  function download(payload,name){
    const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));
    const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function downloadLocal(){download(window.StockStorage.buildBackupPayload(rt.vm),'stock_neon_local_'+new Date().toISOString().slice(0,10)+'.json');}
  function downloadRecovery(){try{const data=JSON.parse(get(recoveryKey));if(!data?.payload)throw Error('沒有可用救援快照。');download(data.payload,'stock_neon_recovery.json');}catch(e){notify('下載失敗',e.message);}}
  async function loadHistory(){
    if(!rt.verified||rt.working)return;
    rt.working=true;state().busy=true;
    try{const res=await api('history');assertAccount(res);state().history=res.versions;state().historyLoaded=true;}
    catch(e){handleError(e);}finally{rt.working=false;state().busy=false;}
  }
  async function downloadVersion(revision){
    if(!rt.verified||rt.working)return;rt.working=true;state().busy=true;
    try{const res=await apiVersion(revision);assertAccount(res);download(backupForSnapshot(validateSnapshot(res.snapshot)),'stock_neon_revision_'+revision+'.json');}
    catch(e){handleError(e);}finally{rt.working=false;state().busy=false;}
  }
  window.StockNeon=Object.freeze({storageKey,accountId,initialState,start,stop,schedule,open,openLegacyLogin,logout,syncNow,
    renderGoogleButton,retryLogin,shouldGate,resolveCloud,resolveLocal,downloadLocal,downloadRecovery,loadHistory,downloadVersion,validateBackup,saveRecovery,
    // Deterministic helpers available for the local automated regression harness.
    makeSnapshot,canonical});
})(window);
