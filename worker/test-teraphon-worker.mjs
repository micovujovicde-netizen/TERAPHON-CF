import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
const src=readFileSync(new URL('./teraphon-license.js',import.meta.url),'utf8');
const worker=(await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`)).default;
class DB {
  constructor(){this.db=new DatabaseSync(':memory:');this.db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));}
  prepare(sql){const numbers=[];const param=sql.replace(/\?(\d+)/g,(_m,n)=>{numbers.push(Number(n)-1);return '?'});
    const statement=this.db.prepare(param);
    return {bind(...args){const bound=numbers.map(n=>args[n]);return {
      run:()=>statement.run(...bound),first:()=>statement.get(...bound)||null,all:()=>({results:statement.all(...bound)})
    }}}
  }
  async batch(statements){this.db.exec('BEGIN');try {for(const s of statements)await s.run();this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e}}
}
const db=new DB();
const env={DB:db,BILLING_ENABLED:'false',TERA_PRODUCT_MONTHLY:'',TERA_PRODUCT_YEARLY:'',TERA_PRODUCT_LIFETIME:''};
const token='b'.repeat(64),fingerprint='e'.repeat(64);
async function call(path,method='GET',fp=fingerprint,auth=token){
 const headers={Authorization:`Bearer ${auth}`}; if(fp) headers['X-Tera-Trial-Device']=fp;
 const r=await worker.fetch(new Request(`https://mock.example${path}`,{method,headers}),env);
 return {status:r.status,json:await r.json()};
}
let a=await call('/v1/license');assert.equal(a.status,200);assert.equal(a.json.active,true);
assert.equal(a.json.plan,'trial');assert.equal(a.json.entitlementType,'trial');
assert(a.json.validUntil>Date.now());
let b=await call('/v1/license');assert.equal(a.json.validUntil,b.json.validUntil);
let empty=await call('/v1/license','GET',null);assert.equal(empty.json.active,false);
let wrong=await call('/v1/license','GET',fingerprint,'invalid');assert.equal(wrong.status,401);
let notConfigured=await worker.fetch(new Request('https://mock.example/v1/checkout',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:'{"plan":"monthly"}'}),env);
assert.equal(notConfigured.status,503);
// Fake signed paid event already persisted by the webhook flow, using a *TERAPHON* product.
env.TERA_PRODUCT_MONTHLY='prod_TeraMonthly1'; env.TERA_PRODUCT_YEARLY='prod_TeraYearly2'; env.TERA_PRODUCT_LIFETIME='prod_TeraLifetime3';
const hash=createHash('sha256').update(token).digest('hex');
db.db.prepare(`INSERT INTO licenses (id,creem_customer_id,creem_subscription_id,product_id,status,expires_at,last_event_ms)
 VALUES ('sub_tera','cust_tera','sub_tera','prod_TeraMonthly1','active',?,1)`)
 .run(new Date(Date.now()+15*86400000).toISOString());
