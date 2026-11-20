// Splitting MRCS by job: some jobs stay on the OLD MRCS (own sign-in, port 5501), every other job
// lives on the integrated MRCS (ePULSE sign-in, port 5500). Set in backend\.env:
//   OLD_MRCS_KEEPS_JOBS=B843,C050
// - convert_database.js (step 1) removes those jobs from the integrated database after the full check
// - split_old_database.bat removes every OTHER job from the old database (backup first), so each job
//   is worked on in exactly one place. Run it only after the go-live step 1 (--again).
const fs = require('fs');
const path = require('path');

const keptJobs = (env) => String(env.OLD_MRCS_KEEPS_JOBS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

// Deletes the reviews of the chosen jobs from one MRCS database (old layout with `jobs`, or the
// integrated layout with model_review_initiations / initiation_id). Works on every table that has a
// job_no column, so tables added later are covered too. One transaction; returns rows removed per table.
async function removeJobs(client, { keep, remove }) {
  if (!!keep === !!remove) throw new Error('removeJobs: give keep OR remove');
  const list = (keep || remove).map((j) => j.toUpperCase());
  const match = keep ? `NOT (upper(job_no::text) = ANY($1))` : `upper(job_no::text) = ANY($1)`;
  const tables = async (col) => (await client.query(
    `SELECT c.table_name AS t FROM information_schema.columns c
     JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name = $1 ORDER BY 1`, [col])).rows.map((r) => r.t);
  const count = async (t) => (await client.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
  const every = [...new Set([...(await tables('job_no')), ...(await tables('initiation_id')),
    'uploaded_folders', 'tags', 'tag_assignments', 'zones', 'zone_points'])];
  const has = async (t) => (await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${t}`])).rows[0].ok;
  const present = [];
  for (const t of every) if (await has(t)) present.push(t);

  const before = {};
  for (const t of present) before[t] = await count(t);
  await client.query('BEGIN');
  try {
    // integrated layout: children of the reviews first (their foreign keys do not cascade)
    if (await has('model_review_initiations')) {
      const ids = `SELECT id FROM model_review_initiations WHERE ${match}`;
      for (const t of await tables('initiation_id')) {
        await client.query(`DELETE FROM "${t}" WHERE initiation_id IN (${ids})`, [list]);
      }
    }
    // then everything keyed by job (old layout: jobs cascades to folders / tags / zones)
    for (const t of await tables('job_no')) {
      await client.query(`DELETE FROM "${t}" WHERE ${match}`, [list]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
  const removed = {};
  for (const t of present) removed[t] = { before: before[t], after: await count(t) };
  return removed;
}

function printRemoved(removed) {
  for (const [t, { before, after }] of Object.entries(removed)) {
    if (before !== after) console.log(`     ${t.padEnd(34)} ${String(before).padStart(6)} -> ${String(after).padStart(6)}`);
  }
}

// Jobs that have reviews in this database (old layout: jobs + model_review_initiations; integrated: the latter)
async function jobsIn(client) {
  const parts = [];
  for (const t of ['jobs', 'model_review_initiations']) {
    if ((await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${t}`])).rows[0].ok) {
      parts.push(`SELECT upper(job_no::text) AS j FROM ${t}`);
    }
  }
  if (!parts.length) return [];
  return (await client.query(`SELECT DISTINCT j FROM (${parts.join(' UNION ')}) x ORDER BY 1`)).rows.map((r) => r.j);
}

module.exports = { keptJobs, removeJobs, printRemoved, jobsIn };

// split_old_database.bat: keep only OLD_MRCS_KEEPS_JOBS in the OLD database
if (require.main === module) {
  const { ROOT, envFile, readEnv, dbConfig, appRequire, pgTool, run, backupRoot, stamp, ask, main } = require('./lib');
  main(async () => {
    const env = readEnv(ROOT);
    if (!env) throw new Error(`Settings file not found: ${envFile(ROOT)} — run this from the INSTALLED MRCS (E:\\MRCS\\deploy\\production).`);
    const keep = keptJobs(env);
    if (!keep.length) throw new Error('OLD_MRCS_KEEPS_JOBS is empty in backend\\.env — nothing to split.');
    const cfg = dbConfig(env);
    const oldDb = env.OLD_DB_NAME;
    if (!oldDb || oldDb === cfg.database) throw new Error('OLD_DB_NAME in backend\\.env must name the old MRCS database.');
    const { Client } = appRequire(ROOT, 'pg');

    // Only after the go-live conversion: the other jobs must already be safe in the integrated MRCS
    const live = new Client(cfg);
    await live.connect();
    const goLive = (await live.query(`SELECT to_regclass('public.mrcs_go_live') IS NOT NULL AS ok`)).rows[0].ok;
    const integratedJobs = await jobsIn(live);
    await live.end();
    if (!goLive) throw new Error(`"${cfg.database}" has no go-live record — run step1_convert_database.bat --again first. Nothing changed.`);

    const old = new Client({ ...cfg, database: oldDb });
    await old.connect();
    try {
      const ro = (await old.query('SHOW default_transaction_read_only')).rows[0].default_transaction_read_only;
      if (ro === 'on') throw new Error(`"${oldDb}" is frozen (read-only) — run freeze_old_database.bat --undo first, or don't split.`);
      const oldJobs = await jobsIn(old);
      const leaving = oldJobs.filter((j) => !keep.includes(j));
      const notMoved = leaving.filter((j) => !integratedJobs.includes(j));
      if (notMoved.length) throw new Error(`These jobs are not in "${cfg.database}" yet: ${notMoved.join(', ')} — stopped, nothing changed.`);
      console.log(`Old MRCS "${oldDb}" jobs now: ${oldJobs.join(', ')}`);
      console.log(`It KEEPS:   ${keep.filter((j) => oldJobs.includes(j)).join(', ') || '(none)'}`);
      console.log(`It REMOVES: ${leaving.join(', ') || '(nothing)'}   (they are on the integrated MRCS, port 5500)`);
      if (!leaving.length) { console.log('Nothing to do.'); return; }
      console.log('\nStop the old MRCS first. A backup of the old database is made before anything is removed.');
      if ((await ask('Type SPLIT to go on: ')) !== 'SPLIT') { console.log('Nothing changed.'); return; }

      const dir = path.join(backupRoot(), `${stamp()}_split_old`);
      fs.mkdirSync(dir, { recursive: true });
      console.log(`Backing up "${oldDb}" ...`);
      run(pgTool('pg_dump'), ['-h', cfg.host, '-p', String(cfg.port), '-U', cfg.user, '-F', 'c', '-f', path.join(dir, `old_${oldDb}.dump`), oldDb],
        { env: { ...process.env, PGPASSWORD: cfg.password } });
      const removed = await removeJobs(old, { keep });
      console.log(`\nRemoved from "${oldDb}" (rows before -> after):`);
      printRemoved(removed);
      console.log(`\nDone. The old MRCS now holds only: ${(await jobsIn(old)).join(', ')}`);
      console.log(`Backup: ${dir}`);
      console.log('To undo: restore that backup into the old database (pg_restore --clean).');
    } finally {
      await old.end();
    }
  });
}
