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
