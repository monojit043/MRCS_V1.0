// After the conversion (run from backend\ by convert_database.js; read only, safe to run again):
// what came across from the old MRCS database, and who / what does not link to PC-2.
// Ends with an error if any review lost tags, zones or folders, or any row count went down.
const fs = require('fs');
const path = require('path');
const { ROOT, mod, envFile, readEnv, dbConfig, appRequire, main } = require('./lib');

// Tables carried over unchanged (same rows before and after)
const KEPT = ['model_review_initiations', 'uploaded_folders', 'tags', 'tag_assignments', 'zones', 'zone_points',
  'user_assignments', 'crs_reports', 'stage_prerequisites_master', 'prerequisite_verifications', 'mom_points',
  'attendance_qr_sessions', 'attendance_logs', 'feedback'];

main(async () => {
  const env = readEnv(ROOT);
  if (!env) throw new Error(`Settings file not found: ${envFile(ROOT)} — run this from the INSTALLED MRCS (E:\\MRCS\\deploy\\production).`);
  const cfg = dbConfig(env);
  const { Client } = appRequire(ROOT, 'pg');
  const db = new Client(cfg);
  const old = new Client({ ...cfg, database: env.OLD_DB_NAME, options: '-c default_transaction_read_only=on' });
  await db.connect();
  await old.connect();
  const has = async (c, t) => (await c.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${t}`])).rows[0].ok;
  const count = async (c, t) => ((await has(c, t)) ? (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n : null);
  const problems = [];
  try {
    console.log('\n================ MRCS CONVERSION REPORT ================');
    console.log(`old: ${env.OLD_DB_NAME}   ->   new: ${cfg.database}\n`);

    console.log('Rows per table (old -> new):');
    for (const t of KEPT) {
      const before = await count(old, t);
      const after = await count(db, t);
      const ok = before === null || (after !== null && after >= before);
      if (!ok) problems.push(`${t}: ${before} -> ${after}`);
      console.log(`  ${ok ? '  ' : '!!'} ${t.padEnd(28)} ${String(before ?? '-').padStart(6)} -> ${String(after ?? '-').padStart(6)}`);
    }

    // Per review: folders, tags and zones must be exactly the same as in the old database
    const oldHasJobs = await has(old, 'jobs');
    const oldPer = oldHasJobs
      ? `SELECT j.job_no::text || ' / ' || j.unit_no || ' / ' || j.review_stage || ' / ' || upper(j.review_type) AS review,
                (SELECT count(*) FROM uploaded_folders f WHERE f.job_id = j.id)::int AS folders,
                (SELECT count(*) FROM tags t JOIN uploaded_folders f ON f.id = t.folder_id WHERE f.job_id = j.id)::int AS tags,
                (SELECT count(*) FROM zones z WHERE z.job_id = j.id)::int AS zones
         FROM jobs j`
      : null;
    const newPer = `SELECT m.job_no || ' / ' || m.unit_no || ' / ' || m.stage || ' / ' || upper(m.review_type) AS review,
                (SELECT count(*) FROM uploaded_folders f WHERE f.initiation_id = m.id)::int AS folders,
                (SELECT count(*) FROM tags t JOIN uploaded_folders f ON f.id = t.folder_id WHERE f.initiation_id = m.id)::int AS tags,
                (SELECT count(*) FROM zones z WHERE z.initiation_id = m.id)::int AS zones
         FROM model_review_initiations m`;
    const after = new Map((await db.query(newPer)).rows.map((r) => [r.review, r]));
    console.log('\nReviews (folders / tags / zones):');
    if (oldPer) {
      for (const r of (await old.query(oldPer)).rows) {
        const n = after.get(r.review);
        const same = n && n.folders === r.folders && n.tags === r.tags && n.zones === r.zones;
        if (!same) problems.push(`review ${r.review}: ${r.folders}/${r.tags}/${r.zones} -> ${n ? `${n.folders}/${n.tags}/${n.zones}` : 'missing'}`);
        console.log(`  ${same ? 'OK' : '!!'} ${r.review.padEnd(32)} ${r.folders}/${r.tags}/${r.zones}${same ? '' : `  ->  ${n ? `${n.folders}/${n.tags}/${n.zones}` : 'MISSING'}`}`);
      }
    } else {
      for (const n of after.values()) console.log(`     ${n.review.padEnd(32)} ${n.folders}/${n.tags}/${n.zones}`);
    }

    // Uploaded images the database points at, but that are not in this MRCS's uploads folder
    const backend = path.join(ROOT, mod.appDir);
    const { rows: files } = await db.query(`
      SELECT original_snap_path AS p FROM tags WHERE original_snap_path IS NOT NULL
      UNION SELECT resolved_snap_path FROM tags WHERE resolved_snap_path IS NOT NULL
      UNION SELECT resolved_snap_path FROM tag_assignments WHERE resolved_snap_path IS NOT NULL`);
    const missingFiles = files.filter((f) => !fs.existsSync(path.join(backend, f.p)));
    console.log(`\nImages: ${files.length} referenced, ${missingFiles.length} not found in ${path.join(backend, 'uploads')}`);
    missingFiles.slice(0, 10).forEach((f) => console.log(`     missing: ${f.p}`));
    if (missingFiles.length > 10) console.log(`     ... and ${missingFiles.length - 10} more`);

    // People: sign-in, names and departments now come from eil_employees on PC-2
    if (await has(db, 'mrcs_old_users')) {
      const { rows: people } = await db.query(`
        SELECT o.employee_id, o.employee_name, o.department AS old_dept,
               u.id IS NOT NULL AS on_pc2, coalesce(u.is_active, 0) = 1 AS active, u.department AS pc2_dept,
               EXISTS (SELECT 1 FROM user_assignments a WHERE upper(a.employee_id) = upper(o.employee_id)) AS has_roles
        FROM mrcs_old_users o
        LEFT JOIN pc2_emp.users u ON upper(u.id) = upper(o.employee_id)
        ORDER BY 1`);
      const cannot = people.filter((p) => !p.on_pc2 || !p.active);
      const noDept = people.filter((p) => p.on_pc2 && p.active && !(p.pc2_dept || '').trim());
      const moved = people.filter((p) => p.on_pc2 && p.active && (p.pc2_dept || '').trim()
        && p.pc2_dept.trim().toLowerCase() !== (p.old_dept || '').trim().toLowerCase());
      console.log(`\nPeople of the old MRCS: ${people.length}`);
      console.log(`  can sign in with their PIMS password: ${people.length - cannot.length}`);
      console.log(`  CANNOT sign in (not in eil_employees / inactive): ${cannot.length}${cannot.length ? ' — add them on the PIMS server' : ''}`);
      cannot.forEach((p) => console.log(`     ${p.employee_id.padEnd(8)} ${String(p.employee_name || '').padEnd(28)} ${p.old_dept || ''}${p.has_roles ? '   (has MRCS roles)' : ''}`));
      console.log(`  no department in eil_employees: ${noDept.length}${noDept.length ? ' — fill eil_employees.department on the PIMS server' : ''}`);
      noDept.forEach((p) => console.log(`     ${p.employee_id.padEnd(8)} ${String(p.employee_name || '').padEnd(28)} old MRCS: ${p.old_dept || ''}`));
      console.log(`  department differs (PIMS server wins): ${moved.length}`);
      moved.forEach((p) => console.log(`     ${p.employee_id.padEnd(8)} ${String(p.employee_name || '').padEnd(28)} ${p.old_dept} -> ${p.pc2_dept}`));
    }
    const { rows: [ua] } = await db.query(`
      SELECT count(*)::int AS n, count(DISTINCT upper(employee_id))::int AS people FROM user_assignments a
      WHERE NOT EXISTS (SELECT 1 FROM pc2_emp.users u WHERE upper(u.id) = upper(a.employee_id) AND u.is_active = 1)`);
    console.log(`\nMRCS role assignments of people who cannot sign in: ${ua.n} (${ua.people} people) — kept, they work once the person is added`);

    // Reviews whose job / unit is not (or no longer) a PIMS master unit
    const { rows: notPims } = await db.query(`
      SELECT m.job_no, m.unit_no, m.stage, upper(m.review_type) AS type,
             (SELECT pu.master_unit FROM pims_units pu WHERE upper(pu.job_no) = upper(m.job_no) AND upper(pu.unit_no) = upper(m.unit_no)) AS master
      FROM model_review_initiations m
      WHERE NOT EXISTS (SELECT 1 FROM pims_units pu WHERE upper(pu.job_no) = upper(m.job_no) AND upper(pu.unit_no) = upper(m.unit_no) AND pu.is_master)
      ORDER BY 1, 2, 3`);
    console.log(`\nReviews not on a PIMS master unit: ${notPims.length}${notPims.length ? ' — still shown; new reviews must use PIMS master units' : ''}`);
    notPims.forEach((r) => console.log(`     ${r.job_no} / ${r.unit_no} / ${r.stage} (${r.type})${r.master ? `  — part of master unit ${r.master}` : '  — not in PIMS'}`));

    const { rows: [gl] } = await db.query(`
      SELECT count(DISTINCT employee_id) FILTER (WHERE source = 'pims')::int AS pims,
             count(DISTINCT employee_id) FILTER (WHERE source = 'level')::int AS level FROM effective_assignments`);
    console.log(`\nGL worked out from PIMS: ${gl.pims} people (PIMS GL / SGL), ${gl.level} people (level >= 17)`);

    console.log('\n========================================================');
    if (problems.length) {
      throw new Error(`DATA NOT COMPLETE — do not use this conversion:\n  ${problems.join('\n  ')}`);
    }
    console.log('All reviews, folders, tags, zones and assignments came across.');
  } finally {
    await db.end();
    await old.end();
  }
});