db.db.prepare("INSERT INTO license_devices (license_id,token_hash) VALUES ('sub_tera',?)").run(hash);
let paid=await call('/v1/license');assert.equal(paid.json.plan,'monthly');assert.equal(paid.json.entitlementType,'paid');
assert(paid.json.validUntil>Date.now());
// Other install never inherits this purchaser's subscription.
let other=await call('/v1/license','GET','f'.repeat(64),'a'.repeat(64));assert.equal(other.json.plan,'trial');
// TERAPHON-specific three-device activation, 130-bit code encrypted in D1.
env.ACTIVATION_ENCRYPTION_KEY=randomBytes(32).toString('base64');
let activation=await call('/v1/activation-code');
assert.equal(activation.status,200);assert.equal(activation.json.deviceLimit,3);
assert.equal(activation.json.used,1);assert.match(activation.json.code,/^TP1-/);
const code=activation.json.code;
const saved=db.db.prepare('SELECT code_cipher FROM teraphon_activation_codes').get();
assert(!saved.code_cipher.includes(code));
let activation2=await call('/v1/activation-code');assert.equal(activation2.json.code,code);
async function withCode(path,body,tokenValue){
 const r=await worker.fetch(new Request(`https://mock.example/v1/${path}`,{
 method:'POST',headers:{Authorization:`Bearer ${tokenValue}`,'Content-Type':'application/json'},body:JSON.stringify(body)
 }),env);return {status:r.status,json:await r.json()};
}
const third='c'.repeat(64),fourth='d'.repeat(64),fifth='1'.repeat(64);
let act=await withCode('activate',{code},third);assert.equal(act.status,200);assert.equal(act.json.used,2);
act=await withCode('activate',{code},fourth);assert.equal(act.status,200);assert.equal(act.json.used,3);
act=await withCode('activate',{code},fifth);assert.equal(act.status,409);
let thirdPaid=await call('/v1/license','GET','9'.repeat(64),third);assert.equal(thirdPaid.json.entitlementType,'paid');
let devices=await withCode('devices',{code},token);assert.equal(devices.json.used,3);
const releaseId=devices.json.devices.find(v=>v.thisDevice===false).deviceId;
let released=await withCode('release',{code,deviceId:releaseId},token);assert.equal(released.json.used,2);
act=await withCode('activate',{code},fifth);assert.equal(act.status,200);assert.equal(act.json.used,3);
let bad=await withCode('activate',{code:'TP1-INVALID'},'2'.repeat(64));assert.equal(bad.status,400);
let status=await call('/v1/health');assert.equal(status.json.billingEnabled,false);
console.log('TERAPHON separated-license worker checks: PASS (trial, persistent window, auth, no premature checkout, paid isolation, 3 devices)');

