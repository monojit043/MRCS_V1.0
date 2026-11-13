// MRCS's own table upgrades. Each step checks first, so running it again changes
// nothing. Runs at every start (server.js) and on its own from the install / update
// scripts, which stop on an error:   node src/data/upgradeDb.js
async function upgradeDb(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS prerequisite_verifications (
      id               SERIAL PRIMARY KEY,
      job_no           VARCHAR(50)  NOT NULL,
      unit_no          VARCHAR(50)  NOT NULL,
      stage_name       VARCHAR(50)  NOT NULL,
      prerequisite_text TEXT        NOT NULL,
      department       VARCHAR(100) NOT NULL,
      is_accepted      BOOLEAN      NOT NULL DEFAULT false,
      exception_reason TEXT,
      verified_by      VARCHAR(50),
      created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (job_no, unit_no, stage_name, department, prerequisite_text)
    )
  `);
  console.log("✅ prerequisite_verifications table ready");

  // model_reviews renamed for clarity — it's really a per-department
  // submission/lock-status row tied to a model_review_initiations row, not
  // a free-standing "review". Guarded via to_regclass so it only fires once;
  // on every later boot the old name no longer exists and this no-ops.
  const { rows: oldReviewsTable } = await pool.query(`SELECT to_regclass('public.model_reviews') AS exists`);
  if (oldReviewsTable[0].exists) {
    await pool.query(`ALTER TABLE model_reviews RENAME TO review_prerequisites_submissions`);
    console.log("✅ model_reviews renamed to review_prerequisites_submissions");
  }

  // Remove date/description columns from review_prerequisites_submissions (now owned by initiation)
  await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN IF EXISTS from_date`);
  await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN IF EXISTS to_date`);
  await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN IF EXISTS description`);
  console.log("✅ review_prerequisites_submissions schema cleaned");

  // Link each submission to the initiation it belongs to — previously only
  // matched loosely by job_no/unit_no/stage text, with no real FK, which
  // silently broke whenever a job/unit/stage had two initiations (internal
  // + external). Nullable: some legacy rows don't match any initiation at
  // all (old test data, or stage text like "30" vs "30%") and stay unlinked
  // rather than being guessed at or deleted.
  await pool.query(`
    ALTER TABLE review_prerequisites_submissions
    ADD COLUMN IF NOT EXISTS initiation_id INTEGER REFERENCES model_review_initiations(id)
  `);

  // One-time: backfill unambiguous matches, delete whatever's left (confirmed
  // stale legacy test data — predates the "%" stage-naming convention every
  // real initiation uses, e.g. "30" instead of "30%"), then drop the now-
  // redundant text columns entirely. Guarded on job_no still existing, so
  // this whole block fires exactly once; after the columns are dropped it
  // no-ops forever.
  const { rows: jobNoColCheck } = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'review_prerequisites_submissions' AND column_name = 'job_no'
  `);
  if (jobNoColCheck.length > 0) {
    await pool.query(`
      UPDATE review_prerequisites_submissions rps
      SET initiation_id = matched.id
      FROM (
        SELECT mri.id, mri.job_no, mri.unit_no, mri.stage
        FROM model_review_initiations mri
        WHERE (
          SELECT COUNT(*) FROM model_review_initiations mri2
          WHERE mri2.job_no = mri.job_no AND mri2.unit_no = mri.unit_no AND mri2.stage = mri.stage
        ) = 1
      ) matched
      WHERE rps.initiation_id IS NULL
        AND rps.job_no = matched.job_no AND rps.unit_no = matched.unit_no AND rps.stage_name = matched.stage
    `);
    const deleted = await pool.query(`DELETE FROM review_prerequisites_submissions WHERE initiation_id IS NULL`);
    console.log(`✅ removed ${deleted.rowCount} orphaned legacy review_prerequisites_submissions row(s) with no matching initiation`);
    await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN job_no`);
    await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN unit_no`);
    await pool.query(`ALTER TABLE review_prerequisites_submissions DROP COLUMN stage_name`);
    await pool.query(`ALTER TABLE review_prerequisites_submissions ALTER COLUMN initiation_id SET NOT NULL`);
    console.log("✅ review_prerequisites_submissions normalized: job_no/unit_no/stage_name dropped, initiation_id is now NOT NULL");
  }

  const { rows: submissionsUniqueCheck } = await pool.query(
    `SELECT 1 FROM pg_constraint WHERE conname = 'review_prereq_submissions_init_dept_unique'`
  );
  if (submissionsUniqueCheck.length === 0) {
    await pool.query(`
      ALTER TABLE review_prerequisites_submissions
      ADD CONSTRAINT review_prereq_submissions_init_dept_unique UNIQUE (initiation_id, department)
    `);
    console.log("✅ review_prerequisites_submissions.initiation_id+department unique constraint added");
  }

  // jobs used to be a separate table, created freely on first upload with
  // no requirement that a review had been initiated, then anchoring
  // zones/uploaded_folders via jobs.id. Its own identity columns
  // (job_no/unit_no/review_stage/review_type) were never anything but a
  // duplicate of the initiation it was supposed to belong to — eliminated
  // entirely: zones/uploaded_folders now anchor straight to
  // model_review_initiations.id, and uploads require that initiation to
  // exist (enforced in upload.routes.js / internal.routes.js). Guarded on
  // the jobs table still existing, so this fires exactly once.
  const { rows: oldJobsTable } = await pool.query(`SELECT to_regclass('public.jobs') AS exists`);
  // Each zone / uploaded folder is first linked to the initiation its job row
  // stands for (same job_no / unit_no / stage / review type) — tags hang off
  // the folders, so losing this link would drop every tag out of its review.
  // All in one transaction: if any row has no matching initiation, NOTHING is
  // changed and MRCS says which rows (fix the data, then start again).
  if (oldJobsTable[0].exists) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE zones ADD COLUMN IF NOT EXISTS initiation_id INTEGER REFERENCES model_review_initiations(id)`);
      await client.query(`ALTER TABLE uploaded_folders ADD COLUMN IF NOT EXISTS initiation_id INTEGER REFERENCES model_review_initiations(id)`);
      for (const t of ["zones", "uploaded_folders"]) {
        await client.query(`
          UPDATE ${t} x SET initiation_id = m.id
          FROM jobs j
          JOIN model_review_initiations m
            ON upper(m.job_no) = upper(j.job_no::text) AND upper(m.unit_no) = upper(j.unit_no)
           AND m.stage = j.review_stage AND upper(m.review_type) = upper(j.review_type)
          WHERE x.job_id = j.id AND x.initiation_id IS NULL
            AND (SELECT count(*) FROM model_review_initiations m2
                 WHERE upper(m2.job_no) = upper(j.job_no::text) AND upper(m2.unit_no) = upper(j.unit_no)
                   AND m2.stage = j.review_stage AND upper(m2.review_type) = upper(j.review_type)) = 1
        `);
      }
      const { rows: [left] } = await client.query(`
        SELECT (SELECT count(*) FROM zones WHERE initiation_id IS NULL)::int AS zones,
               (SELECT count(*) FROM uploaded_folders WHERE initiation_id IS NULL)::int AS folders`);
      if (left.zones || left.folders) {
        throw new Error(`jobs → initiations: ${left.zones} zone(s) and ${left.folders} uploaded folder(s) match no single review initiation — nothing was changed`);
      }
      await client.query(`ALTER TABLE zones DROP COLUMN job_id`);
      await client.query(`ALTER TABLE uploaded_folders DROP COLUMN job_id`);
      await client.query(`ALTER TABLE uploaded_folders ALTER COLUMN initiation_id SET NOT NULL`);
      await client.query(`DROP TABLE jobs`);
      await client.query("COMMIT");
      console.log("✅ jobs table eliminated — zones/uploaded_folders now anchor directly to model_review_initiations");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Internal reviews used to be system-wide singletons (one per
  // job/unit/stage, Piping-only) — now each department can run its own
  // internal review for the same job/unit/stage, isolated from every
  // other department's. External reviews stay department-less (PEM-owned,
  // still one per job/unit/stage). department is nullable because
  // external rows never set it.
  await pool.query(`ALTER TABLE model_review_initiations ADD COLUMN IF NOT EXISTS department VARCHAR(100)`);
  const { rows: mriOldConstraint } = await pool.query(
    `SELECT 1 FROM pg_constraint WHERE conname = 'mri_unique_per_type'`
  );
  if (mriOldConstraint.length > 0) {
    await pool.query(`ALTER TABLE model_review_initiations DROP CONSTRAINT mri_unique_per_type`);
    await pool.query(`
      CREATE UNIQUE INDEX mri_unique_external ON model_review_initiations (job_no, unit_no, stage)
      WHERE UPPER(review_type) = 'EXTERNAL'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX mri_unique_internal_per_dept ON model_review_initiations (job_no, unit_no, stage, department)
      WHERE UPPER(review_type) = 'INTERNAL'
    `);
    console.log("✅ model_review_initiations.department added; internal reviews now unique per (job/unit/stage/department)");
  }

  // Add stage column to attendance tables
  await pool.query(`ALTER TABLE attendance_qr_sessions ADD COLUMN IF NOT EXISTS stage VARCHAR(50)`);
  await pool.query(`ALTER TABLE attendance_logs        ADD COLUMN IF NOT EXISTS stage VARCHAR(50)`);
  console.log("✅ attendance tables stage column ready");

  // user_assignments' unique_assignment constraint was missing stage/department,
  // so the same person+role could never be assigned to a second stage of the
  // same job/unit. Widen it to match how the app actually scopes assignments.
  const { rows: uaConstraint } = await pool.query(`
    SELECT pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conname = 'unique_assignment' AND conrelid = 'user_assignments'::regclass
  `);
  const needsFix = uaConstraint.length > 0 && !uaConstraint[0].def.includes("stage");
  if (needsFix) {
    await pool.query(`ALTER TABLE user_assignments DROP CONSTRAINT unique_assignment`);
    await pool.query(`
      ALTER TABLE user_assignments
      ADD CONSTRAINT unique_assignment UNIQUE (employee_id, role, job_no, unit_no, stage, department)
    `);
    console.log("✅ user_assignments unique_assignment constraint widened to include stage+department");
  } else {
    console.log("✅ user_assignments unique_assignment constraint already up to date");
  }


  // crs_reports: which review a CRS belongs to (also done by routes/report.js at start)
  await pool.query(`
    ALTER TABLE crs_reports ADD COLUMN IF NOT EXISTS review_type TEXT NOT NULL DEFAULT 'EXTERNAL';
    ALTER TABLE crs_reports ADD COLUMN IF NOT EXISTS department  TEXT NOT NULL DEFAULT '';
    ALTER TABLE crs_reports DROP CONSTRAINT IF EXISTS crs_reports_unique;
    CREATE UNIQUE INDEX IF NOT EXISTS crs_reports_unique_per_review
      ON crs_reports (job_no, unit_no, review_stage, review_type, department);
  `);
  console.log("✅ crs_reports linked per review");
}

module.exports = { upgradeDb };

if (require.main === module) {
  require("dotenv").config({ path: require("path").join(__dirname, "../../.env"), quiet: true });
  const pool = require("./db");
  upgradeDb(pool)
    .then(() => { console.log("✅ MRCS tables up to date"); return pool.end(); })
    .catch(async (err) => { console.error("❌ MRCS table upgrade failed:", err.message); process.exitCode = 1; await pool.end().catch(() => {}); });
}
