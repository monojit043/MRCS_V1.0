// MRCS login page. Who is signed in is decided by the shared single sign-on cookie
// (js/session.js has the helpers):
//   - already signed in (gateway or any module) → straight to the MRCS page, no password;
//   - someone ELSE signed in on this browser → the form is refused (409) and offers
//     "Sign out", so a sign-in never silently replaces another person.
(function () {
    "use strict";

    const errorDiv = document.getElementById("loginError");

    // ?next=/some-page.html (set when a page sent you here) — same-site pages only
    function nextPage() {
        const n = new URLSearchParams(location.search).get("next") || "";
        if (!n.startsWith("/") || n.startsWith("//") || n.includes("\\")) return "";
        if (/^\/(login|scan)\.html/i.test(n)) return "";
        return n;
    }

    function onSignedIn(data) {
        MRCS.store(data);
        location.replace(nextPage() || MRCS.landing(data));
    }

    function showError(text) {
        errorDiv.textContent = text || "";
    }

    // Message with a "Sign out" button (someone else is signed in on this browser)
    function showSignedInAs(text, who) {
        showError(text);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-login";
        btn.style.marginTop = "10px";
        btn.textContent = "Sign out " + who;
        btn.addEventListener("click", async function () {
            try { await fetch("/api/auth/logout", { method: "POST" }); } catch { /* still clear locally */ }
            MRCS.clearSession();
            showError("Signed out. Now sign in with your own Employee ID.");
        });
        errorDiv.appendChild(document.createElement("br"));
        errorDiv.appendChild(btn);
    }

    // Already signed in (gateway or another module) → skip the form.
    // 403 (inactive account) and 503 (employee server down) are shown, not hidden.
    (async function trySingleSignOn() {
        try {
            const response = await fetch("/api/auth/sso", { cache: "no-store" });
            const data = await response.json();
            if (response.ok) return onSignedIn(data);
            MRCS.clearSession();
            if (response.status === 403 || response.status === 503) showError(data.message);
        } catch { /* not signed in — show the form */ }
    })();

    document.getElementById("loginForm").addEventListener("submit", async function (e) {
        e.preventDefault();

        const username = document.getElementById("username").value.trim();
        const password = document.getElementById("password").value.trim();

        showError("");

        if (!username || !password) {
            showError("Please enter username and password.");
            return;
        }

        try {
            const response = await fetch("/api/auth/login", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ username, password })
            });

            const data = await response.json();

            if (response.status === 409) return showSignedInAs(data.message, data.signedInAs);
            if (!response.ok) return showError(data.message || "Login failed");

            onSignedIn(data);
        } catch (err) {
            console.error(err);
            showError("Server error. Try again.");
        }
    });
})();
