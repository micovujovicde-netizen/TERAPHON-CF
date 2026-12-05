// TERAPHON separate licensing Worker; adapted from the user-supplied BrakeMonster v4 flow.
// DO NOT deploy over BrakeMonster. Use a separate D1 and Worker route, and TERAPHON Creem products.
// Before allowing purchases, create three new Creem products and configure the env variables.
// This file is a prepared integration, not a claim that any real checkout was tested.
function configuredProducts(env) {
  return Object.freeze({
    monthly: env.TERA_PRODUCT_MONTHLY || 'prod_g1lpJZPJbfKTkhr8qiqbn',
    yearly: env.TERA_PRODUCT_YEARLY || 'prod_6cQTQHjizsAhj9BAkvJoIn',
    lifetime: env.TERA_PRODUCT_LIFETIME || 'prod_6fnL2AfTLkXb9WU1BYDZzL',
  });
}
function planMap(products) { return new Map(Object.entries(products).map(([k,v]) => [v,k])); }
function productsReady(env) {
  const ids = Object.values(configuredProducts(env));
  return ids.every(v => /^prod_[A-Za-z0-9]+$/.test(v)) && new Set(ids).size === 3;
}
const KNOWN_EVENTS = new Set(['subscription.paid', 'subscription.canceled',
  'subscription.expired', 'subscription.active', 'subscription.update',
  'subscription.paused', 'subscription.trialing', 'checkout.completed',
  'refund.created', 'dispute.created']);
const WRITE_EVENTS = new Set(['subscription.paid', 'subscription.canceled',
  'checkout.completed', 'refund.created', 'dispute.created']);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }});
}
function str(v, max = 1000) {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}
function id(v) { return str(typeof v === 'string' ? v : v?.id); }
function dateISO(v) {
  if (typeof v !== 'string') return null;
  const millis = Date.parse(v);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}
function customer(obj) { return id(obj?.customer) || id(obj?.order?.customer); }
function email(obj) { return str(obj?.customer?.email, 320); }
function product(obj) { return id(obj?.product) || id(obj?.order?.product) || id(obj?.subscription?.product); }
function testPayload(ev, obj) {
  // Check all known Creem sample/test markers *after signature verification*.
  const items = [ev, obj, obj?.order, obj?.subscription, obj?.customer,
    obj?.transaction, obj?.product];
  for (const v of items) {
    if (!v || typeof v !== 'object') continue;
    if (v.test === true || v.test_mode === true || v.is_test === true) return true;
    if (typeof v.mode === 'string' && ['test', 'sandbox'].includes(v.mode.toLowerCase())) return true;
    if (typeof v.environment === 'string' && ['test', 'sandbox'].includes(v.environment.toLowerCase())) return true;
    if (typeof v.id === 'string' && /^(?:evt|ch|ord|sub|tran|txn|cust|ref|disp)_test(?:_|$)/i.test(v.id)) return true;
  }
  return false;
}
async function signatureValid(raw, supplied, secret) {
  if (!secret || typeof secret !== 'string' || typeof supplied !== 'string' ||
      !/^[0-9a-fA-F]{64}$/.test(supplied.trim())) return false;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(secret),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const calc = new Uint8Array(await crypto.subtle.sign('HMAC',key,bytes.encode(raw)));
  const theirs = supplied.trim().match(/../g).map(hex=>parseInt(hex,16));
  let delta=0; for (let i=0;i<32;i++) delta |= calc[i]^theirs[i];
  return delta === 0;
}
// Client receives a 256-bit random installation token. Only its SHA-256 is stored server-side.
function bearer(request) {
  const auth=request.headers.get('Authorization')||'';
  const match=/^Bearer ([0-9a-f]{64})$/.exec(auth);
  return match ? match[1] : null;
}
async function deviceHash(token) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
}
const SITE_ORIGINS=new Set(['https://teraphonia.com','https://www.teraphonia.com']);
function withCors(response,request,origins=SITE_ORIGINS) {
  const origin=request.headers.get('Origin');
  if (!origin || !origins.has(origin)) return response;
  const headers=new Headers(response.headers);
  headers.set('access-control-allow-origin',origin);
  headers.set('access-control-allow-methods','GET, POST, OPTIONS');
  headers.set('access-control-allow-headers','Authorization, Content-Type');
  headers.set('vary','Origin');
  return new Response(response.body,{status:response.status,headers});
}
function billingOn(env) { return env.BILLING_ENABLED === 'true' && Boolean(env.CREEM_API_KEY) && Boolean(env.CREEM_WEBHOOK_SECRET) && Boolean(env.DB) && productsReady(env); }
async function entitlement(db,hash,products) {
  const rows=await db.prepare(`SELECT l.status,l.expires_at,l.product_id
    FROM licenses l INNER JOIN license_devices d ON d.license_id=l.id
    WHERE d.token_hash=?1`).bind(hash).all();
  const now=Date.now(); let validUntil=0; let type='inactive'; let activePlan='free';
  for (const r of rows.results||[]) {
    if(r.status==='lifetime' && r.product_id===products.lifetime) {
      return {active:true,validUntil:253402300799000,plan:'lifetime',entitlementType:'lifetime',status:'Lifetime'};
    }
    if(!['active','canceled'].includes(r.status) ||
        ![products.monthly,products.yearly].includes(r.product_id)) continue;
    const until=Date.parse(r.expires_at||'');
    if(Number.isFinite(until) && until>now && until>validUntil) {
      validUntil=until;type=r.status==='canceled'?'Canceled — access until paid period ends':'Active';
      activePlan = r.product_id === products.yearly ? 'yearly' : 'monthly';
    }
  }
  return {active:validUntil>now,validUntil,plan:activePlan,entitlementType:validUntil>now?'paid':'free',status:type};
}
const TRIAL_MS = 7 * 86_400_000;
async function trialEntitlement(db, fingerprint, start = true) {
  if (!/^[a-f0-9]{64}$/.test(fingerprint || ''))
    return {active:false,validUntil:0,plan:'free',entitlementType:'free',status:'No trial identity'};
  const now = Date.now();
  if(start) await db.prepare('INSERT OR IGNORE INTO teraphon_trial_devices (device_fingerprint,first_seen_ms) VALUES (?1,?2)')
    .bind(fingerprint,now).run();
  const row = await db.prepare('SELECT first_seen_ms FROM teraphon_trial_devices WHERE device_fingerprint=?1')
    .bind(fingerprint).first();
  const firstSeen = Number(row?.first_seen_ms);
  const until = Number.isSafeInteger(firstSeen) && firstSeen > 0 ? firstSeen + TRIAL_MS : 0;
  if(!until) return {active:false,validUntil:0,plan:'free',entitlementType:'free',status:'Trial not started'};
  return until > now
    ? {active:true,validUntil:until,plan:'trial',entitlementType:'trial',status:'7-day TERAPHON trial'}
    : {active:false,validUntil:0,plan:'free',entitlementType:'free',status:'7-day trial ended'};
}


