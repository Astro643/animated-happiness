// Transactional email via Brevo (https://www.brevo.com). Env: BREVO_API_KEY (v3 API key),
// BREVO_FROM (a sender address verified in Brevo → Senders, e.g. "Controller <you@gmail.com>";
// no domain verification needed). Both are REQUIRED: the server refuses to start without them
// (assertMailConfigured, called from server.ts), so email verification is always enforced.

const API = "https://api.brevo.com/v3/smtp/email"

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string)
}

export function mailConfigured() {
  return Boolean(process.env.BREVO_API_KEY?.trim() && process.env.BREVO_FROM?.trim())
}

// Called once at startup: crash early rather than run with verification and password reset silently broken.
export function assertMailConfigured() {
  const missing = ["BREVO_API_KEY", "BREVO_FROM"].filter((name) => !process.env[name]?.trim())
  if (missing.length) {
    throw new Error(`${missing.join(" and ")} must be set: Controller sends verification and password-reset email through Brevo and will not start without it.`)
  }
}

// Accepts "Name <addr@host>" or a bare "addr@host".
function parseFrom(value: string): { name?: string; email: string } {
  const m = value.match(/^\s*(.*?)\s*<([^>]+)>\s*$/)
  if (m) return { name: m[1].replace(/^"|"$/g, "") || undefined, email: m[2].trim() }
  return { email: value.trim() }
}

export async function sendMail(opts: { to: string; subject: string; html: string; text?: string }) {
  const key = process.env.BREVO_API_KEY
  const from = process.env.BREVO_FROM
  if (!key || !from) {
    console.warn(`[mail] BREVO_API_KEY/BREVO_FROM not set — skipping "${opts.subject}" to ${opts.to}`)
    return false
  }
  try {
    const res = await fetch(API, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "api-key": key,
      },
      body: JSON.stringify({
        sender: parseFrom(from),
        to: [{ email: opts.to }],
        subject: opts.subject,
        htmlContent: opts.html,
        textContent: opts.text ?? opts.html.replace(/<[^>]+>/g, ""),
      }),
    })
    if (!res.ok) {
      console.error(`[mail] brevo ${res.status}: ${await res.text()}`)
      return false
    }
    return true
  } catch (error) {
    console.error("[mail] send failed:", error)
    return false
  }
}
