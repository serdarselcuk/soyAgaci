// Pure login-identifier classification (no DOM/Supabase), unit-tested.
// Login accepts an email address OR a username, plus the password.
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
