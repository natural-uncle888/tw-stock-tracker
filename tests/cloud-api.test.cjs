'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHandler,validateSnapshot,SECTIONS}=require('../netlify/lib/stockCloud');
const clone=x=>structuredClone(x);
function snapshot(value=1){
  return {schemaVersion:7,tx:[{id:1,code:'2330',price:value,qty:100}],cashBook:[],profitAdjustments:[],legacyAdjustments:[],corporateActions:[],
    portfolios:[{id:'main',name:'我的帳戶'}],settings:{feeRate:.1425},custom:[],names:{},categories:[],stockCategories:{},categoryMaster:{}};
}
// Transactional query mock for API contract tests. This is not a live PostgreSQL test.
function memoryDB(){
  let data={users:{},subs:{},sessions:{},heads:{},sections:{},history:{}}, backup=null;
  let stamp=0;const now=()=>new Date(1700000000000+1000*(++stamp)).toISOString();
  async function query(sql,args=[]){
    const q=sql.replace(/\s+/g,' ').trim();const [a,b,c,d,e]=args;
    const rows=x=>({rows:x});
    if(q==='BEGIN'){backup=clone(data);return rows([]);}
    if(q==='COMMIT'){backup=null;return rows([]);}
    if(q==='ROLLBACK'){if(backup)data=backup;backup=null;return rows([]);}
    if(q.startsWith('INSERT INTO stock_tracker_users')){
      const id=data.subs[b]||a;data.subs[b]=id;data.users[id]={id,email:c,display_name:d};return rows([data.users[id]]);
    }
    if(q.startsWith('INSERT INTO stock_tracker_heads')){data.heads[a]??={revision:0,schema_version:7,updated_at:now()};return rows([]);}
    if(q.startsWith('DELETE FROM stock_tracker_sessions WHERE token_hash')){delete data.sessions[a];return rows([]);}
    if(q.startsWith('DELETE FROM stock_tracker_sessions WHERE owner_id'))return rows([]);
    if(q.startsWith('INSERT INTO stock_tracker_sessions')){data.sessions[a]=b;return rows([]);}
    if(q.startsWith('SELECT u.id,u.email,u.display_name'))return rows(data.sessions[a]?[data.users[data.sessions[a]]]:[]);
    if(q.startsWith('SELECT h.revision,h.schema_version,h.updated_at'))return rows(data.heads[a]?[{...data.heads[a],sections:clone(data.sections[a]||{})}]:[]);
    if(q.startsWith('SELECT revision,schema_version,updated_at FROM stock_tracker_heads'))return rows(data.heads[a]?[clone(data.heads[a])]:[]);
    if(q.startsWith('INSERT INTO stock_tracker_versions')){data.history[a]??={};data.history[a][b]={revision:b,snapshot:JSON.parse(d),version_updated_at:e,archived_at:now()};return rows([]);}
    if(q.startsWith('INSERT INTO stock_tracker_sections')){data.sections[a]={...data.sections[a],...JSON.parse(b)};return rows([]);}
    if(q.startsWith('UPDATE stock_tracker_heads')){data.heads[a]={revision:data.heads[a].revision+1,schema_version:b,updated_at:now()};return rows([data.heads[a]]);}
    if(q.startsWith('DELETE FROM stock_tracker_versions')){let keys=Object.keys(data.history[a]||{}).map(Number).sort((x,y)=>y-x);keys.slice(b).forEach(k=>delete data.history[a][k]);return rows([]);}
    if(q.startsWith('SELECT revision,version_updated_at AS updated_at,archived_at'))return rows(Object.values(data.history[a]||{}).sort((x,y)=>y.revision-x.revision).slice(0,b).map(x=>({revision:x.revision,updated_at:x.version_updated_at,archived_at:x.archived_at})));
    if(q.startsWith('SELECT revision,snapshot,version_updated_at AS updated_at')){const x=data.history[a]?.[b];return rows(x?[{...x,updated_at:x.version_updated_at}]:[]);}
    throw Error('Unexpected query: '+q);
  }
  const db={query,connect:async()=>({query,release(){}}),state:()=>data};
  return db;
}
const origin='https://tracker.example';
const makeEvent=(method,action,data={},cookie='',override={})=>({
  httpMethod:method,rawUrl:origin+'/.netlify/functions/stock-cloud',
  queryStringParameters:method==='GET'?{action}:{},
  headers:{origin,host:'tracker.example','content-type':'application/json','x-stock-request':'1','sec-fetch-site':'same-origin',cookie,...override},
  body:method==='POST'?JSON.stringify({action,...data}):null
});
function fixture(){
  const db=memoryDB(), clientId='test.apps.googleusercontent.com';
  const handler=createHandler({poolProvider:()=>db,verify:async credential=>({sub:credential,email:credential.slice(-3)+'@example.com',name:'Test'}),config:()=>({databaseUrl:'secret',clientId})});
  const call=async(action,body={},cookie='',override={})=>{const res=await handler(makeEvent('POST',action,body,cookie,override));return {...res,json:JSON.parse(res.body)};};
  const login=async sub=>{const r=await call('login',{credential:'valid-test-google-token-'+sub});assert.equal(r.statusCode,200);return {cookie:r.headers['Set-Cookie'].split(';')[0],id:r.json.account.id};};
  return {handler,call,login,db};
}
test('validate sections: complete valid snapshot, rejects missing fields and wrong format',()=>{
  assert.equal(Object.keys(validateSnapshot(snapshot())).length,SECTIONS.length+1);
  assert.throws(()=>validateSnapshot({schemaVersion:7,tx:[]}));
  assert.throws(()=>validateSnapshot({...snapshot(),portfolios:[]}));
  assert.throws(()=>validateSnapshot({...snapshot(),schemaVersion:8}));
});
test('private GET blocked, configuration does not reveal connection string, cross-origin writes rejected',async()=>{
  const {handler,call}=fixture();
  const cfg=await handler(makeEvent('GET','config'));
  assert.equal(JSON.parse(cfg.body).enabled,true);assert(!cfg.body.includes('secret'));
  assert.equal((await handler(makeEvent('GET','snapshot'))).statusCode,405);
  assert.equal((await call('snapshot')).statusCode,401);
  assert.equal((await call('login',{credential:'valid-test-google-token-alice'},'',{origin:'https://evil.example'})).statusCode,403);
  assert.equal((await call('login',{credential:'valid-test-google-token-alice'},'',{'x-stock-request':''})).statusCode,403);
});
test('Google sub isolation, same-account revisions, idempotent retry, stale edits and history',async()=>{
  const {call,login,db}=fixture();
  const alice=await login('alice'),alicePhone=await login('alice'),bob=await login('bob');
  assert.equal(alice.id,alicePhone.id);assert.notEqual(alice.id,bob.id);
  assert.equal((await call('snapshot',{},alice.cookie)).json.revision,0);
  const first=await call('save',{accountId:alice.id,expectedRevision:0,snapshot:snapshot(101)},alice.cookie);
  assert.equal(first.statusCode,200);assert.equal(first.json.revision,1);
  assert.equal((await call('snapshot',{},alicePhone.cookie)).json.snapshot.tx[0].price,101);
  assert.equal((await call('snapshot',{},bob.cookie)).json.snapshot,null);
  assert.equal((await call('save',{accountId:alice.id,expectedRevision:0,snapshot:snapshot(900)},bob.cookie)).statusCode,409);
  assert.equal((await call('save',{accountId:alice.id,expectedRevision:0,snapshot:snapshot(101)},alicePhone.cookie)).json.unchanged,true);
  assert.equal((await call('save',{accountId:alice.id,expectedRevision:0,snapshot:snapshot(999)},alicePhone.cookie)).statusCode,409);
  assert.equal((await call('save',{accountId:alice.id,expectedRevision:1,snapshot:snapshot(202)},alicePhone.cookie)).json.revision,2);
  assert.equal((await call('history',{},alice.cookie)).json.versions[0].revision,1);
  assert.equal((await call('version',{revision:1},alice.cookie)).json.snapshot.tx[0].price,101);
  assert.equal((await call('version',{revision:1},bob.cookie)).statusCode,404);
  assert.equal((await call('history',{},bob.cookie)).json.versions.length,0);
  assert.equal((await call('save',{accountId:alice.id,expectedRevision:2,snapshot:{schemaVersion:7,tx:[]}},alice.cookie)).statusCode,422);
  assert.equal((await call('snapshot',{},alice.cookie)).json.snapshot.tx[0].price,202);
  assert(Object.keys(db.state().sessions).every(k=>/^[a-f0-9]{64}$/.test(k)));
});
test('logout revokes only that session, cookie protected, config disabled works',async()=>{
 const {call,login}=fixture();const a=await login('alice'),b=await login('alice');
 const out=await call('logout',{},a.cookie);assert.equal(out.statusCode,200);assert.match(out.headers['Set-Cookie'],/HttpOnly/);assert.match(out.headers['Set-Cookie'],/Max-Age=0/);assert.match(out.headers['Set-Cookie'],/Secure/);
 assert.equal((await call('snapshot',{},a.cookie)).statusCode,401);assert.equal((await call('snapshot',{},b.cookie)).statusCode,200);
 const disabled=createHandler({config:()=>({})});assert.equal(JSON.parse((await disabled(makeEvent('GET','config'))).body).enabled,false);
});
