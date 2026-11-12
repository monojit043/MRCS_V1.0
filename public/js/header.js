// Redirect if no login
if (!window.MRCS && !localStorage.getItem("token")) { // js/session.js handles it when loaded
  window.location.href = "login.html";
}

// Populate user info
const fullName = localStorage.getItem("fullName");
const role = localStorage.getItem("role");
const department = localStorage.getItem("department");

const userInfoElement = document.getElementById("userInfo");

if (userInfoElement && fullName) {
  userInfoElement.innerHTML =
    `${fullName}<br>${role || "No assignment"}${department ? " - " + department.toUpperCase() : ""}`;
}

// JE (and no-assignment) restrictions — hide nav links (UI only; backend enforces actual access per job)
if (role === "JE" || !role) {
  ["leadengineer.html", "uploadandfinalization.html"].forEach(page => {
    document.querySelectorAll(`a[data-page="${page}"]`).forEach(el => {
      el.style.display = "none";
    });
  });
}

// Who is signed in (live check on load and on tab focus) and Logout are handled
// for every page by js/session.js.