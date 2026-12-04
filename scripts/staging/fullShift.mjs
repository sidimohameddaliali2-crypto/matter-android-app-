import {createHash} from 'node:crypto';
import {hostname} from 'node:os';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

export const DRIVER = '111111111111111111111111';
export const KIND = 'driver-full-shift-v1';
const BACKEND = '/home/matter/matter-staging/server/staging-postgres';
const APPROVED_COMMIT = 'e4823c01765c3b7683452fec847cca80eae1db28';
const digest = value => createHash('sha256').update(value).digest('hex');

export function buildManifest(day, run = 1) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !Number.isFinite(Date.parse(day + 'T00:00:00Z'))
      || new Date(day + 'T00:00:00Z').toISOString().slice(0,10) !== day) throw new Error('Use a real test date: YYYY-MM-DD.');
  if (!Number.isInteger(run) || run < 1 || run > 99) throw new Error('Use a run number from 1 to 99.');
  const campaign = `full-shift-${day.replaceAll('-','')}-r${run}`;
  const deliveries = Array.from({length:35}, (_, i) => {
    const stop = i + 1, number = String(stop).padStart(2,'0');
    const identity = `${KIND}|${campaign}|${stop}`;
    const bagId = `BAG-T${day.slice(2).replaceAll('-','')}${String(run).padStart(2,'0')}${String(stop).padStart(3,'0')}`;
    return {stop, id:digest(identity + '|delivery').slice(0,24), name:`STAGING FULL SHIFT ${number}/35 ${day} R${run}`,
      customerId:`C-STAGING-FS-${day.replaceAll('-','')}-R${run}-${number}`,
      scheduledAt:new Date(Date.parse(`${day}T08:00:00+04:00`) + i*15*60*1000).toISOString(),
      bagId, bagDocumentId:digest(identity + '|bag').slice(0,24), qrPayload:bagId.replace('BAG-','BAG_')};
  });
  return {kind:KIND, campaign, day, run, driver:'driver.staging@matter.com', driverId:DRIVER, count:35, deliveries};
}
export const manifestHash = manifest => digest(JSON.stringify(manifest));
const marker = (manifest, row) => ({kind:KIND, campaign:manifest.campaign, day:manifest.day, stop:row.stop});
function verifyMarker(document, manifest, row) {
  const value = document?.stagingFixture;
  if (!value || Object.entries(marker(manifest,row)).some(([k,v]) => value[k] !== v)) {
    throw new Error('Fixture identity collision; transaction rolled back. Existing work was not overwritten.');
  }
}

export async function prepareCampaign(pool, manifest, database, now = new Date()) {
  await database.assertDatabase(pool, 'matter_staging_app');
  await database.verifySchema(pool);
  return database.transaction(pool, async db => {
    const driver = (await db.query('SELECT id,role,active FROM driver_staging_users WHERE email=$1', [manifest.driver])).rows[0];
    if (driver?.id !== DRIVER || driver.role !== 'driver' || !driver.active) throw new Error('The dedicated synthetic staging driver is unavailable.');
    let createdDeliveries = 0, createdBags = 0;
    const stamp = now.toISOString();
    for (const row of manifest.deliveries) {
      const document = {_id:row.id, type:'Delivery', status:'assigned', driver:DRIVER,
        scheduledTime:row.scheduledAt, customerId:row.customerId, customerName:row.name,
        address:'SYNTHETIC TEST ADDRESS - NOT A REAL CUSTOMER', bagsAssigned:1,
        notes:`TEST ONLY. Stop ${row.stop}/35. Scan ${row.bagId}. Take a new non-sensitive test photo. No real customer, shipment or bag.`,
        proof:{}, timeline:[], stagingFixture:marker(manifest,row)};
      const added = await db.query('INSERT INTO driver_staging_deliveries(id,driver_id,status,scheduled_at,document) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',
        [row.id,DRIVER,'assigned',row.scheduledAt,document]);
      createdDeliveries += added.rowCount;
      const saved = (await db.query('SELECT driver_id,scheduled_at,document FROM driver_staging_deliveries WHERE id=$1', [row.id])).rows[0];
      verifyMarker(saved?.document,manifest,row);
      if (saved.driver_id !== DRIVER || saved.document.customerId !== row.customerId || +new Date(saved.scheduled_at) !== +new Date(row.scheduledAt)) throw new Error('Existing stop assignment or date differs; no changes committed.');
      // Deliberate synthetic starting state, not a claim that a real handover was tested.
      const bag = {_id:row.bagDocumentId, bagId:row.bagId, lifecycleState:'outbound', location:'driver', status:'assigned',
        quantity:1, isActive:true, condition:'good', isFlagged:false, custodyVersion:1, verifiedAt:stamp,
        assignedTo:{driver:DRIVER,assignmentTime:stamp},
        history:[{eventType:'staging.fixture',timestamp:stamp,notes:'Synthetic initial driver custody only; no physical handover.'}],
        stagingFixture:marker(manifest,row)};
      const addedBag = await db.query('INSERT INTO driver_staging_bags(code,id,version,document) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id', [row.bagId,row.bagDocumentId,1,bag]);
      createdBags += addedBag.rowCount;
      const savedBag = (await db.query('SELECT id,document FROM driver_staging_bags WHERE code=$1', [row.bagId])).rows[0];
      verifyMarker(savedBag?.document,manifest,row);
      if (savedBag.id !== row.bagDocumentId) throw new Error('Existing bag identity differs; no changes committed.');
    }
    return {createdDeliveries,createdBags};
  });
}

