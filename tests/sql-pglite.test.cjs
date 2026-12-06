const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

let PGlite;
let unavailable = 'Set ENKAI_PGLITE_DIR to an offline PGlite installation.';
if (process.env.ENKAI_PGLITE_DIR) {
  try {
    ({ PGlite } = require(path.join(process.env.ENKAI_PGLITE_DIR, 'node_modules/@electric-sql/pglite')));
  } catch {
    unavailable = 'PGlite is unavailable at ENKAI_PGLITE_DIR.';
  }
}

test('SQL migrations and transactional fixtures in offline PGlite', { skip: PGlite ? false : unavailable }, async t => {
  const db = new PGlite();
  const root = path.resolve(__dirname, '..');
  try {
    await db.exec('create role anon; create role authenticated; create role service_role;');
    // Minimal Storage catalogue for the private avatars bucket migration.
    // The edge tests exercise object operations against the Storage API contract.
    await db.exec('create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]); ' +
      'create table storage.objects(bucket_id text); alter table storage.objects enable row level security;');
    const migrations = path.join(root, 'supabase/migrations');
    for (const name of fs.readdirSync(migrations).filter(name => name.endsWith('.sql') && !name.includes('_mdm_')).sort() /* MDM migrations belong to a separate backend and need Supabase's auth schema */) {
      try { await db.exec(fs.readFileSync(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error('Migration ' + name + ': ' + error.message, { cause: error }); }
    }
    for (const name of fs.readdirSync(__dirname).filter(name => name.endsWith('.sql')).sort()) {
      await t.test(name, async () => {
        await db.exec('begin;');
        try { await db.exec(fs.readFileSync(path.join(__dirname, name), 'utf8')); }
        finally { await db.exec('rollback;'); }
      });
    }
    await t.test('avatar migration updates only the original calendar worker command', async () => {
      const assert = require('node:assert/strict');
      const setup = fs.readFileSync(path.join(root, 'supabase/calendar-worker-schedule.sql'), 'utf8');
      const command = setup.split('$job$')[1].replaceAll('\r\n', '\n').trim();
      const original = command.replace('public.meal_worker_due()',
        'exists (select 1 from public.meal_calendar_jobs\n      where run_after <= now() and (leased_until is null or leased_until < now()))');
      assert.notEqual(command, original);
      const migration = fs.readFileSync(path.join(migrations, '20261206100009_avatar_cleanup_schedule.sql'), 'utf8');
      await db.exec('begin;');
      try {
        // Mock only the pg_cron catalogue and alter_job command. Never schedule
        // a real job or invoke the net or Vault extensions.
        await db.exec(`create schema cron;
          create table cron.job(jobid bigint primary key,jobname text,command text,active boolean default false,
            schedule text default '*/3 * * * *',database text default current_database(),username text default current_user);
          create function cron.alter_job(job_id bigint,command text) returns void language sql as
            'update cron.job set command=$2 where jobid=$1';`);
        await db.query("insert into cron.job(jobid,jobname,command) values(1,'enkai-calendar-sync',$1),(2,'other-worker',$1)",
          [original.replaceAll('\n', '\r\n')]);
        await db.exec(migration);
        const {rows} = await db.query('select * from cron.job order by jobid');
        assert.equal(rows[0].command.trim().replaceAll('\r\n', '\n'), command);
        assert.equal(rows[0].active, false);
        assert.equal(rows[0].schedule, '*/3 * * * *');
        assert.equal(rows[1].command, original.replaceAll('\n', '\r\n'));
        const customized = original.replace('120000', '60000');
        await db.query('update cron.job set command=$1 where jobid=1', [customized]);
        await db.exec(migration);
        assert.equal((await db.query('select command from cron.job where jobid=1')).rows[0].command, customized);
      } finally { await db.exec('rollback;'); }
    });
    await t.test('competing AI budget reservations stop at the shared caps', async () => {
      // PGlite queues concurrent callers on a single backend. This exercises
      // the real RPC under a burst; the PostgreSQL migration also takes the
      // common month row lock before inspecting either counter on a server.
      const assert = require('node:assert/strict');
      await db.exec("update public.ai_feature_flags set enabled=true; " +
        "insert into public.ai_consent(account,status,provider,consent_version) " +
        "select 'concurrent-'||n,'granted','openai','1' from generate_series(1,40) n");
      const { rows: [meal] } = await db.query("insert into public.meal_plans(owner,details) " +
        "values('concurrent-host','{\"times\":[],\"restaurants\":[]}') returning id");
      await db.query("insert into public.meal_plan_members(meal_id,account,display_name) " +
        "select $1,'concurrent-'||n,'Guest' from generate_series(1,40) n", [meal.id]);
      const reservations = await Promise.all(Array.from({ length: 40 }, (_, i) =>
        db.query("select public.ai_budget_reserve($1,$2,gen_random_uuid(),'ai-recommend',7,101,100) as ok", ['concurrent-' + (i + 1),meal.id])));
      assert.equal(reservations.filter(r => r.rows[0].ok).length, 14);
      const balances = await db.query('select day.cost_micros as daily, month.cost_micros as monthly ' +
        'from public.ai_usage_daily day cross join public.ai_usage_monthly month');
      assert.equal(balances.rows.length, 1);
      assert.equal(Number(balances.rows[0].daily), 98);
      assert.equal(Number(balances.rows[0].monthly), 98);
    });
  } finally { await db.close(); }
});
