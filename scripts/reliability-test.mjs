import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import { planDelivery } from '../backend/dist/delivery.js';

const root = resolve(import.meta.dirname, '..');
const dir = await mkdtemp(join(tmpdir(), 'gearbeacon-reliability-'));
const preload = join(dir,'offline.cjs');
const mode = join(dir,'mode');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(GEARBEACON_|GOTIFY_|SMTP_|NTFY_|DISCORD_|REGION|POLL_SECONDS|MOCK_MODE|PORT$)/i.test(key)));
let server, base, db, output = '';
async function request(path, value, status = 200, method = value === undefined ? 'GET' : 'POST') {
  const res = await fetch(base + path, { method, headers:{'Content-Type':'application/json',Connection:'close'},
    body:JSON.stringify(value), signal:AbortSignal.timeout(60000) });
  const data = await res.json();
  assert.equal(res.status,status,path + ' ' + (data.error || ''));
  return data;
}
const check = () => request('/api/check',{});
const settings = config => request('/api/config',{config},200,'PUT');
async function start(mock) {
  const reserve = net.createServer();
  await new Promise(done=>reserve.listen(0,'127.0.0.1',done));
  const port = reserve.address().port;
  await new Promise(done=>reserve.close(done));
  base = 'http://127.0.0.1:'+port;
  server = spawn(process.execPath,['--require',preload,'backend/dist/index.js'],{
    cwd:root, windowsHide:true, stdio:['ignore','pipe','pipe'], env:{ ...env,
      GEARBEACON_DATA_DIR:dir, GEARBEACON_SKIP_LEGACY_IMPORT:'1', GEARBEACON_ACCESS_MODE:'local',
      GEARBEACON_BIND_HOST:'127.0.0.1', GEARBEACON_AUTO_UPDATE_CHECKS:'0', GEARBEACON_GITHUB_RELEASE_API:'',
      GEARBEACON_BACKUP_INTERVAL_HOURS:'0', GEARBEACON_IMAGE:'example.invalid/gearbeacon:fixture',
      MOCK_MODE:mock?'1':'0', PORT:String(port), REGIONS:'us,ca', POLL_SECONDS:'86400',
    }
  });
  for(const stream of [server.stdout,server.stderr]) stream.on('data',chunk=>{output=(output+chunk).slice(-4000);});
  for(let n=0;n<200;n++) {
    if(server.exitCode!==null) break;
    try {
      const status=await request('/api/status');
      if ((status.cycle || status.retryAfterAt) && !status.checking) return;
    } catch {}
    await delay(100);
  }
  throw Error('Offline server failed: '+output);
}
async function stop() {
  if(!server || server.exitCode!==null || server.signalCode!==null) return;
  const stopped=new Promise(done=>server.once('exit',done));server.kill();await stopped;
}
try {
  const deliverySchedule={timeZone:'America/New_York',quietStart:'22:00',quietEnd:'02:30',digest:'23:30',groupSeconds:0};
  const night=new Date('2026-03-08T03:00:00.000Z');
  assert.equal(planDelivery(night,deliverySchedule,false).deliverAt,'2026-03-08T07:00:00.000Z','Spring gap delayed a quiet digest past the first allowed minute');
  assert.equal(planDelivery(night,deliverySchedule,true).deliverAt,night.toISOString());
  assert.equal(planDelivery(new Date('2026-11-01T02:00:00Z'),deliverySchedule,false).deliverAt,'2026-11-01T07:30:00.000Z');
  assert.equal(planDelivery(new Date('2026-01-01T21:59:55Z'),{...deliverySchedule,timeZone:'UTC',digest:null,groupSeconds:30},false).deliverAt,'2026-01-02T02:30:00.000Z');
  // Replace every fetch before loading the real parser. No Store requests are made.
  await writeFile(mode,'missing-list');
  await writeFile(preload,`
    const fs=require('node:fs');
    const timer=setTimeout;
    global.setTimeout=(fn,ms,...args)=>{
      if(ms>2147483647) throw Error('Oversized timer');
      return timer(fn,ms,...args);
    };
    global.fetch=async input=>{
      const url=String(input), scenario=fs.readFileSync(${JSON.stringify(mode)},'utf8');
      if(url.endsWith('/en'))return new Response('{"buildId":"offline"}');
      if(!url.endsWith('.json'))throw Error('Unexpected request');
      const category=url.split('/').pop().slice(0,-5);
      if(scenario==='limited' && ['all-wifi','network-storage'].includes(category)){
        const long=(category==='all-wifi')===url.includes('/us/');
        return new Response('',{status:429,headers:{'Retry-After':long?(url.includes('/ca/')?'2592000':'600'):'10'}});
      }
      if(scenario==='missing-list' && category==='all-wifi')return Response.json({pageProps:{error:true}});
      if(scenario==='empty' && category==='all-wifi')return Response.json({pageProps:{products:[]}});
      const broken=scenario==='missing-variants' && category==='all-switching';
      return Response.json({pageProps:{products:[1,2,3].map(i=>({slug:category+'-'+i,title:'Fixture '+i,
        variants:broken?undefined:[{id:'v'+i,slug:'sku-'+i,sku:'SKU-'+i,status:'Available',displayPrice:'$50'}]}))}});
    };
  `);
  await start(false);
  const first=await request('/api/status');
  assert.equal(first.lastSuccessAt,null);assert.equal(first.catalogHealth,'degraded');assert.equal(first.health.ok,false);
  await writeFile(mode,'valid');await check();await request('/api/check?region=ca',{});
  const original=await request('/api/status');
  assert.equal(original.productCount,24);
  for(const scenario of ['missing-list','missing-variants']){
    await writeFile(mode,scenario);
    for(let n=0;n<2;n++) assert.equal((await check()).catalogHealth,'degraded');
    const s=await request('/api/status');
    assert.equal(s.lastSuccessAt,original.lastSuccessAt);assert.equal(s.pendingChanges,0);
    assert.equal(s.health.ok,false);assert.equal((await request('/api/health',undefined,503)).ok,false);
    for(const key of ['all-wifi-1','all-switching-1']) assert.equal((await request('/api/products/'+key)).product.status,'Available');
  }
  await writeFile(mode,'empty');
  await check();await check();
  assert.equal((await request('/api/products/all-wifi-1')).product.status,'Unlisted');
  await writeFile(mode,'valid');await check();
  assert.ok((await request('/readyz')).ok);
  const prepared=await request('/api/update/prepare',{});
  assert.match(prepared.command,/update-docker\.sh/);
  await writeFile(mode,'limited');
  for(const region of ['us','ca']){
    const route='/api/check?region='+region;
    await request(route,{},502);
    const blocked=await request(route,{},429);
    assert.ok(Date.parse(blocked.retryAfterAt)-Date.now()>(region==='ca'?2591980000:580000));
    const next=(await request('/api/status?region='+region)).nextCheckAt;
    assert.ok(Date.parse(next)>=Date.parse(blocked.retryAfterAt));
  }
  await stop();
  await writeFile(mode,'valid');
  await start(false);
  for(const region of ['us','ca']) await request('/api/check?region='+region,{},429);
  await settings({backupRetention:1});
  const unknown='manual-2026-01-01T01-01-01-111Z.sqlite3';
  await writeFile(join(dir,'backups',unknown),'unassigned fixture');
  assert.equal((await request('/api/data/info')).backup.count,1);
  await stop();

  await start(true);
  db=new DatabaseSync(join(dir,'gearbeacon.mock.sqlite3'));
  const schedule=()=>JSON.parse(db.prepare("SELECT value FROM meta WHERE key='scheduled_backup_due'").get()?.value || 'null');
  assert.equal((await request('/api/data/info')).backup.count,0);
  await settings({backupRetention:1,backupIntervalHours:720,pollSeconds:60});
  const monthly=schedule();
  assert.ok(monthly.due-Date.now()>719*3600000);
  await settings({historyRetentionDays:100});
  assert.deepEqual(schedule(),monthly);
  await stop();await start(true);
  assert.deepEqual(schedule(),monthly);
  assert.equal((await request('/api/data/info')).backup.count,0);
  for(const hours of [596,597,24]){
    await settings({backupIntervalHours:hours});
    assert.ok(schedule().due>Date.now()+(hours-1)*3600000);
  }
  await stop();
  db.prepare("UPDATE meta SET value=? WHERE key='scheduled_backup_due'").run(JSON.stringify({interval:86400000,due:Date.now()-1000}));
  await start(true);
  for(let i=0;i<100 && schedule().due<=Date.now();i++) await delay(50);
  assert.ok(schedule().due>Date.now()+23*3600000);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM backup_log WHERE reason='scheduled' AND status='validated'").get().n,1);
  await settings({backupIntervalHours:0,eventRetentionDays:0});
  assert.equal(schedule(),null);
  await request('/api/data/backup',{});await request('/api/data/backup',{});
  assert.equal((await request('/api/data/info')).backup.count,1);
  assert.ok((await readdir(join(dir,'backups'))).includes(prepared.backup.filename));
  const mockCopies=await readdir(join(dir,'mock-backups'));
  await stop();await start(false);
  await request('/api/data/backup',{});
  assert.equal((await request('/api/data/info')).backup.count,1);
  assert.ok((await readdir(join(dir,'backups'))).includes(unknown));
  assert.deepEqual(await readdir(join(dir,'mock-backups')),mockCopies);
  await stop();await start(true);

  await request('/api/watch',{slug:'unas-pro'});
  const clean=await request('/api/data/export');
  const count=()=>db.prepare('SELECT COUNT(*) n FROM backup_log').get().n;
  const before=count();
  for(const change of [s=>s.regions.us=null,s=>delete s.regions.us,s=>s.regions.us.watchlist={},s=>delete s.regions.us.products,
    s=>s.regions.us.events=[{}],s=>s.regions.us.productHistory=[{}],s=>s.settings=null,s=>s.regions.us.collections='bad']){
    const backup=structuredClone(clean); change(backup);
    for(const action of ['preview','import']) await request('/api/data/'+action,{backup},400);
  }
  assert.equal(count(),before);
  assert.deepEqual((await request('/api/data/export')).regions,clean.regions);
  await settings({pollSeconds:86400});
  await request('/api/mock/product/unas-pro',{status:'SoldOut'});
  await check();await request('/api/check?region=ca',{});
  const candidates=()=>db.prepare('SELECT region FROM pending_transitions ORDER BY region').all().map(row=>row.region);
  assert.deepEqual(candidates(),['ca','us']);
  const single=structuredClone(clean);delete single.regions.ca;single.activeRegions=['us'];
  await request('/api/data/import',{backup:single});
  assert.deepEqual(candidates(),['ca']);
  const restored=await request('/api/status');
  assert.equal(restored.pendingChanges,0);assert.equal(restored.pollSeconds,60);
  assert.ok(Date.parse(restored.nextCheckAt)-Date.now()<65000);
  await check();assert.equal((await request('/api/products/unas-pro')).product.inStock,true);
  await check();assert.equal((await request('/api/products/unas-pro')).product.inStock,false);

  // Exercise both limits through an actual export, preview, restore and restart.
  await settings({pollSeconds:86400});
  const at=new Date().toISOString();
  db.exec(`BEGIN IMMEDIATE;
    CREATE TEMP TABLE numbers AS WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100001) SELECT n FROM seq;
    INSERT INTO events(id,region,detected_at,data_json,type,slug,name,alert_kind)
      SELECT 'history-'||n,'us','${at}',json_object('id','history-'||n,'region','us','detectedAt','${at}','type','restock','slug','unas-pro'),
      'restock','unas-pro','Fixture','restock' FROM numbers;
    INSERT INTO product_observations(region,slug,observed_at,change_type,status,in_stock,price_text,price_value)
      SELECT 'us','unas-pro','${at}','fixture','Available',1,'$50',50 FROM numbers;
    DROP TABLE numbers;COMMIT;`);
  const backup=await request('/api/data/export');
  const events=backup.regions.us.events.length, history=backup.regions.us.productHistory.length;
  assert.ok(events>100000 && history>100000);
  const preview=(await request('/api/data/preview',{backup})).regions.find(row=>row.region==='us');
  assert.equal(preview.eventCount,events);assert.equal(preview.historyCount,history);
  const result=await request('/api/data/import',{backup});
  assert.equal(result.eventCount,events+backup.regions.ca.events.length);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM product_observations WHERE region='us'").get().n,history);
  await stop();
  // Simulate one recoverable legacy field alongside valid unnamed events.
  // Count actual writes so performance regressions fail even on fast disks.
  db.exec(`UPDATE events SET type=NULL,name='Preserved' WHERE id='history-1';
    CREATE TABLE fixture_event_updates (id TEXT);
    CREATE TRIGGER count_fixture_updates AFTER UPDATE ON events
      WHEN NEW.id IN ('history-1','history-2')
      BEGIN INSERT INTO fixture_event_updates VALUES(NEW.id); END;`);
  await start(true);
  const repaired=()=>db.prepare('SELECT id FROM fixture_event_updates').all().map(row=>row.id);
  assert.deepEqual(repaired(),['history-1'],'Only recoverable missing event fields should be written');
  const event=db.prepare("SELECT type,name FROM events WHERE id='history-1'").get();
  assert.equal(event.type,'restock');assert.equal(event.name,'Preserved');
  await stop();await start(true);
  assert.deepEqual(repaired(),['history-1'],'Unchanged history was rewritten on a second startup');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE region='us' AND id LIKE 'history-%'").get().n,100001);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM product_observations WHERE region='us' AND change_type='fixture'").get().n,100001);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  console.log('RELIABILITY TEST PASSED: offline catalog, longest wait, isolated rotation, backup deadlines, complete history, restore and regional evidence.');
} finally {
  db?.close(); await stop(); await rm(dir,{recursive:true,force:true});
}
