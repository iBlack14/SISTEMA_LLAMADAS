const form = document.getElementById("loginForm");
const button = document.getElementById("loginButton");
const error = document.getElementById("loginError");
const username = document.getElementById("username");
const password = document.getElementById("password");
const togglePassword = document.getElementById("togglePassword");
const remember = document.getElementById("rememberMe");
const REMEMBER_KEY = "calls-auth-remember";

// Restaura el usuario recordado, si lo hay.
try {
  const saved = JSON.parse(localStorage.getItem(REMEMBER_KEY) || "null");
  if (saved && saved.username) {
    username.value = saved.username;
    if (remember) remember.checked = true;
  }
} catch { /* ignore invalid remember-me state */ }

togglePassword.addEventListener("click", () => {
  const visible = password.type === "password";
  password.type = visible ? "text" : "password";
  const label = visible ? "Ocultar contraseña" : "Mostrar contraseña";
  togglePassword.setAttribute("aria-pressed", String(visible));
  togglePassword.setAttribute("aria-label", label);
  togglePassword.title = label;
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  button.disabled = true;
  error.textContent = "";
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.username.value, password: form.password.value })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "No se pudo iniciar sesión.");
    form.password.value = "";
    try { sessionStorage.setItem("calls-auth-bootstrap", JSON.stringify({ user: data.user, csrfToken: data.csrfToken })); }
    catch { /* the dashboard will validate the session through /api/auth/me */ }
    // Persiste el nombre de usuario solo si el usuario pidió "Recordarme".
    try {
      if (remember && remember.checked) {
        localStorage.setItem(REMEMBER_KEY, JSON.stringify({ username: form.username.value }));
      } else {
        localStorage.removeItem(REMEMBER_KEY);
      }
    } catch { /* storage may be disabled */ }
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel("calls-account");
      channel.postMessage("changed");
      channel.close();
    }
    window.location.replace(data.redirect);
  } catch (failure) {
    error.textContent = failure.message || "No se pudo conectar. Intenta de nuevo.";
    button.disabled = false;
  }
});