// Three-device activation, isolated to TERAPHON. Codes are stored AES-GCM encrypted;
// server key stays in a Cloudflare secret (ACTIVATION_ENCRYPTION_KEY).
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function normalizedActivationCode(value) {
  if (typeof value !== 'string') return null;
  const canonical=value.toUpperCase().replace(/[\s-]/g,'');
  return /^TP1[0-9A-HJKMNP-TV-Z]{26}$/.test(canonical) ? canonical : null;
}
async function sha256(input) {
  const bytes=await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
}
function generateActivationCode() {
  const random=crypto.getRandomValues(new Uint8Array(26));
  const text=Array.from(random,v=>CODE_ALPHABET[v % CODE_ALPHABET.length]).join('');
  return 'TP1'+text;
}
function displayActivationCode(raw) {
  const text=raw.slice(3);
  return 'TP1-'+[text.slice(0,5),text.slice(5,10),text.slice(10,15),text.slice(15,20),text.slice(20)].join('-');
}
async function activationKey(env) {
  const b64=env.ACTIVATION_ENCRYPTION_KEY;
  if (typeof b64!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(b64)) throw new Error('Activation secret missing');
  const raw=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
  if(raw.length!==32) throw new Error('Wrong activation key length');
  return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
}
function b64(bytes) { return btoa(String.fromCharCode(...bytes)); }
function unb64(str) { return Uint8Array.from(atob(str),c=>c.charCodeAt(0)); }
async function protectCode(env,raw) {
  const nonce=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce},await activationKey(env),new TextEncoder().encode(raw));
  return {nonce:b64(nonce),cipher:b64(new Uint8Array(encrypted))};
}
async function restoreCode(env,record) {
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(record.code_nonce)},
    await activationKey(env),unb64(record.code_cipher));
  const code=new TextDecoder().decode(bytes);
  if (!normalizedActivationCode(code) || await sha256(code)!==record.code_hash) throw new Error('Activation code corrupted');
  return code;
}
function licensed(row,products) {
  if(!row) return false;
  if(row.status==='lifetime') return row.product_id===products.lifetime;
  return ['active','canceled'].includes(row.status) &&
    [products.monthly,products.yearly].includes(row.product_id) &&
    Date.parse(row.expires_at||'')>Date.now();
}
async function installedPaidLicense(db,hash,products) {
  const rows=await db.prepare(`SELECT l.id,l.product_id,l.status,l.expires_at,l.last_event_ms
    FROM licenses l INNER JOIN license_devices d ON l.id=d.license_id
    WHERE d.token_hash=?1 ORDER BY l.last_event_ms DESC`).bind(hash).all();
  return (rows.results||[]).find(row=>licensed(row,products))||null;
}
async function usedSlots(db,licenseId) {
  const row=await db.prepare('SELECT COUNT(*) AS used FROM license_devices WHERE license_id=?1')
    .bind(licenseId).first();
  return Number(row?.used||0);
}
async function codeLicense(db,raw,products) {
  const codeHash=await sha256(raw);
  const row=await db.prepare(`SELECT l.id,l.product_id,l.status,l.expires_at
      FROM teraphon_activation_codes c JOIN licenses l ON c.license_id=l.id
      WHERE c.code_hash=?1`).bind(codeHash).first();
  return licensed(row,products)?row:null;
}
async function smallRequest(request) {
  const raw=await request.text();
  if(raw.length>2048) throw new Error('Request too long');
  return JSON.parse(raw);
}
async function activationCodes(request,env,products,method,path) {
  if(!env.DB) return json({error:'D1 missing'},503);
  const token=bearer(request); if(!token) return json({error:'Unauthorized'},401);
  const hash=await deviceHash(token);
  try {
    if(path==='/v1/activation-code' && method==='GET') {
      if(!env.ACTIVATION_ENCRYPTION_KEY) return json({error:'Activation service not configured'},503);
      const license=await installedPaidLicense(env.DB,hash,products);
      if(!license) return json({error:'No active paid TERAPHON license on this device'},404);
      let row=await env.DB.prepare('SELECT * FROM teraphon_activation_codes WHERE license_id=?1')
        .bind(license.id).first();
      if(!row){
        const code=generateActivationCode(); const cipher=await protectCode(env,code);
        await env.DB.prepare(`INSERT OR IGNORE INTO teraphon_activation_codes
          (license_id,code_hash,code_cipher,code_nonce) VALUES(?1,?2,?3,?4)`)
          .bind(license.id,await sha256(code),cipher.cipher,cipher.nonce).run();
        row=await env.DB.prepare('SELECT * FROM teraphon_activation_codes WHERE license_id=?1')
          .bind(license.id).first();
      }
      const code=await restoreCode(env,row);
      return json({code:displayActivationCode(code),deviceLimit:3,used:await usedSlots(env.DB,license.id)});
    }
    if(method!=='POST')return json({error:'Method not allowed'},405);
    let data;try{data=await smallRequest(request)}catch{return json({error:'Invalid JSON'},400)}
    const code=normalizedActivationCode(data?.code);
    if(!code)return json({error:'Invalid activation code'},400);
    const license=await codeLicense(env.DB,code,products);
    if(!license)return json({error:'Invalid or expired TERAPHON license'},403);
    if(path==='/v1/activate') {
      // Atomic insert-if-slot-available prevents parallel activation from exceeding 3 devices.
      await env.DB.prepare(`INSERT OR IGNORE INTO license_devices (license_id,token_hash)
         SELECT ?1,?2 WHERE (SELECT COUNT(*) FROM license_devices WHERE license_id=?1)<3`)
        .bind(license.id,hash).run();
      const mine=await env.DB.prepare(`SELECT token_hash FROM license_devices WHERE license_id=?1 AND token_hash=?2`)
        .bind(license.id,hash).first();
      if(!mine)return json({error:'Three TERAPHON device slots are already occupied'},409);
      return json({active:true,deviceLimit:3,used:await usedSlots(env.DB,license.id)});
    }
    if(path==='/v1/devices' || path==='/v1/release') {
      const rows=(await env.DB.prepare(`SELECT token_hash FROM license_devices WHERE license_id=?1
         ORDER BY created_at ASC,token_hash ASC`).bind(license.id).all()).results||[];
      if(path==='/v1/devices')return json({deviceLimit:3,used:rows.length,
        devices:rows.map((row,i)=>({deviceId:row.token_hash.slice(0,16),slot:i+1,thisDevice:row.token_hash===hash}))});
      if(!/^[a-f0-9]{16}$/.test(data?.deviceId||''))return json({error:'Invalid device ID'},400);
      const target=rows.find(row=>row.token_hash.slice(0,16)===data.deviceId);
      if(!target)return json({error:'Device no longer registered'},404);
      await env.DB.prepare('DELETE FROM license_devices WHERE license_id=?1 AND token_hash=?2')
        .bind(license.id,target.token_hash).run();
      return json({released:true,deviceLimit:3,used:await usedSlots(env.DB,license.id)});
    }
    return json({error:'Not found'},404);
  }catch(error){console.error('TERAPHON activation failure:',String(error?.name||'unknown').slice(0,50));
    return json({error:'Activation temporarily unavailable'},503)}
}

