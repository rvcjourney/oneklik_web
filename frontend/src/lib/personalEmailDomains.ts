const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.co.in",
  "ymail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "pm.me",
]);

// Set VITE_BLOCK_PERSONAL_EMAIL=true (root .env) to make sign-up require a
// work email. Off by default: personal addresses are accepted.
export const BLOCK_PERSONAL_EMAIL = import.meta.env.VITE_BLOCK_PERSONAL_EMAIL === "true";

export function isPersonalEmail(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@")[1];
  return !!domain && PERSONAL_EMAIL_DOMAINS.has(domain);
}
