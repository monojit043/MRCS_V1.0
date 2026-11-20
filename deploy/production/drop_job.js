// Removes whole jobs (every review, folder, tag, zone, team role, CRS of them) from the INTEGRATED MRCS.
//   drop_job.bat TEST            one job
//   drop_job.bat TEST,B999       several
// Backs up the integrated database first and asks you to type DROP. Uploaded files stay on disk.
const fs = require('fs');
const path = require('path');
const { ROOT, envFile, readEnv, dbConfig, appRequire, pgTool, run, backupRoot, stamp, ask, main } = require('./lib');
const { removeJobs, printRemoved, jobsIn } = require('./split_jobs');

main(async () => {
  const env = readEnv(ROOT);
  if (!env) throw new Error(`Settings file not found: ${envFile(ROOT)} — run this from the INSTALLED MRCS (E:\\MRCS\\deploy\\production).`);
  const jobs = String(process.argv[2] || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!jobs.length) throw new Error('Name the job(s) to remove, e.g.  drop_job.bat TEST');
  const cfg = dbConfig(env);
  const { Client } = appRequire(ROOT, 'pg');
  const db = new Client(cfg);
  await db.connect();
  try {
    const present = await jobsIn(db);
    const unknown = jobs.filter((j) => !present.includes(j));
    if (unknown.length) throw new Error(`Not in "${cfg.database}": ${unknown.join(', ')} (it holds: ${present.join(', ')}) — nothing changed.`);
    console.log(`"${cfg.database}" holds: ${present.join(', ')}`);
    console.log(`It will REMOVE job(s): ${jobs.join(', ')} — every review, tag, zone, team role and CRS of them.`);
    if ((await ask('Type DROP to go on: ')) !== 'DROP') { console.log('Nothing changed.'); return; }

    const dir = path.join(backupRoot(), `${stamp()}_drop_${jobs.join('_')}`);
    fs.mkdirSync(dir, { recursive: true });
    console.log(`Backing up "${cfg.database}" ...`);
    run(pgTool('pg_dump'), ['-h', cfg.host, '-p', String(cfg.port), '-U', cfg.user, '-F', 'c', '-f', path.join(dir, `${cfg.database}.dump`), cfg.database],
      { env: { ...process.env, PGPASSWORD: cfg.password } });
    const removed = await removeJobs(db, { remove: jobs });
    console.log(`\nRemoved (rows before -> after):`);
    printRemoved(removed);
    console.log(`\nDone. "${cfg.database}" now holds: ${(await jobsIn(db)).join(', ') || '(no reviews)'}`);
    console.log(`Backup: ${dir}`);
  } finally {
    await db.end();
  }
});