function hashFromMetadata(obj) {
  const values=[obj?.metadata?.tera_device_hash,obj?.subscription?.metadata?.tera_device_hash];
  const val=values.find(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v));
  return val||null;
}
function bindingStatements(db,obj,eventType,productPlan) {
  const hash=hashFromMetadata(obj);
  if (!hash) return [];
  if (!productPlan.has(product(obj))) return [];
  let key=null;
  if(eventType==='subscription.paid') key=id(obj);
  if(eventType==='checkout.completed') {
    if(obj.status!=='completed'||obj?.order?.status!=='paid')return [];
    key=id(obj.subscription)||id(obj.order);
  }
  if (!key) return [];
  return [db.prepare(`INSERT OR IGNORE INTO license_devices (license_id,token_hash)
    SELECT ?1,?2
    WHERE (SELECT COUNT(*) FROM license_devices WHERE license_id=?1)<3
      AND NOT EXISTS (SELECT 1 FROM teraphon_released_slots WHERE license_id=?1 AND token_hash=?2)`)
    .bind(key,hash)];
}

const WEB_LINK_ORIGINS = new Set(['https://play.teraphonia.com','https://player.teraphonia.com']);
const TRIAL_LINK = '@trial';
const HEX_TOKEN = /^[a-f0-9]{64}$/;

async function consumeBrowserChallenge(db, challenge, licenseId, anchor, now) {
  return db.prepare(`UPDATE teraphon_web_links SET license_id=?1,anchor_hash=?2
    WHERE challenge_hash=?3 AND expires_at_ms>?4 AND anchor_hash IS NULL AND browser_hash<>?2
      AND (?1='@trial' OR EXISTS (
        SELECT 1 FROM license_devices WHERE license_id=?1 AND token_hash=?2
      )) RETURNING license_id`).bind(licenseId,anchor,await sha256(challenge),now).first();
}

async function confirmedWebTrial(db, fingerprint, now) {
  const trial=await db.prepare('SELECT first_seen_ms FROM teraphon_trial_devices WHERE device_fingerprint=?1')
    .bind(fingerprint).first();
  const validUntil=Number(trial?.first_seen_ms||0)+TRIAL_MS;
  return {active:Boolean(trial && validUntil>now),linked:Boolean(trial),plan:trial?'trial':null,
    status:trial?(validUntil>now?'trial':'trial_expired'):'inactive',validUntil:trial?validUntil:0};
}

async function billingPortal(env,anchor) {
      if(!billingOn(env) || !env.DB) return json({error:'Portal unavailable'},503);
      try {
        const owner=await env.DB.prepare(`SELECT l.creem_customer_id FROM licenses l
          JOIN license_devices d ON d.license_id=l.id WHERE d.token_hash=?1
          AND l.creem_customer_id IS NOT NULL ORDER BY l.last_event_ms DESC LIMIT 1`)
          .bind(anchor).first();
        if (!owner?.creem_customer_id) return json({error:'No verified TERAPHON purchase for this installation'},404);
        const response=await fetch('https://api.creem.io/v1/customers/billing', {
          method:'POST',redirect:'manual',
          headers:{'x-api-key':env.CREEM_API_KEY,'content-type':'application/json'},
          body:JSON.stringify({customer_id:owner.creem_customer_id})
        });
        if(!response.ok) return json({error:'Creem portal unavailable'},502);
        const payload=await response.json();
        let destination;try{destination=new URL(payload.customer_portal_link)}
        catch{return json({error:'Invalid portal response'},502)}
        if(destination.protocol!=='https:'||destination.username||destination.password||destination.port||
           !(destination.hostname==='creem.io'||destination.hostname.endsWith('.creem.io')))
          return json({error:'Untrusted portal URL'},502);
        return json({url:destination.toString()});
      }catch(error){console.error('TERAPHON portal error');return json({error:'Portal unavailable'},503)}
}

