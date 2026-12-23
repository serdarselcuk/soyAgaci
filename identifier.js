// Pure login-identifier classification (no DOM/Supabase), unit-tested.
// Login accepts an email address OR a username, plus the password.

// Invited users never picked a username, so the signup trigger gave
// them user_<10 hex of their id>. Detect that placeholder so the app
// can offer a choose-your-username step after they first sign in.
export function isAutoUsername(username) {
  return /^user_[0-9a-f]{10}(_\d+)?$/i.test(String(username || ""));
}

export function validateUsername(raw) {
  const value = String(raw ?? "").trim();
  if (!/^[A-Za-z0-9_]{3,30}$/.test(value)) return null;
  if (isAutoUsername(value)) return null;
  return value;
}
export function classifyIdentifier(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { kind: "empty", value: "" };
  if (value.includes("@")) {
    return { kind: "email", value: value.toLowerCase(),
             valid: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) };
  }
  return { kind: "username", value,
           valid: /^[A-Za-z0-9_]{3,30}$/.test(value) };
}
