'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..');
const A='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
function localStorage(initial={}){
 const map=new Map(Object.entries(initial));
 return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k),map};
}
function snapshot(price=100){return{schemaVersion:7,tx:[{id:1,code:'2330',qty:100,price}],cashBook:[],profitAdjustments:[],legacyAdjustments:[],corporateActions:[],portfolios:[{id:'main',name:'我的帳戶'}],settings:{feeRate:.1425,discount:1,taxRate:.3,dayTradeTaxRate:.15,minFee:20},custom:[],names:{},categories:[{id:'core',name:'核心持股',label:'核心',shortLabel:'核心'}],stockCategories:{},categoryMaster:{}};}
function harness({id=A,remote={revision:0,snapshot:null},storage=localStorage(),sessionId=id}={}){
 if(id)storage.setItem('stock_neon_active_account_v1',id);else storage.removeItem('stock_neon_active_account_v1');
 const account={id:sessionId,email:sessionId+'@test.example',name:'Test'};
 let writes=0, requests=[];
 const online={onLine:true};
 const response=(status,data)=>({status,ok:status>=200&&status<300,json:async()=>structuredClone(data)});
 const fetch=async(url,opts={})=>{
   if(!online.onLine)throw Error('offline');
   const isConfig=url.includes('action=config'), body=opts.body?JSON.parse(opts.body):{};
   requests.push({url,method:opts.method,action:body.action});
   if(isConfig)return response(200,{enabled:true,clientId:'test.apps.googleusercontent.com'});
   assert.equal(opts.method,'POST','Every private read and write must use POST');
   assert.equal(opts.cache,'no-store');
   const data={account,revision:remote.revision,updatedAt:remote.revision?'2026-12-27T11:00:00Z':null};
   if(body.action==='snapshot')return response(200,{...data,snapshot:remote.snapshot});
   if(body.action==='meta')return response(200,data);
   if(body.action==='save'){
      if(body.accountId!==account.id)return response(409,{error:'account_changed',message:'account changed'});
      if(body.expectedRevision!==remote.revision) return response(409,{error:'revision_conflict',message:'rev conflict',revision:remote.revision,updatedAt:data.updatedAt});
      writes++;remote.snapshot=structuredClone(body.snapshot);remote.revision++;
      return response(200,{...data,revision:remote.revision,updatedAt:'2026-12-27T11:10:00Z'});
   }
   if(body.action==='history')return response(200,{account,versions:[]});
   return response(400,{message:'unknown'});
 };
 const win={crypto:crypto.webcrypto,addEventListener(){},removeEventListener(){},location:{reload(){}},StockDialog:{confirm:async()=>true,alert:async()=>true}};
 const doc={hidden:false,addEventListener(){},removeEventListener(){},createElement(){return {click(){}}}};
 const context={window:win,localStorage:storage,navigator:online,document:doc,fetch,AbortController,AbortSignal,TextEncoder,console,URL,Blob,
  setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){},Date};
 vm.createContext(context);
 for(const f of ['neonSyncService.js','storageService.js']) vm.runInContext(fs.readFileSync(path.join(root,'services',f),'utf8'),context);
 const service=win.StockNeon,store=win.StockStorage;
 const model={...store.loadInitialState(),neonState:service.initialState(),isLoggedIn:false,showNeonModal:false,securityConfig:{enabled:true},
   $refs:{},$nextTick:fn=>Promise.resolve().then(fn),recomputeAllTradesAndValidate:()=>true,openInfoModal(){}};
 return {service,store,model,account,remote,storage,online,requests,get writes(){return writes;}};
}
test('local data keys unchanged, cloud account caches isolated',()=>{
 const storage=localStorage({'tw_stock_tx_v6':JSON.stringify([{id:'legacy'}])});
 const a=harness({storage,id:A}),b=harness({storage,id:B});
 assert.match(a.store.KEYS.transactions,new RegExp(A));assert.match(b.store.KEYS.transactions,new RegExp(B));
 assert.notEqual(a.store.KEYS.transactions,b.store.KEYS.transactions);
 const local=harness({storage,id:''});
 assert.equal(local.store.KEYS.transactions,'tw_stock_tx_v6');assert.equal(JSON.parse(storage.getItem('tw_stock_tx_v6'))[0].id,'legacy');
});
test('auto-save revision, remote pull, offline local data, conflict and explicit local recovery',async()=>{
 const h=harness();await h.service.start(h.model);assert.equal(h.model.isLoggedIn,true);assert.equal(h.model.neonState.revision,0);assert.equal(h.writes,0);
 h.model.transactions=[{id:1,code:'2330',qty:100,price:100}];
 await h.service.syncNow(h.model,{force:true});assert.equal(h.remote.revision,1);assert.equal(h.remote.snapshot.tx[0].price,100);
 assert.equal(h.model.neonState.status,'synced');assert.equal(h.writes,1);
 await h.service.syncNow(h.model,{force:true});assert.equal(h.writes,1);
 // An online edit on the other device.
 h.remote.revision=2;h.remote.snapshot={...h.remote.snapshot,tx:[{id:1,code:'2330',qty:100,price:120}]};
 await h.service.syncNow(h.model,{force:true});assert.equal(h.model.transactions[0].price,120);assert.equal(h.model.neonState.revision,2);
 // Offline draft remains local and later persists.
 h.online.onLine=false;h.model.transactions[0].price=130;
 await h.service.syncNow(h.model,{force:true});assert.equal(h.model.neonState.status,'offline');assert.equal(h.remote.snapshot.tx[0].price,120);
 h.online.onLine=true;await h.service.syncNow(h.model,{force:true});assert.equal(h.remote.snapshot.tx[0].price,130);assert.equal(h.remote.revision,3);
 h.model.transactions[0].price=160;h.remote.revision=4;h.remote.snapshot={...h.remote.snapshot,tx:[{id:1,code:'2330',qty:100,price:140}]};
 await h.service.syncNow(h.model,{force:true});assert.equal(h.model.neonState.status,'conflict');assert.equal(h.remote.snapshot.tx[0].price,140);assert.equal(h.model.transactions[0].price,160);
 await h.service.resolveCloud();assert.equal(h.model.transactions[0].price,140);assert.equal(h.model.neonState.conflict,false);
 const recovery=JSON.parse(h.storage.getItem('stock_neon_cache_v1:'+A+':neon_recovery_v1'));assert.equal(recovery.payload.tx[0].price,160);
 h.model.transactions[0].price=170;h.remote.revision=5;h.remote.snapshot={...h.remote.snapshot,tx:[{id:1,code:'2330',qty:100,price:150}]};
 await h.service.syncNow(h.model,{force:true});assert.equal(h.model.neonState.status,'conflict');
 await h.service.resolveLocal();assert.equal(h.remote.revision,6);assert.equal(h.remote.snapshot.tx[0].price,170);
});
test('wrong Google account never reveals cached cloud ledger; malformed backup is rejected',async()=>{
 const h=harness({id:A,sessionId:B,remote:{revision:5,snapshot:snapshot(777)}});
 await h.service.start(h.model);
 assert.equal(h.model.isLoggedIn,false);assert.equal(h.model.transactions.length,0);assert.equal(h.writes,0);
 assert.throws(()=>h.service.validateBackup({}));
 assert.throws(()=>h.service.validateBackup({schemaVersion:7,tx:[],cashBook:[]}));
});
test('fresh second device downloads active cloud revision without replacing legacy keys',async()=>{
 const storage=localStorage({'tw_stock_tx_v6':JSON.stringify([{id:'local-old'}])});
 const h=harness({id:A,storage,remote:{revision:1,snapshot:snapshot(345)}});
 await h.service.start(h.model);
 assert.equal(h.model.isLoggedIn,true);assert.equal(h.model.transactions[0].price,345);
 assert.equal(JSON.parse(storage.getItem('tw_stock_tx_v6'))[0].id,'local-old');
 assert.equal(h.writes,0);
});