async function nativeWebAccess(request,env,products,path,anchor,now) {
  // Browser tokens and native credentials are intentionally independent. Local TERA
  // submits these requests over TLS and never returns its credential to the browser.
  if(request.headers.has('Origin')) return json({error:'Open the installed TERA app'},403);
  let input;
  try { input=await smallRequest(request); }
  catch { return json({error:'Invalid JSON'},400); }

  if(path.endsWith('/verify')) {
    if(typeof input?.browserToken!=='string'||!HEX_TOKEN.test(input.browserToken))
      return json({active:false});
    const link=await env.DB.prepare('SELECT license_id,anchor_hash FROM teraphon_web_links WHERE browser_hash=?1')
      .bind(await deviceHash(input.browserToken)).first();
    if(!link) return json({active:false});
    if(link.license_id===TRIAL_LINK){
      const teraFingerprint=typeof input.trialId==='string'&&HEX_TOKEN.test(input.trialId)
        ? await sha256('TERAPHON_WEB_TRIAL_V1:'+input.trialId) : anchor;
      if(link.anchor_hash!==teraFingerprint && link.anchor_hash!==input.legacyTrialId) return json({active:false});
      return json({active:(await confirmedWebTrial(env.DB,link.anchor_hash,now)).active});
    }
    if(link.anchor_hash!==anchor) return json({active:false});
    const licence=await env.DB.prepare(`SELECT l.product_id,l.status,l.expires_at FROM licenses l
      JOIN license_devices d ON l.id=d.license_id WHERE d.license_id=?1 AND d.token_hash=?2`)
      .bind(link.license_id,anchor).first();
    return json({active:licensed(licence,products)});
  }

  if(path.endsWith('/portal')) return billingPortal(env,anchor);

  if(path.endsWith('/checkout')) return checkout(new Request(request.url,{
    method:'POST',headers:request.headers,body:JSON.stringify({plan:input?.plan})
  }),env,products,true);

  const current=await installedPaidLicense(env.DB,anchor,products);
  if(path.endsWith('/devices') || path.endsWith('/release')) {
    if(!current) return json({error:'Active licence required'},403);
    const rows=(await env.DB.prepare(`SELECT token_hash FROM license_devices WHERE license_id=?1
      ORDER BY created_at,token_hash`).bind(current.id).all()).results||[];
    const devices=rows.map((row,i)=>({deviceId:row.token_hash.slice(0,16),slot:i+1,thisDevice:row.token_hash===anchor}));
    if(path.endsWith('/devices')) return json({devices,used:devices.length,deviceLimit:3});
    const target=devices.findIndex(device=>device.deviceId===input?.deviceId);
    if(target<0) return json({error:'Device no longer registered'},404);
    await env.DB.prepare('DELETE FROM license_devices WHERE license_id=?1 AND token_hash=?2')
      .bind(current.id,rows[target].token_hash).run();
    return json({released:true,used:await usedSlots(env.DB,current.id)});
  }

  const challenge=input?.challenge;
  if(typeof challenge!=='string'||!HEX_TOKEN.test(challenge)) return json({error:'Invalid challenge'},400);
  const pending=await env.DB.prepare(`SELECT browser_hash FROM teraphon_web_links
    WHERE challenge_hash=?1 AND expires_at_ms>?2 AND anchor_hash IS NULL`)
    .bind(await sha256(challenge),now).first();
  if(!pending || pending.browser_hash===anchor) return json({error:'Challenge expired, replaced, or already used'},409);

  let license=current;
  if(path.endsWith('/activate')) {
    const code=normalizedActivationCode(input?.code);
    if(!code) return json({error:'Invalid licence number'},400);
    license=await codeLicense(env.DB,code,products);
    if(!license) return json({error:'Invalid or expired licence'},403);
    // Match the legacy activation limit, and consume the pending browser challenge
    // in the same D1 transaction as the registration.
    const challengeHash=await sha256(challenge);
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO license_devices (license_id,token_hash)
        SELECT ?1,?2 WHERE (SELECT COUNT(*) FROM license_devices WHERE license_id=?1)<3
        AND EXISTS (SELECT 1 FROM teraphon_web_links
          WHERE challenge_hash=?3 AND expires_at_ms>?4 AND anchor_hash IS NULL)`)
        .bind(license.id,anchor,challengeHash,now),
      env.DB.prepare(`UPDATE teraphon_web_links SET license_id=?1,anchor_hash=?2
        WHERE challenge_hash=?3 AND expires_at_ms>?4 AND anchor_hash IS NULL
          AND EXISTS (SELECT 1 FROM license_devices WHERE license_id=?1 AND token_hash=?2)`)
        .bind(license.id,anchor,challengeHash,now)
    ]);
    const linked=await env.DB.prepare(`SELECT license_id FROM teraphon_web_links
      WHERE challenge_hash=?1 AND license_id=?2 AND anchor_hash=?3`).bind(challengeHash,license.id,anchor).first();
    return linked ? json({linked:true}) : json({error:'Device limit reached or link expired'},409);
  }
  if(license) {
    const linked=await consumeBrowserChallenge(env.DB,challenge,license.id,anchor,now);
    return linked ? json({linked:true}) : json({error:'Link expired'},409);
  }

  // New browser installations never create a new trial. The native app calls
  // this explicit route with its retained trial identity.
  const teraFingerprint=typeof input?.trialId==='string'&&HEX_TOKEN.test(input.trialId)
    ? await sha256('TERAPHON_WEB_TRIAL_V1:'+input.trialId) : anchor;
  const legacyFingerprint=typeof input?.legacyTrialId==='string'&&HEX_TOKEN.test(input.legacyTrialId)
    ? input.legacyTrialId : null;
  const fingerprint=legacyFingerprint||teraFingerprint;
  if(legacyFingerprint && legacyFingerprint!==teraFingerprint) {
    // The Android provider is paired to its local signed TERA companion. Keep
    // whichever trial date was already recorded first on either application.
    const first=await env.DB.prepare(`SELECT MIN(first_seen_ms) AS start FROM teraphon_trial_devices
      WHERE device_fingerprint IN (?1,?2)`).bind(legacyFingerprint,teraFingerprint).first();
    if(Number(first?.start)>0) await env.DB.batch([legacyFingerprint,teraFingerprint].map(identity=>
      env.DB.prepare(`INSERT INTO teraphon_trial_devices (device_fingerprint,first_seen_ms) VALUES (?1,?2)
        ON CONFLICT(device_fingerprint) DO UPDATE SET first_seen_ms=MIN(first_seen_ms,excluded.first_seen_ms)`)
        .bind(identity,Number(first.start))));
  }
  if(path.endsWith('/trial')) {
    const challengeHash=await sha256(challenge);
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO teraphon_trial_devices (device_fingerprint,first_seen_ms)
        SELECT ?1,?2 WHERE EXISTS (SELECT 1 FROM teraphon_web_links
          WHERE challenge_hash=?3 AND expires_at_ms>?2 AND anchor_hash IS NULL)`).bind(fingerprint,now,challengeHash),
      env.DB.prepare(`UPDATE teraphon_web_links SET license_id='@trial',anchor_hash=?1
        WHERE challenge_hash=?2 AND expires_at_ms>?3 AND anchor_hash IS NULL`).bind(fingerprint,challengeHash,now)
    ]);
    const linked=await env.DB.prepare(`SELECT license_id FROM teraphon_web_links
      WHERE challenge_hash=?1 AND license_id='@trial' AND anchor_hash=?2`).bind(challengeHash,fingerprint).first();
    if(!linked) return json({error:'Link expired'},409);
  } else {
    const trial=await confirmedWebTrial(env.DB,fingerprint,now);
    if(!trial.linked) return json({error:'No licence or trial on this device'},403);
    if(!await consumeBrowserChallenge(env.DB,challenge,TRIAL_LINK,fingerprint,now))
      return json({error:'Link expired'},409);
  }
  return json({linked:true});
}

const WEB_LINK_TTL_MS = 5 * 60_000;

async function webEntitlementReply(access, env, now) {
  const secret = env.WEB_ENTITLEMENT_SIGNING_KEY;
  if (access.active === true && typeof secret === 'string' && secret.length >= 32 && Number.isFinite(access.validUntil)) {
    const expires = Math.min(access.validUntil, now + 90_000);
    const payload = btoa(JSON.stringify({aud:'teraphon-wasm', exp:expires, nonce:crypto.randomUUID()})).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
    const key = await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(payload))), b=>b.toString(16).padStart(2,'0')).join('');
    return json({...access, webGrant:payload+'.'+sig, webGrantUntil:expires});
  }
  return json(access);
}

