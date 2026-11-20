// STEP 1 for MRCS: builds the integrated MRCS database from the OLD MRCS database on this server.
//   step1_convert_database.bat            first time (test next to the old MRCS)
//   step1_convert_database.bat --again    go-live: redo it from a fresh copy of the old database
// 1. backs up the old database (OLD_DB_NAME) — it is only read, the old MRCS keeps running
// 2. restores that copy as DB_NAME, keeps the old user list for the report (no passwords)
// 3. copies the old uploaded files (OLD_UPLOADS_DIR: model folders, tag snaps) — copied, never moved
// 4. upgrades MRCS's tables (src/data/upgradeDb.js) and links PC-2 (src/data/linkPc2.js, dry run
//    first): sign-in, names, departments from eil_employees; GL from PIMS. Reviews, folders,
//    tags, zones, CRS, attendance, LE / JE / GL assignments are kept.
// 5. prints conversion_report.js: what came across, and who / what does not link to PC-2
const fs = require('fs');
const path = require('path');
const { ROOT, mod, envFile, readEnv, isPlaceholder, dbConfig, appRequire, pgTool, run, runScripts,
  assertStopped, backupRoot, stamp, ask, main } = require('./lib');
const { keptJobs, removeJobs, printRemoved, jobsIn } = require('./split_jobs');