export async function inspectCampaign(pool, manifest, database) {
  await database.assertDatabase(pool,'matter_staging_app');
  await database.verifySchema(pool);
  const deliveries = (await pool.query('SELECT id,driver_id,status,scheduled_at,document FROM driver_staging_deliveries WHERE id=ANY($1::text[]) ORDER BY scheduled_at,id', [manifest.deliveries.map(row=>row.id)])).rows;
  const bags = (await pool.query('SELECT code,id,version,document FROM driver_staging_bags WHERE code=ANY($1::text[]) ORDER BY code', [manifest.deliveries.map(row=>row.bagId)])).rows;
  if (deliveries.length!==35 || bags.length!==35) throw new Error('Expected all 35 stops and all 35 bags.');
  const expected = new Map(manifest.deliveries.map(row=>[row.id,row]));
  for (const row of deliveries) {
    const wanted = expected.get(row.id);
    verifyMarker(row.document,manifest,wanted);
    if (row.driver_id!==DRIVER || row.document.customerId!==wanted.customerId || +new Date(row.scheduled_at)!==+new Date(wanted.scheduledAt)) throw new Error('Stop assignment/date mismatch.');
  }
  const expectedBags = new Map(manifest.deliveries.map(row=>[row.bagId,row]));
  for (const row of bags) {
    const wanted=expectedBags.get(row.code); verifyMarker(row.document,manifest,wanted);
    if (row.id!==wanted.bagDocumentId) throw new Error('Bag identity mismatch.');
  }
  const counts = (rows, key) => rows.reduce((all,row)=>{ const value=key(row); all[value]=(all[value]||0)+1; return all; },{});
  return {success:true,environment:'staging-postgres',database:'matter_staging',driver:manifest.driver,
    campaign:manifest.campaign,day:manifest.day,deliveries:deliveries.length,bags:bags.length,
    deliveryStates:counts(deliveries,row=>row.status),bagStates:counts(bags,row=>row.document.lifecycleState),
    manifestSha256:manifestHash(manifest),firstStop:manifest.deliveries[0],lastStop:manifest.deliveries.at(-1)};
}

async function main() {
  const args=process.argv.slice(2);
  if(args.length!==5 || !['--prepare','--inspect'].includes(args[0]) || args[1]!=='--date' || args[3]!=='--run') throw new Error('Use --prepare or --inspect --date YYYY-MM-DD --run N.');
  const manifest=buildManifest(args[2],Number(args[4]));
  if(hostname()!=='matterapp-staging' || process.getuid?.()!==1000) throw new Error('Run as matter on matterapp-staging only.');
  if(resolve(process.cwd())!==BACKEND) throw new Error('Run from the staging-postgres directory only.');
  const checkout=resolve(BACKEND,'../..');
  const git=(...args)=>execFileSync('git',['-C',checkout,...args],{encoding:'utf8'}).trim();
  if(git('branch','--show-current')!=='codex/driver-postgres-staging' || git('rev-parse','HEAD')!==APPROVED_COMMIT) throw new Error('Unverified staging backend commit.');
  const load=name=>import(pathToFileURL(resolve(BACKEND,name)).href);
  const {loadEnvironment}=await load('cli.js'); loadEnvironment();
  const {stagingConfig}=await load('config.js'); const config=stagingConfig();
  if(config.fixture || config.origin!=='https://staging.matterapp.online') throw new Error('Expected the approved cloud staging configuration.');
  config.pg.max=1;
  const database=await load('database.js'), pool=database.createPool(config);
  try {
    const created=args[0]==='--prepare'?await prepareCampaign(pool,manifest,database):{};
    console.log(JSON.stringify({...await inspectCampaign(pool,manifest,database),...created,preservedExistingWork:true},null,2));
  } finally {await pool.end();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error=>{console.error('STAGING FIXTURES STOPPED:',error.code||error.message);process.exitCode=1;});
}