async function linkedWebAccess(request,env,products,path) {
  const origin=request.headers.get('Origin');
  if(origin && !WEB_LINK_ORIGINS.has(origin)) return json({error:'Origin forbidden'},403);
  if(env.WEB_DEVICE_LINK_ENABLED!=='true') return json({error:'Not found'},404);
  const expectedMethods={
    '/v2/web/entitlement':'GET',
    '/v2/web/link/prepare':'POST',
    '/v2/web/link/approve':'POST',
    '/v2/web/native/activate':'POST', '/v2/web/native/link':'POST',
    '/v2/web/native/trial':'POST', '/v2/web/native/devices':'POST',
    '/v2/web/native/release':'POST', '/v2/web/native/checkout':'POST', '/v2/web/native/portal':'POST', '/v2/web/native/verify':'POST'
  };
  if(!Object.hasOwn(expectedMethods,path)) return json({error:'Not found'},404);
  if(request.method==='OPTIONS') return new Response(null,{status:204,headers:{'cache-control':'no-store'}});
  if(request.method!==expectedMethods[path]) return json({error:'Method not allowed'},405);
  if(!env.DB) return json({error:'Database unavailable'},503);
  const token=bearer(request);
  if(!token) return json({error:'Unauthorized'},401);
  const hash=await deviceHash(token);
  const now=Date.now();

  if(path.startsWith('/v2/web/native/')) return nativeWebAccess(request,env,products,path,hash,now);
  if(path==='/v2/web/entitlement') {
    const link=await env.DB.prepare('SELECT license_id,anchor_hash FROM teraphon_web_links WHERE browser_hash=?1')
      .bind(hash).first();
    if(link?.license_id===TRIAL_LINK) return webEntitlementReply(await confirmedWebTrial(env.DB,link.anchor_hash,now),env,now);
    const license=await env.DB.prepare(`SELECT l.id,l.status,l.product_id,l.expires_at
      FROM teraphon_web_links w JOIN license_devices d
        ON d.license_id=w.license_id AND d.token_hash=w.anchor_hash
      JOIN licenses l ON l.id=d.license_id WHERE w.browser_hash=?1`).bind(hash).first();
    if(!license) return json({active:false,linked:false});
    const active=licensed(license,products);
    const plan=planMap(products).get(license.product_id)||null;
    return webEntitlementReply({
      active,linked:true,plan,status:license.status,expiresAt:license.expires_at,
      deviceLimit:3,used:await usedSlots(env.DB,license.id),
      validUntil:active?(license.status==='lifetime'?253402300799000:Date.parse(license.expires_at)):0
    },env,now);
  }
  if(path==='/v2/web/link/prepare') {
    const challenge=Array.from(crypto.getRandomValues(new Uint8Array(32)),
      byte=>byte.toString(16).padStart(2,'0')).join('');
    const expiresAt=now+WEB_LINK_TTL_MS;
    const pending=await env.DB.prepare(`INSERT INTO teraphon_web_links (challenge_hash,browser_hash,expires_at_ms)
      VALUES (?1,?2,?3) ON CONFLICT(browser_hash) DO UPDATE
      SET challenge_hash=excluded.challenge_hash,expires_at_ms=excluded.expires_at_ms
      WHERE teraphon_web_links.anchor_hash IS NULL RETURNING expires_at_ms`)
      .bind(await sha256(challenge),hash,expiresAt).first();
    return pending ? json({challenge,expiresAt},201) : json({error:'Browser already linked'},409);
  }
  const anchor=await installedPaidLicense(env.DB,hash,products);
  if(!anchor) return json({error:'Active registered installation required'},403);
  let input;
  try { input=await smallRequest(request); }
  catch { return json({error:'Invalid JSON'},400); }
  if(!/^[a-f0-9]{64}$/.test(input?.challenge||'')) return json({error:'Invalid challenge'},400);
  const approved=await env.DB.prepare(`UPDATE teraphon_web_links SET license_id=?1,anchor_hash=?2
    WHERE challenge_hash=?3 AND expires_at_ms>?4 AND anchor_hash IS NULL AND browser_hash<>?2
      AND EXISTS (SELECT 1 FROM license_devices WHERE license_id=?1 AND token_hash=?2)
    RETURNING license_id`)
    .bind(anchor.id,hash,await sha256(input.challenge),Date.now()).first();
  return approved ? json({linked:true}) : json({error:'Challenge expired, replaced, or already used'},409);
}
async function checkout(request,env,products,web=false) {
  if(!billingOn(env)) return json({error:'Checkout not enabled'},503);
  const rawToken=bearer(request);
  if(!rawToken) return json({error:'Invalid installation credential'},401);
  const raw=await request.text();if(raw.length>2048)return json({error:'Invalid request'},400);
  let input;try{input=JSON.parse(raw)}catch{return json({error:'Invalid JSON'},400)}
  const plan=input?.plan;
  if(!Object.hasOwn(products,plan))return json({error:'Unknown plan'},400);
  const hash=await deviceHash(rawToken);
  const creem=await fetch('https://api.creem.io/v1/checkouts',{
    method:'POST',headers:{'x-api-key':env.CREEM_API_KEY,'content-type':'application/json'},
    body:JSON.stringify({
      product_id:products[plan],units:1,
      request_id:crypto.randomUUID(),
      success_url:web ? 'https://play.teraphonia.com/?purchase=teraphon' : 'https://teraphonia.com/?purchase=teraphon',
      metadata:{tera_device_hash:hash,tera_origin:web?'teraphon_web':'teraphon_android'}
    }),redirect:'manual'
  });
  if(!creem.ok)return json({error:'Checkout provider unavailable'},502);
  const payload=await creem.json();
  let u;try{u=new URL(payload.checkout_url)}catch{return json({error:'Invalid checkout response'},502)}
  if(u.protocol!=='https:'||u.username||u.password||u.port||
    !(u.hostname==='creem.io'||u.hostname.endsWith('.creem.io')))
      return json({error:'Invalid checkout destination'},502);
  return json({url:u.toString()});
}


// TERAPHON-only transactional confirmation mail via Resend.
// One activation code permits three devices; no secrets or codes are logged.
// EMAIL_ENABLED defaults OFF until sender domain, Resend key and live webhook are verified.
function emailReady(env) {
  const sender=env.TERAPHON_EMAIL_FROM;
  return env.EMAIL_ENABLED==='true' && Boolean(env.RESEND_API_KEY) &&
    typeof sender==='string' && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(sender) &&
    Boolean(env.ACTIVATION_ENCRYPTION_KEY) && Boolean(env.DB);
}
async function ensureMailOutbox(db) {
  // Additive one-time migration. Existing license tables are never recreated/dropped.
  await db.prepare(`CREATE TABLE IF NOT EXISTS teraphon_email_outbox (
    license_id TEXT PRIMARY KEY NOT NULL,
    recipient_email TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER NOT NULL DEFAULT 0,
    message_id TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    sent_at TEXT
  )`).run();
}
async function codeForMail(env, licenseID) {
  let row=await env.DB.prepare('SELECT * FROM teraphon_activation_codes WHERE license_id=?1')
    .bind(licenseID).first();
  if(!row) {
    const code=generateActivationCode();
    const secured=await protectCode(env,code);
    await env.DB.prepare(`INSERT OR IGNORE INTO teraphon_activation_codes
      (license_id,code_hash,code_cipher,code_nonce) VALUES(?1,?2,?3,?4)`)
      .bind(licenseID,await sha256(code),secured.cipher,secured.nonce).run();
    row=await env.DB.prepare('SELECT * FROM teraphon_activation_codes WHERE license_id=?1')
      .bind(licenseID).first();
  }
  if(!row)throw new Error('Activation code storage unavailable');
  return displayActivationCode(await restoreCode(env,row));
}
function planLabel(plan, products) {
  if(plan===products.lifetime)return 'Lifetime';
  if(plan===products.yearly)return 'Yearly';
  if(plan===products.monthly)return 'Monthly';
  return 'Paid';
}
async function sendMailRecord(env, licenseID, products) {
  if(!emailReady(env))return;
  const db=env.DB;
  const row=await db.prepare(`SELECT o.license_id,o.recipient_email,o.state,o.last_attempt_at,
       l.product_id,l.status,l.expires_at
       FROM teraphon_email_outbox o JOIN licenses l ON l.id=o.license_id
       WHERE o.license_id=?1`).bind(licenseID).first();
  if(!row || row.state==='sent' || !licensed(row,products))return;
  // Atomic lease prevents concurrent webhooks from emailing the same customer.
  // The 5-minute expiry allows recovery after a Worker interruption.
  const now=Date.now();
  const claim=await db.prepare(`UPDATE teraphon_email_outbox
    SET state='sending',attempts=attempts+1,last_attempt_at=?2
    WHERE license_id=?1 AND (state='pending' OR (state='sending' AND last_attempt_at<?3))`)
    .bind(licenseID,now,now-300000).run();
  const changes=Number(claim?.meta?.changes??claim?.changes??0);
  if(changes!==1)return;
  try {
    const code=await codeForMail(env,licenseID);
    const subject='Your TERAPHON activation — 3 devices';
    const body=[
      'Thank you for your TERAPHON purchase.',
      '',
      'Plan: '+planLabel(row.product_id,products),
      'Your activation code: '+code,
      '',
      'One activation code unlocks TERAPHON on up to 3 devices.',
      'Open TERAPHON, choose Activate and enter this code on each device.',
      'Keep this email private. Do not share your code.',
      '',
      'TERAPHON — https://teraphonia.com',
    ].join('\n');
    const result=await fetch('https://api.resend.com/emails',{
      method:'POST',redirect:'manual',
      headers:{
        'Authorization':'Bearer '+env.RESEND_API_KEY,
        'Content-Type':'application/json',
        'Idempotency-Key':'teraphon-activation-'+(await sha256(licenseID)),
      },
      body:JSON.stringify({from:env.TERAPHON_EMAIL_FROM,
        to:[row.recipient_email],subject,text:body}),
    });
    if(!result.ok)throw new Error('Resend HTTP '+result.status);
    const response=await result.json();
    const msgId=str(response?.id,160);
    if(!msgId)throw new Error('Resend response missing ID');
    await db.prepare(`UPDATE teraphon_email_outbox SET state='sent',message_id=?2,
      sent_at=CURRENT_TIMESTAMP WHERE license_id=?1 AND state='sending'`)
      .bind(licenseID,msgId).run();
  } catch(error) {
    // Failed email must NEVER roll back a verified paid licence.
    try {
      await db.prepare(`UPDATE teraphon_email_outbox SET state='pending'
        WHERE license_id=?1 AND state='sending'`).bind(licenseID).run();
    } catch (_) { /* Leave the timed lease for a safe later retry. */ }
    console.error('TERAPHON activation mail needs retry',String(error?.name||'Error'));
  }
}
async function mailAfterVerifiedPayment(env, obj, eventType, action, products) {
  if(!emailReady(env) || !['paid','lifetime_paid','lifetime_paid_transaction_link_missing'].includes(action))return;
  const licenseID=eventType==='subscription.paid' ? id(obj) : id(obj.order);
  if(!licenseID)return;
  try {
    await ensureMailOutbox(env.DB);
    const row=await env.DB.prepare(`SELECT id,customer_email,status,product_id,expires_at
       FROM licenses WHERE id=?1`).bind(licenseID).first();
    if(!row || !licensed(row,products) || !row.customer_email ||
       !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(row.customer_email))return;
    await env.DB.prepare(`INSERT OR IGNORE INTO teraphon_email_outbox
       (license_id,recipient_email) VALUES(?1,?2)`)
       .bind(licenseID,row.customer_email).run();
    await sendMailRecord(env,licenseID,products);
  } catch(error) {
    // Payment is accepted even if the independent mail subsystem fails.
    console.error('TERAPHON activation mail queue deferred',String(error?.name||'Error'));
  }
}
async function retryPendingMail(env) {
  if(!emailReady(env))return;
  await ensureMailOutbox(env.DB);
  const rows=(await env.DB.prepare(`SELECT license_id FROM teraphon_email_outbox
    WHERE state='pending' OR (state='sending' AND last_attempt_at<?1)
    ORDER BY created_at ASC LIMIT 10`).bind(Date.now()-300000).all()).results||[];
  const products=configuredProducts(env);
  for(const item of rows)await sendMailRecord(env,item.license_id,products);
}