// Populate the original schema first to exercise the additive migration.
{
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  const migrationMarker = "-- BEGIN TERAPHON_WEB_DEVICE_MIGRATION_V1";
  const migrationStart = schema.indexOf(migrationMarker);
  assert.ok(migrationStart > 0);
  const migration = schema.slice(migrationStart);
  const origin = 'https://player.teraphonia.com';
  const token = () => randomBytes(32).toString('hex');
  const hash = value => createHash('sha256').update(value).digest('hex');

  function fixture() {
    const sql = new DatabaseSync(':memory:');
    assert.ok(schema.endsWith(migration));
    sql.exec(schema.slice(0, -migration.length));
    const priorFingerprint = hash('prior Android trial');
    sql.prepare('INSERT INTO teraphon_trial_devices VALUES (?, ?)').run(priorFingerprint, Date.now() - 86_400_000);
    const env = {
      WEB_DEVICE_LINK_ENABLED: 'true',
      CREEM_WEBHOOK_SECRET: 'local-test-secret',
      ACTIVATION_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      TERA_PRODUCT_MONTHLY: 'prod_DemoMonthly',
      TERA_PRODUCT_YEARLY: 'prod_DemoYearly',
      TERA_PRODUCT_LIFETIME: 'prod_DemoLifetime',
      DB: {
        prepare(query) {
          const positions = [];
          const statement = sql.prepare(query.replace(/\?(\d+)/g, (_, position) => {
            positions.push(Number(position) - 1);
            return '?';
          }));
          const adapter = args => ({
            first: () => statement.get(...args) ?? null,
            all: () => ({results: statement.all(...args)}),
            run: () => statement.run(...args)
          });
          return {...adapter([]), bind: (...args) => adapter(positions.map(position => args[position]))};
        },
        async batch(statements) {
          sql.exec('BEGIN');
          try {
            const results = statements.map(statement => statement.run());
            sql.exec('COMMIT');
            return results;
          } catch (error) {
            sql.exec('ROLLBACK');
            throw error;
          }
        }
      }
    };
    const devices = [token(), token(), token()];
    const expiry = new Date(Date.now() + 86_400_000).toISOString();
    sql.prepare(`INSERT INTO licenses (id,creem_subscription_id,status,product_id,expires_at)
      VALUES ('sub_existing','sub_existing','active',?,?)`).run(env.TERA_PRODUCT_MONTHLY, expiry);
    for (const device of devices) {
      sql.prepare('INSERT INTO license_devices (license_id,token_hash) VALUES (?,?)').run('sub_existing', hash(device));
    }
    sql.exec(migration);
    sql.exec(migration);
    async function call(path, credential, {method = 'GET', headers = {}, body} = {}) {
      const requestHeaders = new Headers(headers);
      if (credential) requestHeaders.set('Authorization', 'Bearer ' + credential);
      if (body) requestHeaders.set('Content-Type', 'application/json');
      const response = await worker.fetch(new Request('https://license.example' + path, {
        method,
        headers: requestHeaders,
        body: body && JSON.stringify(body)
      }), env);
      return {status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json()};
    }
    const prepare = browser => call('/v2/web/link/prepare', browser, {method:'POST', headers:{Origin:origin}});
    const approve = (anchor, challenge) => call('/v2/web/link/approve', anchor, {method:'POST', body:{challenge}});
    const access = browser => call('/v2/web/entitlement', browser, {headers:{Origin:origin}});
    return {sql, env, devices, priorFingerprint, expiry, call, prepare, approve, access};
  }

  test('web status is off by default and does not start or reset the Android trial', async () => {
    const {sql, env, call, access, priorFingerprint} = fixture();
    const browser = token();
    delete env.WEB_DEVICE_LINK_ENABLED;
    assert.equal((await access(browser)).status, 404);
    env.WEB_DEVICE_LINK_ENABLED = 'true';
    assert.equal((await access(null)).status, 401);
    assert.equal((await access(browser)).data.active, false);
    assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM teraphon_trial_devices').get().count, 1);
    const prior = sql.prepare('SELECT first_seen_ms FROM teraphon_trial_devices').get().first_seen_ms;
    const headers = {'X-Tera-Trial-Device': priorFingerprint};
    const legacy = await call('/v1/license', browser, {headers});
    assert.equal(legacy.data.validUntil, prior + 7 * 86_400_000);
    const preflight = await call('/v2/web/link/prepare', null, {method:'OPTIONS', headers:{Origin:origin}});
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    const foreign = await call('/v2/web/link/prepare', browser, {method:'POST', headers:{Origin:'https://example.org'}});
    assert.equal(foreign.status, 403);
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  });

  test('one-use challenges bind only the intended credentials and add no slots', async () => {
    const {sql, devices, prepare, approve, access} = fixture();
    const browser = token();
    const old = await prepare(browser);
    const current = await prepare(browser);
    assert.equal(current.status, 201);
    assert.notEqual(old.data.challenge, current.data.challenge);
    assert.equal((await approve(devices[0], old.data.challenge)).status, 409);
    assert.equal((await approve(token(), current.data.challenge)).status, 403);
    assert.equal((await access(browser)).data.active, false);
    const approvals = await Promise.all(devices.slice(0,2).map(device => approve(device, current.data.challenge)));
    assert.deepEqual(approvals.map(reply => reply.status).sort(), [200,409]);
    assert.equal((await prepare(browser)).status, 409);
    assert.equal((await access(browser)).data.used, 3);
    assert.equal((await access(token())).data.active, false);
    const second = token();
    const prepared = await prepare(second);
    assert.equal((await approve(devices[0], prepared.data.challenge)).status, 200);
    assert.equal((await access(second)).data.used, 3);
    const expired = await prepare(token());
    sql.prepare('UPDATE teraphon_web_links SET expires_at_ms=0 WHERE challenge_hash=?').run(hash(expired.data.challenge));
    assert.equal((await approve(devices[0], expired.data.challenge)).status, 409);
  });

  test('expiry and renewal apply to both installs, and removal revokes linked browsers', async () => {
    const {sql, env, devices, call, prepare, approve, access} = fixture();
    const browser = token();
    const {data:{challenge}} = await prepare(browser);
    assert.equal((await approve(devices[0], challenge)).status, 200);
    const setLicense = sql.prepare('UPDATE licenses SET status=?, product_id=?, expires_at=? WHERE id=?');
    for (const [plan, status, expires] of [
      ['YEARLY','active',new Date(Date.now() + 100_000).toISOString()],
      ['YEARLY','active','2020-12-01T00:00:00Z'],
      ['LIFETIME','lifetime',null],
      ['LIFETIME','revoked',null]
    ]) {
      setLicense.run(status, env['TERA_PRODUCT_' + plan], expires, 'sub_existing');
      const native = await call('/v1/license', devices[0]);
      const web = await access(browser);
      assert.equal(web.data.linked, true);
      assert.equal(web.data.plan, plan.toLowerCase());
      assert.equal(web.data.active, native.data.active);
    }
    setLicense.run('active',env.TERA_PRODUCT_MONTHLY,new Date(Date.now()+100_000).toISOString(),'sub_existing');
    const {data:{code}} = await call('/v1/activation-code', devices[1]);
    const release = await call('/v1/release', devices[1], {
      method:'POST', body:{code,deviceId:hash(devices[0]).slice(0,16)}
    });
    assert.equal(release.data.used, 2);
    assert.deepEqual((await access(browser)).data, {active:false,linked:false});
    assert.equal((await call('/v1/license', devices[0])).data.active, false);
    const restore = await call('/v1/activate', devices[0], {method:'POST', body:{code}});
    assert.equal(restore.data.used, 3);
    assert.equal((await access(browser)).data.active, false);
  });

  test('signed Creem renewals neither exceed three slots nor restore removed installs', async () => {
    const {sql, env, devices, call} = fixture();
    async function renew(device, sequence) {
      const event = {
        id: 'evt_' + sequence,
        eventType: 'subscription.paid',
        created_at: Date.now()+sequence,
        object: {
          id:'sub_existing',status:'active',customer:{id:'cust_existing'},product:{id:env.TERA_PRODUCT_MONTHLY},
          current_period_end_date:new Date(Date.now()+86_400_000).toISOString(),
          last_transaction_id:'tran_' + sequence,
          metadata:{tera_device_hash:hash(device)}
        }
      };
      const signature = createHmac('sha256', env.CREEM_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
      assert.equal((await call('/webhook', null, {method:'POST', body:event, headers:{'creem-signature':signature}})).status,200);
    }
    const used = () => sql.prepare('SELECT COUNT(*) AS total FROM license_devices').get().total;
    const fourth = token();
    await renew(fourth, 1);
    assert.equal(used(), 3);
    assert.equal((await call('/v1/license',fourth)).data.active,false);
    sql.prepare('DELETE FROM license_devices WHERE token_hash=?').run(hash(devices[0]));
    await renew(devices[0], 2);
    assert.equal(used(), 2);
    assert.equal((await call('/v1/license',devices[0])).data.active,false);
    assert.equal((await call('/v1/license',devices[1])).data.active,true);
  });

  test('existing Gift Admin fulfils and revokes a linked Lifetime licence', async () => {
    const {env,call,prepare,approve,access} = fixture();
    env.GIFT_ADMIN_KEY = token();
    const admin = (body, credential=env.GIFT_ADMIN_KEY) =>
      call('/admin/gift', credential, {method:'POST',body});
    assert.equal((await admin({action:'list'},token())).status,401);
    const gift = await admin({action:'create',name:'Gift test'});
    assert.equal(gift.status,200);
    const anchor = token();
    assert.equal((await call('/v1/activate',anchor,{method:'POST',body:{code:gift.data.code}})).status,200);
    const browser = token();
    const link = await prepare(browser);
    assert.equal((await approve(anchor,link.data.challenge)).status,200);
    assert.equal((await access(browser)).data.plan,'lifetime');
    assert.equal((await access(browser)).data.active,true);
    const {data:{gifts:[entry]}} = await admin({action:'list'});
    assert.equal(entry.used,1);
    assert.equal((await admin({action:'revoke',id:entry.id})).data.revoked,true);
    assert.equal((await access(browser)).data.active,false);
    assert.equal((await call('/v1/license',anchor)).data.active,false);
  });
  test('native trial is explicit, shared with legacy Android, and follows an existing expiry', async () => {
    const {sql, devices, call, prepare, access, priorFingerprint} = fixture();
    const browser=token(), otherBrowser=token(), newInstall=token(), trialId=token();
    const initial=sql.prepare('SELECT first_seen_ms FROM teraphon_trial_devices WHERE device_fingerprint=?').get(priorFingerprint);
    const deviceRequest=(op,identity,body,headers={})=>call('/v2/web/native/'+op,identity,{method:'POST',body,headers});
    const fresh=await prepare(browser);
    assert.equal((await access(browser)).data.active,false);
    const legacyHeaders={'X-Tera-Trial-Device':hash('never-started')};
    assert.equal((await call('/v1/license?trial=read',newInstall,{headers:legacyHeaders})).data.status,'Trial not started');
    assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM teraphon_trial_devices').get().total,1);
    const firstBody={challenge:fresh.data.challenge,trialId,legacyTrialId:priorFingerprint};
    assert.equal((await deviceRequest('trial',newInstall,firstBody,{Origin:origin})).status,403);
    assert.equal((await deviceRequest('trial',newInstall,firstBody)).status,200);
    assert.equal((await access(browser)).data.validUntil,initial.first_seen_ms+7*86_400_000);
    assert.equal((await deviceRequest('verify',newInstall,{browserToken:browser,trialId})).data.active,false);
    assert.equal((await deviceRequest('verify',newInstall,{browserToken:browser,trialId,legacyTrialId:priorFingerprint})).data.active,true);
    const second=await prepare(otherBrowser);
    const newTokenAfterReinstall=token();
    await deviceRequest('link',newTokenAfterReinstall,{challenge:second.data.challenge,trialId});
    assert.equal((await access(otherBrowser)).data.validUntil,initial.first_seen_ms+7*86_400_000);
    sql.prepare('UPDATE teraphon_trial_devices SET first_seen_ms=?').run(Date.now()-8*86_400_000);
    const third=token();
    const expired=await prepare(third);
    await deviceRequest('trial',newTokenAfterReinstall,{challenge:expired.data.challenge,trialId});
    assert.equal((await access(third)).data.status,'trial_expired');
    assert.equal((await access(browser)).data.active,false);
    assert.equal((await call('/v1/license',devices[0])).data.active,true);
  });

  test('native activation reuses an Android slot, rejects a fourth and revokes all linked sessions', async () => {
    const {devices, call, prepare, access} = fixture();
    const {data:{code}}=await call('/v1/activation-code',devices[0]);
    const browser=token(), otherBrowser=token(), fourth=token();
    const add=async (native,browserToken,action='activate')=>{
      const pending=await prepare(browserToken);
      return call('/v2/web/native/'+action,native,{
        method:'POST',body:{challenge:pending.data.challenge,code}
      });
    };
    assert.equal((await add(devices[0],browser)).status,200);
    assert.equal((await add(devices[0],otherBrowser,'link')).status,200);
    assert.equal((await access(browser)).data.used,3);
    assert.equal((await add(fourth,token())).status,409);
    assert.equal((await call('/v2/web/native/verify',devices[1],{method:'POST',body:{browserToken:browser}})).data.active,false);
    assert.equal((await call('/v2/web/native/verify',devices[0],{method:'POST',body:{browserToken:browser}})).data.active,true);
    const list=await call('/v2/web/native/devices',devices[1],{method:'POST',body:{}});
    const removed=list.data.devices.find(device=>device.deviceId===hash(devices[0]).slice(0,16));
    assert.ok(removed);
    const reply=await call('/v2/web/native/release',devices[1],{method:'POST',body:{deviceId:removed.deviceId}});
    assert.equal(reply.data.used,2);
    assert.equal((await access(browser)).data.active,false);
    assert.equal((await access(otherBrowser)).data.active,false);
    assert.equal((await add(fourth,token())).status,200);
  });

}
