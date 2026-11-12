// MRCS — one person per browser.
// The shared single sign-on cookie (eil_sso, set by ePULSE or any module) is the ONLY
// proof of who is signed in. The token and names kept in localStorage are just a copy
// of it, and this file keeps that copy honest:
//   - on every page load, the page stays hidden until the signed-in person is confirmed;
//   - when someone else signs in (gateway, another module, another tab), the page moves
//     to that person's own MRCS page instead of showing the previous person's screen;
//   - when the person signs out anywhere, the page goes to the login page;
//   - the same check runs again whenever the tab is shown again;
//   - Logout (any page) signs out of every module and clears the copy.
// Loaded in <head> of every page. On the login page it only provides the helpers.
(function () {
    "use strict";

    const KEYS = ["token", "role", "fullName", "department", "employeeId"];
    const GUARD = "mrcs_adopt";
    const LOGIN = "/login.html";
    const realFetch = window.fetch.bind(window);
    const path = location.pathname.toLowerCase();
    const onLogin = path === "/" || path === LOGIN;

    const storedId = () => (localStorage.getItem("employeeId") || "").toUpperCase();

    function clearSession() { KEYS.forEach(k => localStorage.removeItem(k)); }

    function store(d) {
        localStorage.setItem("token", d.token);
        localStorage.setItem("role", d.role || "");               // "" = no MRCS assignment yet
        localStorage.setItem("fullName", d.fullName || "");
        localStorage.setItem("department", (d.department || "").toLowerCase());
        localStorage.setItem("employeeId", String(d.employeeId || "").toUpperCase());
    }

    // The MRCS home page for a person
    function landing(d) {
        const dept = (d.department || "").toLowerCase();
        if (dept === "pem") return "/model-review-initiation.html";
        if (d.role === "GL") return "/admin.html";
        if (d.role === "LE") return "/leadengineer.html";
        return "/jobengineer.html"; // JE, or no assignment yet — the page lists only what is assigned
    }

    function loginUrl() {
        if (onLogin) return LOGIN;
        return LOGIN + "?next=" + encodeURIComponent(location.pathname + location.search + location.hash);
    }

    function toLogin() { clearSession(); location.replace(loginUrl()); }

    async function whoami() {
        const r = await realFetch("/api/auth/whoami", { cache: "no-store" });
        if (!r.ok) throw new Error("whoami " + r.status);
        return (await r.json()).employeeId || null;
    }

    // A fresh MRCS token for whoever the cookie names
    async function issue() {
        const r = await realFetch("/api/auth/sso", { cache: "no-store" });
        let json = {};
        try { json = await r.json(); } catch { /* empty */ }
        return { status: r.status, json };
    }

    async function logout() {
        try { await realFetch("/api/auth/logout", { method: "POST" }); } catch { /* still clear locally */ }
        clearSession();
        location.replace(LOGIN);
    }

    window.MRCS = { clearSession, store, landing, loginUrl, whoami, issue, logout, recheck: () => {} };

    // Logout button on every page (navbar, internal navbar, plain button)
    document.addEventListener("click", function (e) {
        const btn = e.target.closest && e.target.closest("#logoutBtn");
        if (!btn) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        logout();
    }, true);

    if (onLogin) return;

    // ---------------- pages other than login ----------------

    function show() { document.documentElement.style.visibility = ""; }
    function hide() {
        document.documentElement.style.visibility = "hidden";
        setTimeout(show, 6000); // never leave a blank page if the server is slow
    }

    function problem(msg) {
        show();
        const put = () => {
            if (document.getElementById("mrcsSessionProblem")) return;
            const bar = document.createElement("div");
            bar.id = "mrcsSessionProblem";
            bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:99999;padding:10px 16px;" +
                "background:#b42318;color:#fff;font:14px/1.4 system-ui,sans-serif;text-align:center";
            bar.textContent = msg;
            document.body.appendChild(bar);
        };
        if (document.body) put(); else document.addEventListener("DOMContentLoaded", put);
    }

    // At most 2 automatic re-loads within 20 s — never loop
    function guardOk() {
        let g = [];
        try { g = JSON.parse(sessionStorage.getItem(GUARD) || "[]"); } catch { /* empty */ }
        const now = Date.now();
        g = g.filter(t => now - t < 20000);
        g.push(now);
        try { sessionStorage.setItem(GUARD, JSON.stringify(g)); } catch { /* empty */ }
        return g.length <= 2;
    }

    // Takes over the session of the person the cookie names (once, however many callers)
    let adopting = null;
    function adopt(id) {
        if (!adopting) adopting = doAdopt(id);
        return adopting;
    }
    async function doAdopt(id) {
        if (!guardOk()) {
            problem("MRCS could not load your session. Please use Logout and sign in again.");
            return;
        }
        const { status, json } = await issue();
        if (status === 200) {
            const before = storedId();
            const changed = before && before !== String(json.employeeId || id).toUpperCase();
            store(json);
            if (changed) location.replace(landing(json)); // a DIFFERENT person → their own page
            else location.reload();                          // first visit / same person → this page
            return;
        }
        if (status === 401) return toLogin();
        // 403 (inactive) / 503 (PC-2 unreachable): the login page shows the reason
        clearSession();
        location.replace(LOGIN);
    }

    let busy = false;
    async function check(onLoad) {
        if (busy) return;
        busy = true;
        try {
            const id = await whoami();
            if (!id) return toLogin();
            if (id.toUpperCase() !== storedId() || !localStorage.getItem("token")) return adopt(id);
            if (onLoad) { show(); refresh(); }
        } catch {
            show(); // server unreachable — the page's own API calls report it
        } finally {
            busy = false;
        }
    }

    // Same person: refresh token / role / department live; reload if they changed
    async function refresh() {
        try {
            const before = (localStorage.getItem("role") || "") + "|" + (localStorage.getItem("department") || "");
            const { status, json } = await issue();
            if (status === 401 || status === 403) return toLogin();
            if (status !== 200) return;
            store(json);
            const after = (json.role || "") + "|" + (json.department || "").toLowerCase();
            if (after !== before && guardOk()) location.replace(landing(json));
        } catch { /* offline — API calls report it */ }
    }

    // A 401 from any MRCS API: the token no longer matches the signed-in person
    let rechecking = false;
    async function recheck() {
        if (rechecking) return;
        rechecking = true;
        try {
            const id = await whoami();
            if (!id) return toLogin();
            return adopt(id);
        } catch {
            toLogin();
        } finally {
            rechecking = false;
        }
    }
    window.MRCS.recheck = recheck;

    window.fetch = async function (input, init) {
        const res = await realFetch(input, init);
        const url = typeof input === "string" ? input : (input && input.url) || "";
        if (res.status === 401 && url.includes("/api/") && !url.includes("/api/auth/")) recheck();
        return res;
    };

    hide();
    check(true);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") check(false);
    });
})();
