import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(import.meta.dirname, '..');
const dataDir = await mkdtemp(join(tmpdir(), 'gearbeacon-alert-delivery-'));
const socket = net.createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
const base = `http://127.0.0.1:${port}`;
let beforeWebhookResponse;
const received = []; let rejectWebhook = false; let dropWebhook = false; let interruptWebhook = false;
const webhook = http.createServer((req, res) => {
  if (dropWebhook && req.url !== '/ntfy') { req.socket.destroy(); return; }
  let body = ''; req.on('data', (chunk) => { body += chunk; });
  req.on('end', async () => {
    if (interruptWebhook && req.url !== '/ntfy') {
      res.writeHead(200); res.write('partial');
      setImmediate(() => res.socket?.destroy());
      return;
    }
    received.push({ channel:req.url === '/ntfy' ? 'ntfy' : 'webhook', body:req.url === '/ntfy' ? body : JSON.parse(body) });
    if (beforeWebhookResponse && req.url !== '/ntfy') {
      const action=beforeWebhookResponse;
      beforeWebhookResponse=null;
      try { await action(); } finally { res.writeHead(503); res.end('unavailable'); }
      return;
    }
    res.writeHead(rejectWebhook && req.url !== '/ntfy' ? 503 : 200); res.end('ok');
  });
});
await new Promise((done) => webhook.listen(0, '127.0.0.1', done));
// Keep the app port reserved until the webhook has its own listener. Otherwise
// the OS can immediately reuse it and route startup probes to the webhook.
assert.notEqual(webhook.address().port, port, 'Webhook reused the reserved app port');
await new Promise((done) => socket.close(done));
const parent = 'uvc-g5-ptz'; const black = `${parent}::mock-black`; const white = `${parent}::mock-white`;
let variants = [
  { id:'mock-black', slug:'uvc-g5-ptz-black', sku:'MOCK-B', title:'Black', status:'SoldOut', displayPrice:'$299.00' },
  { id:'mock-white', slug:'uvc-g5-ptz-white', sku:'MOCK-W', title:'White', status:'Available', displayPrice:'$329.00' },
];
let child; let output = '';
async function request(path, body, method = body === undefined ? 'GET' : 'POST', status = 200) {
  const response = await fetch(base + path, { method, headers:{ 'Content-Type':'application/json', Connection:'close' }, ...(body === undefined ? {} : { body:JSON.stringify(body) }), signal:AbortSignal.timeout(20000) });
  const result = await response.json(); assert.equal(response.status, status, `${path}: ${JSON.stringify(result)}`); return result;
}
const check = () => request('/api/check', {});
const details = (slug = black, days = 30) => request(`/api/products/${encodeURIComponent(slug)}?days=${days}`);
const rules = (slug, rule) => request(`/api/watch/${encodeURIComponent(slug)}/rules`, { rule }, 'PUT');
const collections = async () => (await request('/api/collections')).collections;
const collection = async (id) => (await collections()).find((value) => value.id === id);
const alerts = async () => (await request('/api/activity?type=collection_ready')).events;
function query(sql, ...args) {
  const db = new DatabaseSync(join(dataDir, 'gearbeacon.mock.sqlite3'), { readOnly:true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
const jobs = () => query("SELECT status,payload_json FROM notification_queue WHERE json_extract(payload_json,'$.type')='collection_ready'");
async function observe(change, count = 1) {
  variants = variants.map((variant) => variant.id === 'mock-black' ? { ...variant, ...change } : variant);
  await request(`/api/mock/product/${parent}`, { variants });
  for (let index = 0; index < count; index++) await check();
}
async function start() {
  output = '';
  child = spawn(process.execPath, ['--no-warnings', 'backend/dist/index.js'], { cwd:root, stdio:['ignore','pipe','pipe'], env:{
    ...process.env, MOCK_MODE:'1', PORT:String(port), POLL_SECONDS:'86400', REGIONS:'us,ca',
    GEARBEACON_DATA_DIR:dataDir, GEARBEACON_SKIP_LEGACY_IMPORT:'1', GEARBEACON_BACKUP_INTERVAL_HOURS:'0', GEARBEACON_GITHUB_RELEASE_API:'',
    GEARBEACON_ACCESS_MODE:'local', GEARBEACON_BIND_HOST:'127.0.0.1', GEARBEACON_MOCK_OVERRIDES_JSON:JSON.stringify({ [parent]:{ variants } }),
    NTFY_TOPIC:'ntfy', NTFY_BASE_URL:`http://127.0.0.1:${webhook.address().port}`, DISCORD_WEBHOOK_URL:'', GOTIFY_BASE_URL:'', GEARBEACON_WEBHOOK_URL:`http://127.0.0.1:${webhook.address().port}/test`, SMTP_HOST:'', SMTP_FROM:'', SMTP_TO:'', SMTP_USER:'', SMTP_PASSWORD:'',
  } });
  child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
  for (let index = 0; index < 150; index++) {
    if (child.exitCode !== null) throw new Error(output);
    try { const result = await request('/api/status'); if (result.lastSuccessAt && !result.checking) return; } catch {}
    await delay(100);
  }
  throw new Error(`Test server failed to start: ${output}`);
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const current = child; const exited = new Promise((done) => current.once('exit', done)); current.kill('SIGINT');
  await Promise.race([exited, delay(3000)]);
  if (current.exitCode === null) { current.kill('SIGKILL'); await exited; }
}


const { renderEmail } = createRequire(import.meta.url)('../backend/dist/email.js');
function edit(sql, ...args) {
  const db = new DatabaseSync(join(dataDir, 'gearbeacon.mock.sqlite3'));
  db.exec('PRAGMA busy_timeout=5000');
  try { return db.prepare(sql).run(...args); } finally { db.close(); }
}
const queue = () => query('SELECT * FROM notification_queue ORDER BY id');
const pending = () => queue().filter(row=>row.status==='pending');
const explain = () => request(`/api/watch/${encodeURIComponent(black)}/alerts`);
async function waitFor(test, message) {
  for (let i=0;i<200;i++) { if (await test()) return; await delay(25); }
  throw new Error(message);
}
async function deliver() {
  edit("UPDATE notification_queue SET next_attempt_at=? WHERE status='pending'", new Date(Date.now()-1000).toISOString());
  await request('/api/notifications/retry-failed',{});
  await waitFor(()=>!queue().some(row=>row.status==='processing' || row.status==='pending' && new Date(row.next_attempt_at).getTime()<=Date.now()),'Queue did not finish');
}
function agePending(minutes) {
  edit("UPDATE notification_queue SET payload_json=json_set(payload_json,'$.detectedAt',?) WHERE status='pending'",new Date(Date.now()-minutes*60000).toISOString());
}
async function restock() { await observe({status:'SoldOut'},2); await observe({status:'Available'}); }
try {
  await start();
  assert.equal((await request('/api/status')).storage.schemaVersion,15);
  assert.equal((await details()).product.freshness.state,'confirmed');
  const initial=(await details()).product.freshness.checkedAt;
  const config=(await request('/api/config')).config;
  const future=new Date(Date.now()+3600000).toISOString().slice(11,16);
  await request('/api/config',{config:{...config,digestEnabled:true,digestTime:future,notificationTimeZone:'UTC',notificationCooldownMinutes:0}},'PUT');
  await request('/api/watch',{slug:black});
  assert.deepEqual((await explain()).configuration.channels,['ntfy','webhook']);
  for (const rule of [{channels:'email'},{channels:['bogus']},{channels:[null]},{maxAlertAgeMinutes:0},{maxAlertAgeMinutes:10081},{maxAlertAgeMinutes:'5'},{maxAlertAgeMinutes:1.5}]) {
    await request(`/api/watch/${encodeURIComponent(black)}/rules`,{rule},'PUT',400);
  }
  await rules(black,{channels:['ntfy']}); await restock();
  assert.deepEqual(pending().map(row=>row.channel),['ntfy']);
  await rules(black,{channels:null}); await restock();
  assert.deepEqual(pending().slice(-2).map(row=>row.channel),['ntfy','webhook']);
  await rules(black,{channels:['webhook']});
  assert.ok(queue().filter(row=>row.channel==='ntfy').every(row=>row.status==='cancelled'));
  assert.deepEqual((await explain()).configuration.channels,['webhook']);
  const preview=await request(`/api/watch/${encodeURIComponent(black)}/preview`,{rule:{channels:['ntfy']}});
  assert.deepEqual(preview.configuredChannels,['ntfy'],'Preview did not use unsaved route');
  await rules(black,{channels:[]});
  assert.equal(pending().length,0);
  await request('/api/notifications/preferences',{allActivity:true},'PUT');
  await restock(); assert.equal(pending().length,0,'All activity bypassed the explicit empty route');
  await request('/api/notifications/preferences',{allActivity:false},'PUT');
  await rules(black,{channels:['webhook'],maxAlertAgeMinutes:null}); await restock();
  const held=pending()[0]; assert.ok(held);
  const original=query('SELECT data_json FROM events WHERE id=?',held.event_id)[0].data_json;
  agePending(2); await observe({status:'SoldOut'},2);
  await deliver();
  const delivered=received.find(item=>item.channel==='webhook').body;
  const delayed=delivered.event.type==='digest' ? delivered.event.events[0] : delivered.event;
  assert.equal(delayed.status,'Available','Delivery overwrote original stock evidence');
  assert.equal(delayed.deliveryContext.status,'Sold out');
  assert.equal(delayed.deliveryContext.freshness.state,'confirmed');
  assert.ok(delayed.deliveryContext.message.includes('Detected '));
  assert.ok(!delivered.message.includes('detected now'));
  assert.equal(query('SELECT data_json FROM events WHERE id=?',held.event_id)[0].data_json,original,'Sending changed Activity evidence');
  assert.ok(query('SELECT detail FROM notification_log WHERE event_id=? AND status=?',held.event_id,'sent')[0].detail.includes('Latest confirmed status: Sold out'));
  assert.ok(!JSON.stringify(await request('/api/operations/support-bundle')).includes('Latest confirmed status:'), 'Support bundle exposed delayed product context');
  for (const detailLevel of ['compact','standard','detailed']) {
    for (const event of [delayed,{type:'digest',events:[delayed],region:'us'}]) {
      const email=renderEmail(event,{detailLevel,theme:'light'});
      assert.ok(email.html.includes('Latest confirmed status: Sold out'));
      assert.ok(email.text.includes('Latest confirmed status: Sold out'));
      assert.ok(email.html.includes('Delayed alert'));
    }
  }
  assert.match(renderEmail(delayed).subject,/Delayed alert/);
  const escaped=renderEmail({...delayed,deliveryContext:{message:'<script>bad()</script>'}});
  assert.ok(!escaped.html.includes('<script>'));

  // Parent watches with a matching variant retain the identity of the triggering variant.
  await request('/api/watch',{slug:parent});
  await rules(black,{channels:[]});
  await rules(parent,{channels:['webhook'],targetPrice:300,availableUnderTarget:true});
  await restock();
  assert.ok(pending().some(row=>JSON.parse(row.payload_json).sourceSlug===black));
  agePending(2); await observe({status:'SoldOut'},2); received.length=0; await deliver();
  const parentEvent=received[0].body.event;
  assert.equal(parentEvent.slug,parent); assert.equal(parentEvent.sourceSlug,black);
  assert.equal(parentEvent.deliveryContext.status,'Sold out','Delayed Any variant alert used the still-available sibling');
  await rules(parent,{channels:[]}); await rules(black,{channels:['webhook'],maxAlertAgeMinutes:1});
  await restock(); agePending(2); const expiring=pending()[0]; received.length=0; await deliver();
  assert.equal(received.length,0,'An expired restock was delivered');
  assert.equal(queue().find(row=>row.id===expiring.id).status,'cancelled');
  const expiredActivity=(await request('/api/activity?scope=us')).events.find(event=>event.id===expiring.event_id);
  assert.equal(expiredActivity.serverAlert.label,'Expired');
  await request('/api/notifications/retry-failed',{}); assert.equal(received.length,0,'Manual retry revived an expired job');

  // Failed deliveries cannot evade expiry when retried.
  await rules(black,{maxAlertAgeMinutes:1}); await restock();
  rejectWebhook=true; await deliver(); rejectWebhook=false;
  const failed=pending()[0]; assert.equal(failed.attempts,1);
  agePending(2); received.length=0; await deliver(); assert.equal(received.length,0);
  assert.equal(queue().find(row=>row.id===failed.id).status,'cancelled');

  // A Store outage recovery requeues only transient terminal delivery failures.
  await rules(black,{maxAlertAgeMinutes:null}); await restock();
  const outageJob=pending()[0]; assert.ok(outageJob);
  edit('UPDATE notification_queue SET max_attempts=1,next_attempt_at=? WHERE id=?',new Date(Date.now()-1000).toISOString(),outageJob.id);
  dropWebhook=true;
  await request('/api/notifications/retry-failed',{});
  await waitFor(()=>queue().find(row=>row.id===outageJob.id)?.status==='failed','Outage job did not exhaust its retry limit');
  assert.equal(queue().find(row=>row.id===outageJob.id).last_error,'Notification network connection failed.');
  const failedOperations=await request('/api/operations');
  assert.equal(failedOperations.notifications.queue.failed,1);
  assert.equal(failedOperations.summary.issues.find(item=>item.settingsSection==='delivery')?.settingsTab,'operations');
  await request('/api/mock/fault',{rateLimitOnceSeconds:1}); await request('/api/check',{},'POST',502); await delay(1050);
  dropWebhook=false;
  await request('/api/mock/fault',{reset:true}); await check();
  await waitFor(()=>queue().find(row=>row.id===outageJob.id)?.status==='sent','Outage recovery did not resend the failed job');
  assert.equal((await request('/api/operations')).notifications.queue.failed,0);
  assert.ok(query("SELECT status FROM notification_log WHERE event_id=? AND status='failed'",outageJob.event_id).length,'Recovery erased failed delivery history');

  // A peer can send response headers and then abort the body during an outage.
  await restock();
  const interruptedJob=pending()[0]; assert.ok(interruptedJob);
  edit('UPDATE notification_queue SET max_attempts=1,next_attempt_at=? WHERE id=?',new Date(Date.now()-1000).toISOString(),interruptedJob.id);
  interruptWebhook=true;
  await request('/api/notifications/retry-failed',{});
  await waitFor(()=>queue().find(row=>row.id===interruptedJob.id)?.status==='failed','Interrupted response did not exhaust its retry limit');
  assert.equal(queue().find(row=>row.id===interruptedJob.id).last_error,'Notification response was interrupted.');
  await request('/api/mock/fault',{rateLimitOnceSeconds:1}); await request('/api/check',{},'POST',502); await delay(1050);
  interruptWebhook=false;
  await request('/api/mock/fault',{reset:true}); await check();
  await waitFor(()=>queue().find(row=>row.id===interruptedJob.id)?.status==='sent','Outage recovery did not resend the interrupted response');

  // A partial Store response must not close the recovery window.
  await restock();
  const partialRecoveryJob=pending()[0]; assert.ok(partialRecoveryJob);
  edit('UPDATE notification_queue SET max_attempts=1,next_attempt_at=? WHERE id=?',new Date(Date.now()-1000).toISOString(),partialRecoveryJob.id);
  dropWebhook=true;
  await request('/api/notifications/retry-failed',{});
  await waitFor(()=>queue().find(row=>row.id===partialRecoveryJob.id)?.status==='failed','Partial recovery fixture did not fail');
  await request('/api/mock/fault',{rateLimitOnceSeconds:1}); await request('/api/check',{},'POST',502); await delay(1050);
  const recoveryWindow=()=>query("SELECT value FROM meta WHERE key='monitor_recovery_since_us'")[0]?.value || null;
  const partialWindow=recoveryWindow(); assert.ok(partialWindow,'Store failure did not persist its recovery window');
  await request('/api/mock/fault',{partialOmitSlugs:['unas-pro']}); await check();
  assert.equal(recoveryWindow(),partialWindow,'Partial catalog cleared the recovery window');
  assert.equal(queue().find(row=>row.id===partialRecoveryJob.id).status,'failed','Partial catalog retried a failed delivery');
  dropWebhook=false;
  await request('/api/mock/fault',{reset:true}); await check();
  await waitFor(()=>queue().find(row=>row.id===partialRecoveryJob.id)?.status==='sent','Complete catalog did not recover the failed delivery after a partial check');
  assert.equal(recoveryWindow(),null,'Complete catalog did not clear the recovery window');
  const sentLogs=(job)=>query("SELECT COUNT(*) AS count FROM notification_log WHERE event_id=? AND channel='webhook' AND status='sent'",job.event_id)[0].count;
  assert.equal(sentLogs(partialRecoveryJob),1);
  await check();
  assert.equal(sentLogs(partialRecoveryJob),1,'Later complete check retried an already recovered delivery');

  // A restart during the outage must retain the window for the startup check.
  await restock();
  const restartRecoveryJob=pending()[0]; assert.ok(restartRecoveryJob);
  edit('UPDATE notification_queue SET max_attempts=1,next_attempt_at=? WHERE id=?',new Date(Date.now()-1000).toISOString(),restartRecoveryJob.id);
  dropWebhook=true;
  await request('/api/notifications/retry-failed',{});
  await waitFor(()=>queue().find(row=>row.id===restartRecoveryJob.id)?.status==='failed','Restart recovery fixture did not fail');
  await request('/api/mock/fault',{rateLimitOnceSeconds:1}); await request('/api/check',{},'POST',502); await delay(1050);
  assert.ok(recoveryWindow(),'Store failure did not persist a window before restart');
  await stop();
  dropWebhook=false;
  await start();
  await waitFor(()=>queue().find(row=>row.id===restartRecoveryJob.id)?.status==='sent','Startup check did not recover the failed delivery');
  assert.equal(recoveryWindow(),null,'Startup recovery did not clear the persisted window');
  assert.equal(sentLogs(restartRecoveryJob),1);

  await restock();
  const dismissedJob=pending()[0]; assert.ok(dismissedJob);
  edit('UPDATE notification_queue SET max_attempts=1,next_attempt_at=? WHERE id=?',new Date(Date.now()-1000).toISOString(),dismissedJob.id);
  rejectWebhook=true; await request('/api/notifications/retry-failed',{});
  await waitFor(()=>queue().find(row=>row.id===dismissedJob.id)?.status==='failed','Dismiss fixture did not fail');
  assert.equal((await request('/api/notifications/dismiss-failed',{id:0},'POST',400)).error,'Choose a failed delivery job to dismiss.');
  assert.equal((await request('/api/notifications/dismiss-failed',{id:dismissedJob.id+999999},'POST',404)).error,'That failed delivery job is no longer available.');
  assert.equal((await request('/api/notifications/dismiss-failed',{id:dismissedJob.id})).dismissed,1);
  assert.equal(queue().find(row=>row.id===dismissedJob.id).status,'cancelled');
  assert.equal((await request('/api/operations')).notifications.queue.failed,0);
  assert.ok(query("SELECT status FROM notification_log WHERE event_id=? AND status='failed'",dismissedJob.event_id).length,'Dismissal erased failure history');
  assert.equal((await request('/api/activity?scope=us')).events.find(event=>event.id===dismissedJob.event_id)?.serverAlert.label,'Dismissed');
  edit("UPDATE notification_queue SET status='failed' WHERE id=?",dismissedJob.id);
  assert.equal((await request('/api/notifications/dismiss-failed',{all:true})).dismissed,1);
  assert.equal(queue().find(row=>row.id===dismissedJob.id).status,'cancelled');
  rejectWebhook=false;
  await deliver(); received.length=0;

  await rules(black,{maxAlertAgeMinutes:null}); await restock();
  agePending(2); await observe({status:'SoldOut'});
  assert.equal((await details()).product.freshness.state,'pending');
  assert.equal((await details(parent)).product.freshness.state,'pending');
  assert.equal((await details()).product.inStock,true,'Pending sellout replaced last known stock');
  received.length=0; await deliver(); assert.equal(received[0].body.event.deliveryContext.freshness.state,'pending');
  await observe({status:'SoldOut'}); assert.equal((await details()).product.freshness.state,'confirmed');
  assert.ok(new Date((await details()).product.freshness.checkedAt)>=new Date(initial));
  await request('/api/mock/fault',{partialOmitSlugs:['unas-pro']}); await check();
  assert.equal((await details()).product.freshness.state,'stale','Partial catalog was presented as fresh');
  assert.equal((await request(`/api/products/${encodeURIComponent(black)}?region=ca`)).product.freshness.state,'confirmed','US failure contaminated Canada');
  await request('/api/mock/fault',{reset:true}); await check();
  await restock(); agePending(2); await request('/api/mock/fault',{rateLimitOnceSeconds:1}); await request('/api/check',{},'POST',502); await delay(1050);
  received.length=0; await deliver(); assert.equal(received[0].body.event.deliveryContext.freshness.state,'stale');
  await request('/api/mock/fault',{reset:true}); await check();


  // Expiry also covers confirmed price opportunities, but not ordinary sellout events.
  await rules(black,{channels:[],maxAlertAgeMinutes:1});
  await observe({status:'Available',displayPrice:'$400.00'},2);
  await rules(black,{channels:['webhook'],restock:false,priceChange:true,priceDropOnly:true});
  await observe({displayPrice:'$350.00'},2);
  assert.ok(pending().some(row=>JSON.parse(row.payload_json).alertKind==='price_drop'));
  agePending(2); received.length=0; await deliver(); assert.equal(received.length,0,'An expired price drop was delivered');
  await rules(black,{targetPrice:300,availableUnderTarget:true});
  await observe({displayPrice:'$250.00'},2);
  assert.ok(pending().some(row=>JSON.parse(row.payload_json).alertKind==='target_price'));
  agePending(2); received.length=0; await deliver(); assert.equal(received.length,0,'An expired target alert was delivered');
  await rules(black,{targetPrice:null,availableUnderTarget:false,priceChange:false,priceDropOnly:false,restock:true,soldOut:true});
  await restock(); agePending(2); received.length=0; await deliver();
  assert.ok(received.length===1 && received[0].body.event.type==='sold_out','Expiry discarded ordinary sellout history or retained the expired restock');
  await rules(black,{channels:['webhook'],restockDate:true,maxAlertAgeMinutes:1});
  await observe({restockEtaAt:'2027-02-10T00:00:00.000Z'},2);
  assert.ok(pending().some(row=>JSON.parse(row.payload_json).type==='restock_date'));
  const dateEvent=(await request('/api/activity?type=restock_date')).events.find(event=>event.slug===black);
  assert.match(renderEmail(dateEvent).html,/Restock expected Feb 10, 2027/);
  agePending(2); received.length=0; await deliver();
  assert.equal(received.length,0,'An expired restock-date alert was delivered');
  await observe({restockEtaAt:null},2);
  await rules(black,{maxAlertAgeMinutes:null,soldOut:false});
  await restock(); agePending(2); const beforeRestart=pending()[0];
  await stop(); received.length=0;
  // Startup may deliver due jobs before start() returns; retain that evidence.
  edit("UPDATE notification_queue SET next_attempt_at=? WHERE id=?",new Date(Date.now()-1000).toISOString(),beforeRestart.id);
  await start();
  await waitFor(()=>queue().find(row=>row.id===beforeRestart.id)?.status==='sent','Startup did not resume the queued delivery');
  await deliver();
  assert.ok(received.some(item=>item.body.event.id===beforeRestart.event_id && item.body.event.deliveryContext),'Delayed pending delivery lost its snapshot across restart');
  const project=(await request('/api/collections',{name:'Delivery test',slugs:[black]})).id;
  const projectUrl=`/api/collections/${project}`;
  for (const value of [{channels:['bad']},{maxAlertAgeMinutes:-1}]) await request(projectUrl,value,'PUT',400);
  await request(projectUrl,{notifyReady:true,alertsOnly:true,channels:['ntfy'],maxAlertAgeMinutes:30},'PUT');
  await restock();
  assert.deepEqual(pending().map(row=>row.channel),['ntfy']);
  assert.equal(JSON.parse(pending()[0].payload_json).type,'collection_ready');
  assert.deepEqual((await request(`${projectUrl}/alerts`)).configuration.channels,['ntfy']);
  await request(projectUrl,{channels:['webhook']},'PUT'); assert.equal(pending().length,0,'Collection route edit retained an old destination');
  await restock(); agePending(2); await observe({status:'SoldOut'},2); received.length=0; await deliver();
  assert.equal(received[0].body.event.deliveryContext.status,'Not ready');
  await request(projectUrl,{maxAlertAgeMinutes:1},'PUT'); await restock(); agePending(2); received.length=0; await deliver(); assert.equal(received.length,0);
  // Routes and expiry survive restarts, exports and the v12 safety migration.
  const snapshot=await request('/api/data/export'); assert.equal(snapshot.formatVersion,10);
  await stop(); await start();
  assert.deepEqual((await collection(project)).channels,['webhook']); assert.equal((await collection(project)).maxAlertAgeMinutes,1);
  await request('/api/data/import',{backup:snapshot});
  assert.deepEqual((await details()).product.watchRule.channels,['webhook']);
  assert.equal((await collection(project)).maxAlertAgeMinutes,1);
  const invalid=structuredClone(snapshot); invalid.regions.us.collections[0].channels=['bad'];
  await request('/api/data/preview',{backup:invalid},'POST',400);
  const legacy=structuredClone(snapshot); legacy.formatVersion=8;
  for (const region of Object.values(legacy.regions)) {
    for (const value of [...Object.values(region.watchRules),...region.collections]) { delete value.channels; delete value.maxAlertAgeMinutes; }
  }
  await request('/api/data/import',{backup:legacy});
  assert.equal((await details()).product.watchRule.channels,null); assert.equal((await collection(project)).maxAlertAgeMinutes,null);
  const support=JSON.stringify(await request('/api/operations/support-bundle'));
  assert.ok(!support.includes('Delivery test') && !support.includes(black));
  await stop();
  for (const sql of ['ALTER TABLE sessions DROP COLUMN activity_at','ALTER TABLE sessions DROP COLUMN verified_at','DROP TABLE auto_buy_rules','DROP TABLE auto_buy_attempts','DROP TABLE auto_buy_connection','DELETE FROM schema_migrations WHERE version>=13','ALTER TABLE watch_collections DROP COLUMN delivery_json']) edit(sql);
  const backups=query('SELECT COUNT(*) AS count FROM backup_log')[0].count;
  await start();
  assert.equal((await request('/api/status')).storage.schemaVersion,15);
  assert.equal((await collection(project)).channels,null);
  assert.ok(query('SELECT COUNT(*) AS count FROM backup_log')[0].count>backups,'Migration did not make a safety backup');
  // A digest that always overlaps quiet hours moves to their end, including overnight.
  const clockAt=minutes=>new Date(Date.now()+60000*minutes).toISOString().slice(11,16);
  const quietHoursEnd=clockAt(120);
  await request('/api/config',{config:{notificationTimeZone:'UTC',notificationCooldownMinutes:0,quietHoursEnabled:true,
    quietHoursStart:clockAt(-60),quietHoursEnd,digestEnabled:true,digestTime:clockAt(15)}},'PUT');
  const slug='u7-pro-xgs';
  const change=async(status,price,times=1)=>{
    await request('/api/mock/product/'+slug,{status,price});
    for(let i=0;i<times;i++) await check();
  };
  const watchJobs=()=>queue().filter(row=>JSON.parse(row.payload_json).slug===slug);
  await change('SoldOut','$299.00',2);
  const originalRegion=await request('/api/data/export');
  await request('/api/watch',{slug,rule:{availableUnderTarget:true,targetPrice:300,channels:['webhook']}});
  await change('Available','$350.00');
  assert.equal(watchJobs().length,0);
  await change('Available','$290.00',2);
  assert.equal(watchJobs().length,1,'Missed rapid price crossing after above-target restock');
  const deferred=watchJobs()[0];
  assert.equal(deferred.next_attempt_at.slice(11,16),quietHoursEnd);
  assert.ok(Date.parse(deferred.next_attempt_at)>Date.now()+115*60000);
  await request('/api/watch/bulk',{slugs:[slug],action:'pause'});
  assert.equal(watchJobs()[0].status,'cancelled');
  await request('/api/watch/bulk',{slugs:[slug],action:'resume'});
  await change('SoldOut','$290.00',2);
  await change('Available','$350.00');
  await change('Available','$290.00');
  assert.equal(watchJobs().length,1,'Target price was not yet reconfirmed');
  await check();await check();
  assert.equal(watchJobs().length,2,'Return to the retained price should trigger exactly once');
  assert.equal(JSON.parse(watchJobs().at(-1).payload_json).previousPrice,'$350.00');
  assert.equal(watchJobs().at(-1).status,'pending');
  edit("UPDATE notification_queue SET status='failed' WHERE id=?",watchJobs().at(-1).id);
  await request('/api/watch/'+slug,undefined,'DELETE');
  assert.equal(watchJobs().at(-1).status,'cancelled');
  await request('/api/watch',{slug});
  await change('SoldOut','$290.00',2);await change('Available','$290.00');
  assert.equal(watchJobs().at(-1).status,'pending');
  await request('/api/data/import',{backup:originalRegion});
  assert.ok(watchJobs().every(row=>row.status==='cancelled'));
  received.length=0;await deliver();
  assert.ok(!received.some(item=>JSON.stringify(item.body).includes(slug)),'Cancelled alert was delivered');
  // A failed send already in flight must not resurrect a cancelled job.
  await request('/api/watch',{slug,rule:{channels:['webhook'],restock:true}});
  await change('Available','$299.00');
  const inFlight=watchJobs().at(-1);
  assert.equal(inFlight.status,'pending');
  beforeWebhookResponse=()=>request('/api/watch/bulk',{slugs:[slug],action:'pause'});
  await deliver();
  assert.equal(beforeWebhookResponse,null);
  assert.equal(watchJobs().find(row=>row.id===inFlight.id).status,'cancelled');
  await request('/api/watch/bulk',{slugs:[slug],action:'resume'});
  await request('/api/notifications/preferences',{allActivity:true},'PUT');
  await change('SoldOut','$299.00',2);
  await change('Available','$299.00');
  const globalJob=watchJobs().at(-1);
  assert.equal(JSON.parse(globalJob.payload_json).allActivityRoute,true);
  await request('/api/watch/bulk',{slugs:[slug],action:'pause'});
  assert.equal(watchJobs().at(-1).status,'pending','Pausing an individual watch disabled All activity');
  await deliver();
  assert.equal(watchJobs().find(row=>row.id===globalJob.id).status,'sent');
  assert.equal(watchJobs().find(row=>row.id===inFlight.id).status,'cancelled');
  console.log('ALERT DELIVERY TEST PASSED: routes/defaults/previews, cancellation, delayed snapshots and email/digests, expiry/retries, variant and regional freshness, collections, recovery and v12 migration.');
} catch (err) { console.error(output.slice(-2000)); throw err; }
finally { await stop(); await new Promise(done=>webhook.close(done)); await rm(dataDir,{recursive:true,force:true}); }