function eventStatement(db, event, action) {
  // Deliberately NOT INSERT OR IGNORE: duplicate ID causes atomic batch rollback,
  // so concurrent deliveries cannot both commit license changes.
  return db.prepare(`INSERT INTO webhook_events
    (event_id,event_type,status,processed_at)
    VALUES (?1,?2,?3,CURRENT_TIMESTAMP)`)
    .bind(event.id,event.eventType,action);
}
async function isAlreadyHandled(db,eventID) {
  return Boolean(await db.prepare('SELECT event_id FROM webhook_events WHERE event_id=?1')
    .bind(eventID).first());
}
async function saveEvent(db,event,action,changes=[]) {
  // Atomic D1 transaction: all license changes OR none are committed.
  await db.batch([...changes,eventStatement(db,event,action)]);
  return json({received:true,action});
}
function stmtPaid(db,obj,ms,productPlan) {
  const plan = productPlan.get(product(obj));
  if (plan !== 'monthly' && plan !== 'yearly') return {action:'unmatched_product',sql:[]};
  const subId=id(obj), custId=customer(obj), expires=dateISO(obj.current_period_end_date),
    txn=id(obj.last_transaction_id);
  // Grant only on a signed *paid* event with known product, customer and expiry.
  if (!subId || !custId || !expires || !txn || !['active','scheduled_cancel','canceled'].includes(obj.status))
    return {error:'Incomplete subscription.paid — requires verified transaction and period'};
  const s=db.prepare(`INSERT INTO licenses
    (id,creem_customer_id,creem_subscription_id,product_id,customer_email,
      status,expires_at,last_event_ms,last_paid_transaction_id,updated_at)
    VALUES (?1,?2,?3,?4,?5,'active',?6,?7,?8,CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      creem_customer_id=excluded.creem_customer_id,
      product_id=excluded.product_id,
      customer_email=COALESCE(excluded.customer_email, licenses.customer_email),
      status='active',expires_at=excluded.expires_at,
      last_event_ms=excluded.last_event_ms,
      last_paid_transaction_id=excluded.last_paid_transaction_id,
      updated_at=CURRENT_TIMESTAMP
    WHERE excluded.last_event_ms > licenses.last_event_ms AND
      (licenses.status != 'revoked' OR
       excluded.last_paid_transaction_id IS NOT licenses.last_paid_transaction_id)`)
    .bind(subId,custId,subId,product(obj),email(obj),expires,ms,txn);
  const transaction=db.prepare(`INSERT OR IGNORE INTO license_transactions
    (transaction_id,license_id) VALUES (?1,?2)`).bind(txn,subId);
  return {action:'paid',sql:[s,transaction]};
}
function stmtLifetime(db,obj,ms,products) {
  if (product(obj)!==products.lifetime) return {action:'unmatched_product',sql:[]};
  const order=obj.order, orderID=id(order), customerID=customer(obj),
    txn=id(order?.transaction)||id(obj.transaction);
  if (obj.status !== 'completed' || order?.status !== 'paid' || !orderID || !customerID)
    return {error:'Incomplete paid Lifetime checkout'};
  const upsert=db.prepare(`INSERT INTO licenses
    (id,creem_customer_id,creem_order_id,product_id,customer_email,status,
      expires_at,last_event_ms,last_paid_transaction_id,updated_at)
    VALUES (?1,?2,?3,?4,?5,'lifetime',NULL,?6,?7,CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      creem_customer_id=excluded.creem_customer_id,
      customer_email=COALESCE(excluded.customer_email,licenses.customer_email),
      product_id=excluded.product_id, status='lifetime', expires_at=NULL,
      last_event_ms=excluded.last_event_ms,
      last_paid_transaction_id=COALESCE(excluded.last_paid_transaction_id,licenses.last_paid_transaction_id),
      updated_at=CURRENT_TIMESTAMP
    WHERE excluded.last_event_ms>licenses.last_event_ms AND licenses.status!='revoked'`)
    .bind(orderID,customerID,orderID,products.lifetime,email(obj),ms,txn);
  const sql=[upsert];
  if (txn) sql.push(db.prepare(`INSERT OR IGNORE INTO license_transactions
    (transaction_id,license_id) VALUES(?1,?2)`).bind(txn,orderID));
  return {action:txn?'lifetime_paid':'lifetime_paid_transaction_link_missing',sql};
}
function stmtCanceled(db,obj,ms) {
  const subId=id(obj), end=dateISO(obj.current_period_end_date);
  if (!subId || !end) return {error:'Incomplete cancellation'};
  // Do not remove paid access on cancellation; it remains valid until expiry.
  const sql=[db.prepare(`UPDATE licenses SET status='canceled',
      expires_at=CASE WHEN expires_at IS NULL OR expires_at<?1 THEN ?1 ELSE expires_at END,
      last_event_ms=?2,updated_at=CURRENT_TIMESTAMP
    WHERE creem_subscription_id=?3 AND last_event_ms<?2 AND status!='revoked'`)
    .bind(end,ms,subId)];
  return {action:'canceled_until_period_end',sql};
}
async function stmtReversal(db,type,obj,ms) {
  const txn=id(obj?.transaction), sub=id(obj?.subscription);
  // Partial refunds need a human assessment; don't revoke an unrelated renewal.
  if (type==='refund.created' && obj?.transaction?.status!=='refunded')
    return {action:'partial_refund_needs_review',sql:[]};
  if (!txn) return {action:'reversal_missing_transaction_needs_review',sql:[]};
  const linked=await db.prepare(`SELECT id,last_paid_transaction_id,creem_subscription_id,product_id
    FROM licenses WHERE last_paid_transaction_id=?1
    LIMIT 1`).bind(txn).first();
  if (!linked || (sub && linked.creem_subscription_id && sub!==linked.creem_subscription_id))
    return {action:'unmatched_or_historical_transaction_needs_review',sql:[]};
  const revokedAt=new Date(ms).toISOString();
  return {action:type==='refund.created'?'refunded_revoke':'disputed_revoke',sql:[
    db.prepare(`UPDATE licenses SET status='revoked',expires_at=?1,
      last_event_ms=?2,updated_at=CURRENT_TIMESTAMP
      WHERE id=?3 AND last_paid_transaction_id=?4 AND last_event_ms<?2`)
      .bind(revokedAt,ms,linked.id,txn)
  ]};
}

