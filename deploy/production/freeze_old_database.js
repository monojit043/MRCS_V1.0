// Makes the OLD MRCS database (OLD_DB_NAME) read-only, so the old MRCS still opens and
// shows everything but can no longer save — its content stays exactly as migrated.
//   freeze_old_database.bat           freeze
//   freeze_old_database.bat --undo    allow saving again
// Open connections of the old MRCS are closed so they reconnect read-only (the old MRCS keeps
// running; a save then shows an error). Data is not touched.
const { ROOT, envFile, readEnv, dbConfig, appRequire, main } = require('./lib');

main(async () => {
  const env = readEnv(ROOT);
  if (!env) throw new Error(`Settings file not found: ${envFile(ROOT)} — run this from the INSTALLED MRCS (E:\\MRCS\\deploy\\production), not from an unzipped package.`);
  const cfg = dbConfig(env);
  const oldDb = env.OLD_DB_NAME;
  if (!oldDb || oldDb === cfg.database) throw new Error('OLD_DB_NAME in backend\\.env must name the old MRCS database.');
  const undo = process.argv.includes('--undo');
  const { Client } = appRequire(ROOT, 'pg');
  const admin = new Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  try {
    const q = `"${oldDb.replace(/"/g, '""')}"`;
    if ((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [oldDb])).rowCount === 0) {
      throw new Error(`Database "${oldDb}" not found.`);
    }
    await admin.query(undo ? `ALTER DATABASE ${q} RESET default_transaction_read_only`
      : `ALTER DATABASE ${q} SET default_transaction_read_only = on`);
    const { rowCount } = await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [oldDb]);
    console.log(undo ? `"${oldDb}" can be saved to again.` : `"${oldDb}" is now READ-ONLY — the old MRCS shows its data but cannot save.`);
    if (rowCount) console.log(`${rowCount} open connection(s) closed; they reconnect with the new setting.`);

    const check = new Client({ ...cfg, database: oldDb });
    await check.connect();
    const { rows: [{ ro }] } = await check.query('SHOW default_transaction_read_only').then((r) => ({ rows: [{ ro: r.rows[0].default_transaction_read_only }] }));
    await check.end();
    console.log(`Check: a new connection to "${oldDb}" is read-only = ${ro}`);
    if ((ro === 'on') === undo) throw new Error('The setting did not take effect.');
  } finally {
    await admin.end();
  }
});
