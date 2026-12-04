import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import http from 'node:http';
import {buildManifest,prepareCampaign,inspectCampaign,DRIVER} from './fullShift.mjs';

test('35 deterministic distinct stops, customers, bags and scanner payloads',()=>{
  const m=buildManifest('2026-12-04');
  assert.deepEqual(buildManifest('2026-12-04'),m);
  for(const key of ['id','customerId','bagId','bagDocumentId','qrPayload']) assert.equal(new Set(m.deliveries.map(row=>row[key])).size,35);
  for(const row of m.deliveries) {
    assert.match(row.qrPayload,/^BAG_[A-Z]?\d{4,}$/);
    assert.equal(row.qrPayload.replace('BAG_','BAG-'),row.bagId);
    assert.equal(new Date(Date.parse(row.scheduledAt)+4*3600000).toISOString().slice(0,10),m.day);
  }
});
test('invalid dates and runs fail before database access',()=>{
  for(const day of ['2026-02-30','2026-13-01','2026-12-04;DROP TABLE x','today',null]) assert.throws(()=>buildManifest(day));
  for(const run of [0,100,1.5,NaN]) assert.throws(()=>buildManifest('2026-12-04',run));
});

test('isolated PostgreSQL campaign creation, real completion, idempotence and rollback',async t=>{
  const backend=process.env.TEST_BACKEND_SOURCE;
  const port=Number(process.env.FULLSHIFT_TEST_PORT);
  assert.ok(backend && Number.isSafeInteger(port) && port>0 && port<65536,'Explicit isolated database port and backend source required.');
  const load=name=>import(pathToFileURL(resolve(backend,name)).href);
  const require=createRequire(pathToFileURL(resolve(backend,'package.json')));
  const pg=require('pg'),jwt=require('jsonwebtoken'),sharp=require('sharp');
  const database=await load('database.js');
  const {stagingConfig}=await load('config.js'), {seedFixtures}=await load('fixtures.js');
  const {createPostgresStagingApp}=await load('app.js');
  const {planBagMovement}=await load('domain/bagLifecycleService.js');
  const admin=new pg.Pool({host:'127.0.0.1',port,user:'doadmin',password:'local_fixture_only_7c36',database:'matter_staging',max:1,connectionTimeoutMillis:5000});
  let pool,server;
  try {
    // This container is newly created for this test. Refuse any existing schema.
    assert.equal((await admin.query("SELECT to_regclass('public.driver_staging_schema') AS name")).rows[0].name,null);
    await admin.query("CREATE ROLE matter_staging_app LOGIN PASSWORD 'fixture_app_only_7c36'");
    await database.migrate(admin);
    const config=stagingConfig({APP_ENV:'staging',STAGING_LOCAL_FIXTURE:'1',PGHOST:'127.0.0.1',PGPORT:String(port),PGDATABASE:'matter_staging',PGUSER:'matter_staging_app',PGPASSWORD:'fixture_app_only_7c36',CLIENT_URL:'http://127.0.0.1',JWT_SECRET:'full_shift_synthetic_secret_'.repeat(3),ENABLE_DRIVER_CAPTURE_INGESTION:'1'});
    pool=database.createPool(config);
    await seedFixtures(pool,{driverPassword:'Synthetic_driver_7c36',adminPassword:'Synthetic_admin_7c36'});
    const previous=JSON.stringify((await pool.query('SELECT * FROM driver_staging_deliveries ORDER BY id')).rows);
    const previousBags=JSON.stringify((await pool.query('SELECT * FROM driver_staging_bags ORDER BY code')).rows);
    const manifest=buildManifest('2026-12-04');
    await t.test('creates exactly 35 driver stops and 35 accepted-custody synthetic bags',async()=>{
      assert.deepEqual(await prepareCampaign(pool,manifest,database),{createdDeliveries:35,createdBags:35});
      const report=await inspectCampaign(pool,manifest,database);
      assert.deepEqual(report.deliveryStates,{assigned:35}); assert.deepEqual(report.bagStates,{outbound:35});
      assert.equal(JSON.stringify((await pool.query('SELECT * FROM driver_staging_deliveries WHERE NOT(id=ANY($1::text[])) ORDER BY id',[manifest.deliveries.map(row=>row.id)])).rows),previous);
      assert.equal(JSON.stringify((await pool.query('SELECT * FROM driver_staging_bags WHERE NOT(code=ANY($1::text[])) ORDER BY code',[manifest.deliveries.map(row=>row.bagId)])).rows),previousBags);
      for(const row of manifest.deliveries) {
        const bag=(await pool.query('SELECT document FROM driver_staging_bags WHERE code=$1',[row.bagId])).rows[0].document;
        const move=planBagMovement(bag,{eventId:'synthetic-scan-'+row.stop,action:'deliver',deliveryId:row.id,customerId:row.customerId,acquisition:'qr',scannedAt:new Date().toISOString()},{_id:DRIVER,role:'driver'});
        assert.equal(move.set.currentDelivery,row.id);
      }
    });
    server=http.createServer(createPostgresStagingApp({pool,config}).app);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    config.origin='http://127.0.0.1:'+server.address().port;
    const token=jwt.sign({id:DRIVER,sv:0},config.jwtSecret,{algorithm:'HS256',audience:'matter-driver-staging',issuer:'matter-staging'});
    await t.test('first and last labels complete their assigned stops through the staging HTTP workflow',async()=>{
      for(const row of [manifest.deliveries[0],manifest.deliveries.at(-1)]) {
        const jpeg=await sharp({create:{width:16+row.stop,height:16,channels:3,background:'#fff'}}).jpeg().toBuffer();
        const form=new FormData(); form.append('image',new Blob([jpeg],{type:'image/jpeg'}),'synthetic-'+row.stop+'.jpg');
        const upload=await fetch(config.origin+'/api/upload/delivery-photo',{method:'POST',headers:{Authorization:'Bearer '+token},body:form});
        assert.equal(upload.status,200); const photo=(await upload.json()).url;
        const stamp=new Date().toISOString();
        const response=await fetch(config.origin+'/api/deliveries/'+row.id+'/complete',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':'fullshift-check-'+row.stop},body:JSON.stringify({bagId:row.qrPayload,photoUrl:photo,proof:{type:'qr_and_photo',timestamp:stamp,bagId:row.qrPayload,qrSkipped:false,bagAcquisitions:[{orderId:row.id,bagId:row.qrPayload,method:'qr',scannedAt:stamp}]}})});
        const value=await response.json(); assert.equal(response.status,200,JSON.stringify(value));
        assert.equal(value.data.delivery.status,'delivered'); assert.equal(value.data.delivery.proof.verified,true);
      }
    });
    await t.test('repeating preparation preserves completed stops, photos, scan receipts and bag custody',async()=>{
      const before=JSON.stringify((await pool.query('SELECT * FROM driver_staging_deliveries ORDER BY id')).rows);
      const bags=JSON.stringify((await pool.query('SELECT * FROM driver_staging_bags ORDER BY code')).rows);
      const uploads=JSON.stringify((await pool.query('SELECT id,sha256,capture_key FROM driver_staging_uploads ORDER BY id')).rows);
      assert.deepEqual(await prepareCampaign(pool,manifest,database),{createdDeliveries:0,createdBags:0});
      assert.equal(JSON.stringify((await pool.query('SELECT * FROM driver_staging_deliveries ORDER BY id')).rows),before);
      assert.equal(JSON.stringify((await pool.query('SELECT * FROM driver_staging_bags ORDER BY code')).rows),bags);
      assert.equal(JSON.stringify((await pool.query('SELECT id,sha256,capture_key FROM driver_staging_uploads ORDER BY id')).rows),uploads);
    });
    await t.test('a late identity collision rolls back all new stops and bags',async()=>{
      const next=buildManifest('2026-12-04',2),last=next.deliveries.at(-1);
      await pool.query('INSERT INTO driver_staging_deliveries(id,driver_id,status,scheduled_at,document) VALUES($1,$2,$3,$4,$5)',[last.id,DRIVER,'assigned',last.scheduledAt,{_id:last.id,status:'assigned',proof:{retained:true}}]);
      await assert.rejects(prepareCampaign(pool,next,database),/identity collision/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM driver_staging_deliveries WHERE id=ANY($1::text[])',[next.deliveries.map(row=>row.id)])).rows[0].n,1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM driver_staging_bags WHERE code=ANY($1::text[])',[next.deliveries.map(row=>row.bagId)])).rows[0].n,0);
    });
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    await pool?.end(); await admin.end();
  }
});