// Gift administration: existing license schema, no payment or email side effects.
async function giftAdmin(request,env,products) {
  const headers={'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-frame-options':'DENY','referrer-policy':'no-referrer','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
  if(request.method==='GET') return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TERAPHON Gift Admin</title><style>body{background:#000;color:white;font:22px Arial;max-width:700px;margin:auto;padding:20px}h1{color:#dfbd55}input,button{box-sizing:border-box;width:100%;font:inherit;padding:15px;margin:8px 0}button{background:#dfbd55;color:#000;border:0;border-radius:5px}pre{white-space:pre-wrap;overflow-wrap:anywhere}section{border-top:1px solid #777;padding:12px 0}</style><h1>TERAPHON</h1><h2>GIFT LICENSE ADMIN</h2><p>Lifetime · 3 devices</p><input id="key" type="password" placeholder="Admin password" autocomplete="off"><input id="name" placeholder="Recipient name" maxlength="160"><button id="gen">GENERATE GIFT CODE</button><pre id="result" role="status"></pre><button id="copy" disabled>COPY CODE</button><button id="list">MANAGE GIFT LICENSES</button><div id="items"></div><script>
const el=id=>document.getElementById(id);let code='';
async function api(action,extra={}){const r=await fetch(location.pathname,{method:'POST',headers:{Authorization:'Bearer '+el('key').value,'Content-Type':'application/json'},body:JSON.stringify({action,...extra})});const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');return d;}
async function run(fn){try{await fn()}catch(e){el('result').textContent=e.message;}}
el('gen').onclick=()=>run(async()=>{el('gen').disabled=true;code='';el('copy').disabled=true;try{const d=await api('create',{name:el('name').value});code=d.code;el('result').textContent=code;el('copy').disabled=false;}finally{el('gen').disabled=false;}});
el('copy').onclick=()=>run(async()=>{await navigator.clipboard.writeText(code);el('result').textContent=code+' — Copied';});
async function list(){const d=await api('list');el('items').replaceChildren();for(const g of d.gifts){const s=document.createElement('section');const p=document.createElement('p');p.textContent=g.name+' | '+g.status+' | '+g.used+'/3 | '+g.created_at;s.append(p);if(g.status==='lifetime'){const c=document.createElement('button');c.textContent='SHOW CODE';c.onclick=()=>run(async()=>{code=(await api('code',{id:g.id})).code;el('result').textContent=code;el('copy').disabled=false;});s.append(c);const b=document.createElement('button');b.textContent='REVOKE';b.onclick=()=>run(async()=>{if(confirm('Revoke this gift?')){await api('revoke',{id:g.id});code='';el('copy').disabled=true;el('result').textContent='Revoked';await list();}});s.append(b);}el('items').append(s);}}
el('list').onclick=()=>run(list);
</script></html>`,{headers});
  if(request.method!=='POST')return json({error:'Method not allowed'},405);
  const origin=request.headers.get('Origin');
  if(origin && origin!==new URL(request.url).origin)return json({error:'Origin forbidden'},403);
  if(typeof env.GIFT_ADMIN_KEY!=='string'||env.GIFT_ADMIN_KEY.length<32)return json({error:'Admin secret not configured'},503);
  const expected=await sha256('Bearer '+env.GIFT_ADMIN_KEY), actual=await sha256(request.headers.get('Authorization')||'');
  let delta=0;for(let i=0;i<expected.length;i++)delta|=expected.charCodeAt(i)^actual.charCodeAt(i);
  if(delta)return json({error:'Unauthorized'},401);
  if(!env.DB||!env.ACTIVATION_ENCRYPTION_KEY||!productsReady(env))return json({error:'Service not configured'},503);
  let data;try{data=await smallRequest(request)}catch{return json({error:'Invalid JSON'},400)}
  try{
    if(data?.action==='create'){
      const name=typeof data.name==='string'?data.name.trim():'';
      if(!name||name.length>160)return json({error:'Enter recipient name'},400);
      const giftId='gift_'+crypto.randomUUID(), code=generateActivationCode(), secured=await protectCode(env,code);
      // Separate metadata table; existing tables and commercial records unchanged.
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS teraphon_gifts (license_id TEXT PRIMARY KEY, recipient_name TEXT NOT NULL)').bind().run();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO licenses (id,product_id,status,last_event_ms) VALUES (?1,?2,'lifetime',?3)").bind(giftId,products.lifetime,Date.now()),
        env.DB.prepare('INSERT INTO teraphon_activation_codes (license_id,code_hash,code_cipher,code_nonce) VALUES (?1,?2,?3,?4)').bind(giftId,await sha256(code),secured.cipher,secured.nonce),
        env.DB.prepare('INSERT INTO teraphon_gifts (license_id,recipient_name) VALUES (?1,?2)').bind(giftId,name)
      ]);
      return json({code:displayActivationCode(code),deviceLimit:3,plan:'lifetime'});
    }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS teraphon_gifts (license_id TEXT PRIMARY KEY, recipient_name TEXT NOT NULL)').bind().run();
    if(data?.action==='list'){
      const rows=await env.DB.prepare('SELECT l.id,g.recipient_name AS name,l.status,l.created_at,(SELECT COUNT(*) FROM license_devices d WHERE d.license_id=l.id) AS used FROM teraphon_gifts g JOIN licenses l ON l.id=g.license_id ORDER BY l.created_at DESC').bind().all();
      return json({gifts:rows.results||[]});
    }
    if(!/^gift_[0-9a-f-]{36}$/.test(data?.id||''))return json({error:'Invalid gift ID'},400);
    const gift=await env.DB.prepare('SELECT l.id,l.status FROM teraphon_gifts g JOIN licenses l ON l.id=g.license_id WHERE l.id=?1').bind(data.id).first();
    if(!gift)return json({error:'Gift not found'},404);
    if(data.action==='code'&&gift.status==='lifetime')return json({code:await codeForMail(env,gift.id)});
    if(data.action==='revoke'){
      await env.DB.prepare("UPDATE licenses SET status='revoked',updated_at=CURRENT_TIMESTAMP,last_event_ms=?2 WHERE id=?1 AND status='lifetime'").bind(gift.id,Date.now()).run();
      return json({revoked:true});
    }
    return json({error:'Invalid action'},400);
  }catch(e){return json({error:'Gift service unavailable'},503);}
}

export default {
  async fetch(request,env) {
    const u=new URL(request.url);
    const products=configuredProducts(env);
    const productPlan=planMap(products);
    if(u.pathname.startsWith('/v2/web/')) {
      try {
        return withCors(await linkedWebAccess(request,env,products,u.pathname),request,WEB_LINK_ORIGINS);
      } catch {
        return withCors(json({error:'Web licensing unavailable'},503),request,WEB_LINK_ORIGINS);
      }
    }
    if(u.pathname==='/admin/gift') return giftAdmin(request,env,products);
    if (u.pathname==='/' && request.method==='GET') {
      return json({service:'TERAPHON Licensing',status:'online',
        webhookConfigured:Boolean(env.CREEM_WEBHOOK_SECRET),
        storageConfigured:Boolean(env.DB),productConfigured:productsReady(env),
        liveWritesEnabled:true,billingEnabled:billingOn(env),emailEnabled:emailReady(env),version:'teraphon-v1-prepared'});
    }
    // Only our official website can call the licensed checkout via browsers.
    const origin=request.headers.get('Origin');
    if(origin && !SITE_ORIGINS.has(origin)) return json({error:'Origin forbidden'},403);
    if(u.pathname==='/v1/health' && request.method==='GET')
      return withCors(json({status:'online',billingEnabled:billingOn(env),productConfigured:productsReady(env),emailEnabled:emailReady(env),version:'teraphon-v1-prepared'}),request);
    if(u.pathname==='/v1/license' && request.method==='GET') {
      if(!env.DB)return json({error:'Database unavailable'},503);
      const token=bearer(request);if(!token)return json({error:'Unauthorized'},401);
      try {
        const result=await entitlement(env.DB,await deviceHash(token),products);
        // Paid access takes precedence; trial is bound to a stable app-specific fingerprint.
        if (result.active) return withCors(json(result),request);
        return withCors(json(await trialEntitlement(env.DB,request.headers.get('X-Tera-Trial-Device'),u.searchParams.get('trial')!=='read')),request);
      } catch(e) {console.error('Entitlement D1 failure');return json({error:'Database unavailable'},503);}
    }
    if(u.pathname==='/v1/checkout' && request.method==='OPTIONS')
      return withCors(new Response(null,{status:204,headers:{'cache-control':'no-store'}}),request);
    if(u.pathname==='/v1/checkout' && request.method==='POST')
      try{return withCors(await checkout(request,env,products),request);}
      catch(e){console.error('Checkout failure');return withCors(json({error:'Checkout unavailable'},503),request);}
    if(['/v1/activation-code','/v1/activate','/v1/devices','/v1/release'].includes(u.pathname))
      return withCors(await activationCodes(request,env,products,request.method,u.pathname),request);
    if(u.pathname==='/v1/portal' && request.method==='POST') {
      const token=bearer(request);
      if(!token) return json({error:'Unauthorized'},401);
      return withCors(await billingPortal(env,await deviceHash(token)),request);
    }
    if(u.pathname!=='/webhook') return json({error:'Not found'},404);
    if (request.method!=='POST') return json({error:'Method not allowed'},405);
    if (!env.DB || !env.CREEM_WEBHOOK_SECRET || !productsReady(env))
      return json({error:'Backend configuration incomplete'},503);
    const length=Number(request.headers.get('content-length')||0);
    if (length>250000) return json({error:'Payload too large'},413);
    const raw=await request.text();
    if (raw.length>250000) return json({error:'Payload too large'},413);
    if (!await signatureValid(raw,request.headers.get('creem-signature'),env.CREEM_WEBHOOK_SECRET))
      return json({error:'Invalid signature'},401);
    let event;
    try {event=JSON.parse(raw)} catch {return json({error:'Invalid JSON'},400)}
    if (!str(event?.id) || !str(event?.eventType) ||
        !Number.isSafeInteger(event?.created_at) || event.created_at<=0 ||
        !event.object || typeof event.object!=='object' || Array.isArray(event.object))
      return json({error:'Invalid event'},400);
    try {
      if (await isAlreadyHandled(env.DB,event.id)) {
        // Safe retry if a signed, previously processed payment was delivered twice.
        await mailAfterVerifiedPayment(env,event.object,event.eventType,
          event.eventType==='subscription.paid'?'paid':
          event.eventType==='checkout.completed'?'lifetime_paid':'ignored',products);
        return json({received:true,duplicate:true});
      }
      const obj=event.object, ms=event.created_at;
      if (testPayload(event,obj)) return await saveEvent(env.DB,event,'test_ignored');
      if (!KNOWN_EVENTS.has(event.eventType)) return await saveEvent(env.DB,event,'unknown_ignored');
      if (!WRITE_EVENTS.has(event.eventType)) return await saveEvent(env.DB,event,'non_payment_synced_no_access_change');
      let result;
      switch(event.eventType) {
        case 'subscription.paid': result=stmtPaid(env.DB,obj,ms,productPlan);break;
        case 'checkout.completed': result=stmtLifetime(env.DB,obj,ms,products);break;
        case 'subscription.canceled': result=stmtCanceled(env.DB,obj,ms);break;
        default: result=await stmtReversal(env.DB,event.eventType,obj,ms);
      }
      if (result.error) return json({error:result.error},422);
      const bindings=bindingStatements(env.DB,obj,event.eventType,productPlan);
      const response=await saveEvent(env.DB,event,result.action,[...result.sql,...bindings]);
      await mailAfterVerifiedPayment(env,obj,event.eventType,result.action,products);
      return response;
    } catch(err) {
      // Concurrency: unique webhook_events.event_id prevents double commits.
      if (await isAlreadyHandled(env.DB,event.id).catch(()=>false))
        return json({received:true,duplicate:true});
      console.error('License webhook D1 failure',String(err?.message||'unknown').slice(0,200));
      return json({error:'Storage unavailable; retry delivery'},503);
    }
  },
  // Configure a Cron Trigger in Cloudflare only after transactional mail is approved.
  async scheduled(_event, env, ctx) {
    const task=retryPendingMail(env);
    if(ctx?.waitUntil)ctx.waitUntil(task);
    else await task;
  }
};
