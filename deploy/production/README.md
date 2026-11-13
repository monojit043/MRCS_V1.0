# MRCS (integrated with ePULSE) — production (office apps server, PC-1)

The integrated MRCS runs next to ePULSE: folder `E:\MRCS`, database `mrcs_integrated`. Sign-in is the
ePULSE gateway's (one sign-in for every module); names, departments and passwords come live from
`eil_employees` on the PIMS server (PC-2); jobs / master units from PIMS; GL is worked out from PIMS
(GL / SGL of the unit, project SGL, level ≥ 17) on top of the GL / LE / JE stored in MRCS.

It is built from the **old standalone MRCS** (`E:\MRCS_HOST_v2.0`, database `MRCS_HOST_DB_v2.0`, port
5500), which is only READ (backed up) — never changed. Reviews, uploaded folders, tags, tag
assignments, zones, CRS, MoM, attendance and all role assignments are kept; uploaded files are
COPIED. MRCS's own user list and stored passwords are not used any more.

Order: **ePULSE is installed first** (MRCS uses its Node runtime and its sign-in).

---

## Phase 1 — install for testing on port 5501 (old MRCS keeps running on 5500)

1. Unzip the package to `E:\updates\`. In the unzipped folder double-click
   `deploy\production\apply_update.bat` → installs into `E:\MRCS` and creates `E:\MRCS\backend\.env`.
2. Fill `E:\MRCS\backend\.env` (Notepad):
   - `DB_PASSWORD` = this server's postgres password
   - `JWT_SECRET` and the 5 `EMAIL_*` lines = **copy from `E:\MRCS_HOST_v2.0\backend\.env`**
   - `EMP_DB_*` and `PIMS_DB_*` = **copy the same lines from `E:\ePULSE_v1.0.0\backend\.env`**
   - `SSO_SECRET` = exactly ePULSE's
   - leave `PORT=5501`, `DB_NAME=mrcs_integrated`, `OLD_DB_NAME=MRCS_HOST_DB_v2.0`,
     `OLD_UPLOADS_DIR=E:\MRCS_HOST_v2.0\backend\uploads`
3. Double-click `E:\MRCS\deploy\production\step1_convert_database.bat`. It backs up the old database
   to `E:\backups\MRCS\`, builds `mrcs_integrated` from it, copies the uploaded files and prints a
   **report**:
   - *Rows per table* and *Reviews (folders / tags / zones)* — every line must be `OK` / equal.
     If anything is lost it ends with `DATA NOT COMPLETE` — do not go on, send the output.
   - *Images* — tag snaps referenced but not found in the copied uploads folder.
   - *People* — who **cannot sign in** (not active in `eil_employees` on the PIMS server), who has no
     department there, and whose department differs. Nothing is deleted: add / fix them on the PIMS
     server; their MRCS roles work as soon as they can sign in.
4. Double-click `E:\MRCS\deploy\production\step2_start_mrcs.bat` (keep the window open).
5. Firewall (Command Prompt **as Administrator**):
   ```bat
   netsh advfirewall firewall add rule name="MRCS test (5501)" dir=in action=allow protocol=TCP localport=5501
   ```
6. Test: log in to the gateway, then open `http://10.40.36.232:5501/login.html` — you are signed in
   already. Check the reviews, tags and snaps, CRS reports, attendance, the team / admin pages.

**Anything entered on 5501 while testing is thrown away at go-live** — real work stays on 5500.

## Phase 2 — go live: the integrated MRCS takes port 5500

1. Close the "MRCS (integrated)" window AND the old MRCS window (port 5500).
2. Freeze the old database — from now on nothing can be saved in it:
   `E:\MRCS\deploy\production\freeze_old_database.bat`
   → `"MRCS_HOST_DB_v2.0" is now READ-ONLY` and `read-only = on`.
3. Final migration from the frozen database (includes everything entered on 5500 until now):
   `E:\MRCS\deploy\production\step1_convert_database.bat --again` → type `YES`.
   The report must end with `All reviews, folders, tags, zones and assignments came across.`
4. In `E:\MRCS\backend\.env` set `PORT=5500`. Start `step2_start_mrcs.bat`.
5. The gateway's MRCS link already points to port 5500 — nothing to change there.
6. Start-all file: start `E:\MRCS\deploy\production\step2_start_mrcs.bat` instead of the old
   `E:\MRCS_HOST_v2.0` (ask the developer for the updated `start_all_websites.bat`).
7. Firewall: the 5501 test rule can be removed.

The old MRCS stays on disk untouched; its database is frozen (read-only) as the record of what was
migrated.

## Updates (every new version, after go-live)

Same as the other modules: close the window, run `deploy\production\apply_update.bat` from the
unzipped new package (backup → new code → table upgrades → `src/data/linkPc2.js` re-links PC-2), start
it again. Going back: `E:\MRCS\deploy\production\rollback.bat`.

**Never run `step1_convert_database.bat` again after go-live** — it refuses (the database is marked
live), because it would replace everything entered since.

## If something fails

| Message | Fix |
|---|---|
| `Fill these in ...\.env first: ...` | fill the named settings |
| `"mrcs_integrated" already exists` | already converted — before go-live: `step1_convert_database.bat --again` |
| `OLD_UPLOADS_DIR ... not found` | the path of the old MRCS's `backend\uploads` folder |
| `could not connect to server "pc2_employees"` | PIMS server not reachable / `EMP_DB_*` wrong — copy from ePULSE's `.env` |
| `MRCS is running (port ...)` | close the MRCS window first |
| `DATA NOT COMPLETE` | stop; send the whole output to the developer |
