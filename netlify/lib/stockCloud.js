'use strict';
const crypto = require('node:crypto');
const SECTIONS = Object.freeze([
  'tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions',
  'portfolios','settings','custom','names','categories','stockCategories','categoryMaster'
]);
const ARRAYS = new Set(['tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions','portfolios','custom','categories']);
const SCHEMA_VERSION = 7;
const HISTORY_LIMIT = 30;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SESSION_SECONDS = 14 * 24 * 60 * 60;
let pool;
function getPool() {
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 8000,
      idleTimeoutMillis: 10000, allowExitOnIdle: true, statement_timeout: 10000,
      application_name: 'tw-stock-tracker'
    });
  }
  return pool;
}
async function verifyGoogle(credential, clientId) {
  const { OAuth2Client } = require('google-auth-library');
  const ticket = await new OAuth2Client().verifyIdToken({idToken:credential,audience:clientId});
  const p = ticket.getPayload();
  if (!p || typeof p.sub !== 'string' || !p.sub || p.email_verified !== true || typeof p.email !== 'string') throw new Error('invalid_google_account');
  return {sub:p.sub,email:p.email,name:String(p.name || '').slice(0,180)};
}
class ApiError extends Error {
  constructor(status, code, message, extra={}) { super(message); this.status=status; this.code=code; this.extra=extra; }
}
function fail(status,code,message,extra) { throw new ApiError(status,code,message,extra); }
function isObject(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
function stable(x) {
  if (Array.isArray(x)) return '['+x.map(stable).join(',')+']';
  if (isObject(x)) return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
  return JSON.stringify(x);
}
function validateSnapshot(input) {
  if (!isObject(input) || input.schemaVersion !== SCHEMA_VERSION)
    fail(422,'invalid_snapshot','資料版本不相容，請更新網站。');
  const allowed = new Set(['schemaVersion',...SECTIONS]);
  if (Object.keys(input).some(k=>!allowed.has(k))) fail(422,'invalid_snapshot','資料包含未支援欄位。');
  const result = {schemaVersion:SCHEMA_VERSION};
  for (const section of SECTIONS) {
    const value=input[section];
    if (ARRAYS.has(section) ? !Array.isArray(value) : !isObject(value))
      fail(422,'invalid_snapshot','資料分區不完整：'+section);
    if (ARRAYS.has(section) && section!=='custom' && value.some(x=>!isObject(x)))
      fail(422,'invalid_snapshot','資料紀錄格式不正確：'+section);
    result[section]=value;
  }
  if (!result.portfolios.length || !result.portfolios.some(p=>String(p.id)==='main'))
    fail(422,'invalid_snapshot','缺少主要帳本，已停止儲存。');
  if (Buffer.byteLength(JSON.stringify(result),'utf8') > MAX_BODY_BYTES)
    fail(413,'too_large','帳本資料超過單次同步容量；請先下載本機備份。');
  return result;
}
async function transaction(db,fn) {
  const c=await db.connect();
  try { await c.query('BEGIN'); const output=await fn(c); await c.query('COMMIT'); return output; }
  catch(e) { try { await c.query('ROLLBACK'); } catch(_) {} throw e; }
  finally { c.release(); }
}
function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function headers(event) { return Object.fromEntries(Object.entries(event.headers||{}).map(([k,v])=>[k.toLowerCase(),v])); }
function localDev(event) {
  try { const u=new URL(event.rawUrl || 'https://'+headers(event).host);return ['localhost','127.0.0.1','[::1]'].includes(u.hostname) && u.protocol==='http:'; }
  catch(_) { return false; }
}
function cookieName(event) { return localDev(event) ? 'stock_neon_session_dev' : '__Host-stock_neon_session'; }
function cookie(event,token,maxAge=SESSION_SECONDS) {
  return cookieName(event)+'='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(localDev(event)?'':'; Secure');
}
function cookieToken(event) {
  const match=String(headers(event).cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName(event)+'='));
  const value=match?match.slice(cookieName(event).length+1):'';
  return /^[A-Za-z0-9_-]{43}$/.test(value)?value:'';
}
function verifySameOrigin(event) {
  const h=headers(event);
  if (h['x-stock-request']!=='1' || !/^application\/json(?:;|$)/i.test(h['content-type']||''))
    fail(403,'forbidden','請從本站操作。');
  if (h['sec-fetch-site'] && h['sec-fetch-site']!=='same-origin') fail(403,'forbidden','不允許跨站操作。');
  let origin;
  try { origin = new URL(h.origin); } catch(_) { fail(403,'forbidden','缺少本站來源驗證。'); }
  let target;
  try { target = new URL(event.rawUrl || (localDev(event)?'http://':'https://')+h.host); }
  catch(_) { fail(403,'forbidden','無法驗證本站來源。'); }
  if (origin.origin!==target.origin) fail(403,'forbidden','不允許跨站操作。');
}
function response(status,data,extra={}) {
  return {statusCode:status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store, max-age=0','Pragma':'no-cache','X-Content-Type-Options':'nosniff', 'Vary':'Cookie', ...extra},body:JSON.stringify(data)};
}
function account(row) { return {id:String(row.id),email:row.email,name:row.display_name}; }
async function authenticate(db,event) {
  const token=cookieToken(event);
  if (!token) fail(401,'auth_required','請先使用 Google 登入。');
  const r=await db.query(
    'SELECT u.id,u.email,u.display_name FROM stock_tracker_sessions s JOIN stock_tracker_users u ON u.id=s.owner_id WHERE s.token_hash=$1 AND s.expires_at>now()',
    [tokenHash(token)]);
  if (!r.rows.length) fail(401,'auth_required','Google 登入工作階段已到期，請重新登入。');
  return r.rows[0];
}
async function head(db,owner,withSnapshot=false) {
  // The join/aggregation is read as one statement: revision and sections come from the same PostgreSQL snapshot.
  const q=withSnapshot
    ? `SELECT h.revision,h.schema_version,h.updated_at,
       COALESCE((SELECT jsonb_object_agg(s.section,s.payload) FROM stock_tracker_sections s WHERE s.owner_id=h.owner_id),'{}'::jsonb) AS sections
       FROM stock_tracker_heads h WHERE h.owner_id=$1`
    : 'SELECT revision,schema_version,updated_at FROM stock_tracker_heads WHERE owner_id=$1';
  const r=await db.query(q,[owner]);
  if (!r.rows.length) return {revision:0,updatedAt:null,snapshot:null};
  const row=r.rows[0], revision=Number(row.revision);
  const data={revision,updatedAt:revision?row.updated_at:null};
  if (withSnapshot) data.snapshot=revision?{schemaVersion:Number(row.schema_version),...row.sections}:null;
  return data;
}
async function save(db,owner,expected,snapshot) {
  if (!Number.isSafeInteger(expected) || expected<0) fail(422,'invalid_revision','同步版本不正確。');
  const clean=validateSnapshot(snapshot);
  return transaction(db,async c=>{
    await c.query('INSERT INTO stock_tracker_heads(owner_id) VALUES($1) ON CONFLICT DO NOTHING',[owner]);
    const lock=await c.query('SELECT revision,schema_version,updated_at FROM stock_tracker_heads WHERE owner_id=$1 FOR UPDATE',[owner]);
    const old=await head(c,owner,true);
    // Idempotent retry: if a previous request committed but the response was lost, don't create a duplicate revision.
    if (old.snapshot && stable(old.snapshot)===stable(clean)) return {revision:old.revision,updatedAt:old.updatedAt,unchanged:true};
    if (old.revision!==expected)
      fail(409,'revision_conflict','另一台裝置已有新版資料，已停止覆蓋。',{revision:old.revision,updatedAt:old.updatedAt});
    if (old.snapshot) {
      await c.query(
        'INSERT INTO stock_tracker_versions(owner_id,revision,schema_version,snapshot,version_updated_at) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING',
        [owner,old.revision,Number(lock.rows[0].schema_version),JSON.stringify(old.snapshot),old.updatedAt]);
    }
    // One SQL statement, only physically update changed sections; unchanged data incurs no rewrite.
    const records=Object.fromEntries(SECTIONS.map(k=>[k,clean[k]]));
    await c.query(`INSERT INTO stock_tracker_sections(owner_id,section,payload)
      SELECT $1,key,value FROM jsonb_each($2::jsonb)
      ON CONFLICT(owner_id,section) DO UPDATE SET payload=EXCLUDED.payload,updated_at=now()
      WHERE stock_tracker_sections.payload IS DISTINCT FROM EXCLUDED.payload`,[owner,JSON.stringify(records)]);
    const saved=await c.query(
      'UPDATE stock_tracker_heads SET revision=revision+1,schema_version=$2,updated_at=now() WHERE owner_id=$1 RETURNING revision,updated_at',
      [owner,SCHEMA_VERSION]);
    await c.query(`DELETE FROM stock_tracker_versions v WHERE owner_id=$1 AND revision NOT IN
      (SELECT revision FROM stock_tracker_versions WHERE owner_id=$1 ORDER BY revision DESC LIMIT $2)`,[owner,HISTORY_LIMIT]);
    return {revision:Number(saved.rows[0].revision),updatedAt:saved.rows[0].updated_at,unchanged:false};
  });
}
function createHandler({poolProvider=getPool,verify=verifyGoogle,config=()=>({databaseUrl:process.env.DATABASE_URL,clientId:process.env.GOOGLE_CLIENT_ID})}={}) {
  return async event=>{
    try {
      const method=String(event.httpMethod||'GET').toUpperCase();
      if (!['GET','POST'].includes(method)) return response(405,{error:'method_not_allowed',message:'不支援此操作。'},{Allow:'GET, POST'});
      const q=event.queryStringParameters||{}, cfg=config();
      const enabled=!!cfg.databaseUrl && /^[\w.-]+\.apps\.googleusercontent\.com$/.test(cfg.clientId||'');
      if (method==='GET' && q.action==='config') return response(200,{enabled,clientId:enabled?cfg.clientId:'',schemaVersion:SCHEMA_VERSION});
      if (method==='GET') return response(405,{error:'method_not_allowed',message:'私密帳本操作僅允許 POST。'},{Allow:'POST'});
      if (!enabled) fail(503,'not_configured','Neon 尚未設定 DATABASE_URL 或 GOOGLE_CLIENT_ID。');
      if (method==='POST') verifySameOrigin(event);
      let body={};
      if (method==='POST') {
        const raw=event.isBase64Encoded?Buffer.from(event.body||'','base64').toString('utf8'):(event.body||'');
        if (Buffer.byteLength(raw,'utf8')>MAX_BODY_BYTES) fail(413,'too_large','帳本資料超過單次同步容量。');
        try { body=JSON.parse(raw); } catch(_) { fail(400,'bad_json','資料格式不正確。'); }
        if (!isObject(body)) fail(400,'bad_json','資料格式不正確。');
      }
      const db=poolProvider();
      if (method==='POST' && body.action==='login') {
        const credential=body.credential;
        if (typeof credential!=='string' || credential.length>12000 || credential.length<20) fail(401,'invalid_google','Google 登入憑證不正確。');
        let profile;
        try { profile=await verify(credential,cfg.clientId); } catch(_) { fail(401,'invalid_google','Google 登入驗證失敗，請重新登入。'); }
        const token=crypto.randomBytes(32).toString('base64url');
        const user=await transaction(db,async c=>{
          const r=await c.query(`INSERT INTO stock_tracker_users(id,google_sub,email,display_name)
            VALUES($1,$2,$3,$4) ON CONFLICT(google_sub) DO UPDATE
            SET email=EXCLUDED.email,display_name=EXCLUDED.display_name,last_login_at=now()
            RETURNING id,email,display_name`,[crypto.randomUUID(),profile.sub,profile.email,profile.name]);
          const user=r.rows[0];
          await c.query('INSERT INTO stock_tracker_heads(owner_id) VALUES($1) ON CONFLICT DO NOTHING',[user.id]);
          const prev=cookieToken(event);
          if (prev) await c.query('DELETE FROM stock_tracker_sessions WHERE token_hash=$1',[tokenHash(prev)]);
          await c.query('DELETE FROM stock_tracker_sessions WHERE owner_id=$1 AND expires_at<=now()',[user.id]);
          await c.query('INSERT INTO stock_tracker_sessions(token_hash,owner_id,expires_at) VALUES($1,$2,now()+($3::integer * interval \'1 second\'))',[tokenHash(token),user.id,SESSION_SECONDS]);
          return user;
        });
        return response(200,{account:account(user),...(await head(db,user.id))},{'Set-Cookie':cookie(event,token)});
      }
      if (method==='POST' && body.action==='logout') {
        const token=cookieToken(event);
        if (token) await db.query('DELETE FROM stock_tracker_sessions WHERE token_hash=$1',[tokenHash(token)]);
        return response(200,{ok:true},{'Set-Cookie':cookie(event,'',0)});
      }
      const user=await authenticate(db,event);
      const owner=user.id;
      // The account is always selected from the verified session. Client user/owner fields cannot choose a DB tenant.
      if (body.action==='meta') return response(200,{account:account(user),...(await head(db,owner))});
      if (body.action==='history') {
        const r=await db.query('SELECT revision,version_updated_at AS updated_at,archived_at FROM stock_tracker_versions WHERE owner_id=$1 ORDER BY revision DESC LIMIT $2',[owner,HISTORY_LIMIT]);
        return response(200,{account:account(user),versions:r.rows.map(x=>({revision:Number(x.revision),updatedAt:x.updated_at,archivedAt:x.archived_at}))});
      }
      if (body.action==='version') {
        const revision=Number(body.revision);
        if (!Number.isSafeInteger(revision)||revision<=0) fail(400,'invalid_revision','版本不正確。');
        const r=await db.query('SELECT revision,snapshot,version_updated_at AS updated_at FROM stock_tracker_versions WHERE owner_id=$1 AND revision=$2',[owner,revision]);
        if (!r.rows.length) fail(404,'not_found','找不到指定的歷史版本。');
        return response(200,{account:account(user),revision,snapshot:r.rows[0].snapshot,updatedAt:r.rows[0].updated_at});
      }
      if (body.action==='snapshot') return response(200,{account:account(user),...(await head(db,owner,true))});
      if (method==='POST' && body.action==='save') {
        if (body.accountId!==String(owner)) fail(409,'account_changed','目前 Google 帳號已切換，已阻止寫入其他帳號。');
        return response(200,{account:account(user),...(await save(db,owner,body.expectedRevision,body.snapshot))});
      }
      fail(400,'unknown_action','不支援此操作。');
    } catch(e) {
      if (e instanceof ApiError) return response(e.status,{error:e.code,message:e.message,...e.extra});
      if (e && e.code==='42P01') return response(503,{error:'schema_missing',message:'資料庫尚未初始化，請先執行 neon-schema.sql。'});
      console.error('[stock-cloud] service failure',String(e?.code||e?.name||'unknown'));
      return response(503,{error:'service_unavailable',message:'Neon 暫時無法連線，本機資料仍保留。請稍後重試。'});
    }
  };
}
module.exports={createHandler,validateSnapshot,stable,SECTIONS,SCHEMA_VERSION};