main(async () => {
  const env = readEnv(ROOT);
  if (!env) throw new Error(`${envFile(ROOT)} not found — copy deploy\\production\\env.production.template there and fill it.`);
  const missing = [...new Set([...mod.required.filter((k) => isPlaceholder(env[k])),
    ...Object.keys(env).filter((k) => /^<.*>$/.test(env[k]))])];
  if (missing.length) throw new Error(`Fill these in ${envFile(ROOT)} first: ${missing.join(', ')}`);
  if (env.SSO_SECRET.length < 32) throw new Error('SSO_SECRET must be the same (32+ characters) as in E:\\ePULSE_v1.0.0\\backend\\.env');
  const cfg = dbConfig(env);
  const oldDb = env.OLD_DB_NAME;
  if (oldDb === cfg.database) throw new Error('DB_NAME and OLD_DB_NAME must differ — the old database is never converted in place.');
  const oldUploads = path.resolve(env.OLD_UPLOADS_DIR);
  const newUploads = path.join(ROOT, mod.appDir, 'uploads');
  if (!fs.existsSync(oldUploads)) throw new Error(`OLD_UPLOADS_DIR "${oldUploads}" not found — the old MRCS's backend\\uploads folder.`);
  if (oldUploads === path.resolve(newUploads)) throw new Error('OLD_UPLOADS_DIR is this MRCS\'s own uploads folder — it must be the OLD MRCS\'s.');
  const again = process.argv.includes('--again');

  const { Client } = appRequire(ROOT, 'pg');
  const admin = new Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  const exists = async (db) => (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [db])).rowCount > 0;
  const q = (db) => `"${db.replace(/"/g, '""')}"`;
  let frozen = false;
  try {
    if (!(await exists(oldDb))) throw new Error(`Old MRCS database "${oldDb}" not found on this server — check OLD_DB_NAME.`);
    // frozen = the old database was made read-only (freeze_old_database.bat): this is the go-live migration
    frozen = (await admin.query(
      `SELECT 1 FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
       WHERE d.datname = $1 AND s.setrole = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)`, [oldDb])).rowCount > 0;
    const targetExists = await exists(cfg.database);
    if (targetExists && !again) {
      throw new Error(`"${cfg.database}" already exists — stopped, nothing was changed.\n` +
        'To redo it from a fresh copy of the old database (go-live): step1_convert_database.bat --again');
    }
    if (targetExists) {
      // After go-live the integrated database holds the live work — never replace it by accident
      const live = new Client(cfg);
      await live.connect();
      const { rows: [goLive] } = await live.query(
        `SELECT to_regclass('public.mrcs_go_live') IS NOT NULL AS has`).then(async (r) => (r.rows[0].has
          ? live.query('SELECT migrated_at FROM mrcs_go_live ORDER BY migrated_at DESC LIMIT 1') : { rows: [] }));
      await live.end();
      if (goLive && !process.argv.includes('--replace-live-data')) {
        throw new Error(`"${cfg.database}" is LIVE since ${goLive.migrated_at.toISOString().slice(0, 16)} (go-live migration) — stopped, nothing was changed.\n` +
          'Converting again would replace everything entered on the integrated MRCS since then.');
      }
      await assertStopped(env);
      console.log(`"${cfg.database}" will be REPLACED by a fresh conversion of "${oldDb}".`);
      console.log('Everything entered in the integrated MRCS so far is lost (a backup of it is kept).');
      const word = goLive ? 'REPLACE LIVE DATA' : 'YES';
      if ((await ask(`Type ${word} to go on: `)) !== word) { console.log('Nothing changed.'); return; }
    }

    const dir = path.join(backupRoot(), `${stamp()}_convert`);
    fs.mkdirSync(dir, { recursive: true });
    const pgEnv = { env: { ...process.env, PGPASSWORD: cfg.password } };
    const conn = ['-h', cfg.host, '-p', String(cfg.port), '-U', cfg.user];
    const oldDump = path.join(dir, `old_${oldDb}.dump`);
    console.log(`Backing up the old database "${oldDb}" (read only) ...`);
    run(pgTool('pg_dump'), [...conn, '-F', 'c', '-f', oldDump, oldDb], pgEnv);
    if (targetExists) {
      console.log(`Backing up "${cfg.database}" before replacing it ...`);
      run(pgTool('pg_dump'), [...conn, '-F', 'c', '-f', path.join(dir, 'integrated_before_redo.dump'), cfg.database], pgEnv);
      await admin.query(`DROP DATABASE ${q(cfg.database)} WITH (FORCE)`);
    }
    await admin.query(`CREATE DATABASE ${q(cfg.database)}`);
    console.log(`Copying it into "${cfg.database}" ...`);
    run(pgTool('pg_restore'), [...conn, '-d', cfg.database, '--no-owner', oldDump], pgEnv);
    console.log(`Backups: ${dir}`);
  } finally {
    await admin.end();
  }

  // The old user list, for the report only (who cannot sign in once PC-2 decides) — no passwords
  {
    const db = new Client(cfg);
    await db.connect();
    const { rows: [t] } = await db.query(
      `SELECT relkind FROM pg_class WHERE relname = 'master_employees' AND relnamespace = 'public'::regnamespace`);
    if (t && t.relkind === 'r') {
      await db.query(`DROP TABLE IF EXISTS mrcs_old_users`);
      await db.query(`CREATE TABLE mrcs_old_users AS
        SELECT employee_id::text, employee_name::text, department::text, email::text FROM master_employees`);
    }
    await db.end();
  }

  console.log(`Copying uploaded files: ${oldUploads} -> ${newUploads} ...`);
  fs.mkdirSync(newUploads, { recursive: true });
  fs.cpSync(oldUploads, newUploads, { recursive: true, force: true });

  runScripts(ROOT, [{ script: mod.migrate[0].script }], 'tables');
  runScripts(ROOT, [{ script: mod.migrate[1].script, env: { DRY_RUN: '1' } }], 'dry run');
  runScripts(ROOT, [{ script: mod.migrate[1].script }], 'link PC-2');
  runScripts(ROOT, [{ script: '../deploy/production/conversion_report.js' }], 'report');

  // Jobs that stay on the old MRCS (OLD_MRCS_KEEPS_JOBS) leave the integrated database — only after the
  // full check above passed, so the check still compares everything with the old database.
  const keep = keptJobs(env);
  if (keep.length) {
    const db = new Client(cfg);
    await db.connect();
    try {
      const present = (await jobsIn(db)).filter((j) => keep.includes(j));
      console.log(`\nJobs that stay on the OLD MRCS (OLD_MRCS_KEEPS_JOBS): ${keep.join(', ')}`);
      if (present.length) {
        const removed = await removeJobs(db, { remove: present });
        console.log(`Removed from "${cfg.database}" (rows before -> after):`);
        printRemoved(removed);
      }
      console.log(`The integrated MRCS now holds: ${(await jobsIn(db)).join(', ') || '(no reviews)'}`);
    } finally {
      await db.end();
    }
  }

  if (frozen || keep.length) {
    // the go-live migration: remember it, so a later --again cannot replace the live data by accident
    const db = new Client(cfg);
    await db.connect();
    await db.query(`CREATE TABLE IF NOT EXISTS mrcs_go_live (migrated_at TIMESTAMPTZ NOT NULL DEFAULT now(), from_db TEXT NOT NULL)`);
    await db.query('INSERT INTO mrcs_go_live (from_db) VALUES ($1)', [oldDb]);
    await db.end();
    console.log(frozen
      ? `\nGo-live migration recorded: "${oldDb}" is frozen and "${cfg.database}" is now the LIVE MRCS database.`
      : `\nGo-live migration recorded: "${cfg.database}" is now the LIVE MRCS for every job except ${keep.join(', ')}.\n` +
        `Next: split_old_database.bat (the old MRCS keeps only ${keep.join(', ')}), then start both.`);
  } else {
    console.log(`\n(The old database is not frozen — this is a test conversion; freeze_old_database.bat before the go-live run.)`);
  }
  console.log(`\nSTEP 1 done. Next: step2_start_${mod.name.toLowerCase()}.bat`);
});
