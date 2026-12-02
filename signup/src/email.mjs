// The invite email. Its wording is item 6 of the alpha legal copy review
// (https://claude.ai/artifact/LXNLX9Yb9sk7XSfjB1TR6D#i6), which counsel is
// reviewing: their version wins, so change this to match it. The look and
// footer follow the wallet's own account emails (lcw-back-end), so testers
// see one style.
//
// Nothing anyone types into the form goes into it: anyone can sign up any
// address, so a name in the email would let a stranger send their own words
// from support@lcw.app.
//
// "Share feedback" links the welcome site's feedback page, which records
// ?from=invite-email as where the feedback came from. It's for anyone whose
// set-up goes wrong, who never reaches the wallet's own Share feedback
// button: the same sentence as lcw-back-end's confirm email (lcw-back-end#60).
// With no welcome site address (WELCOME_URL empty), the email names that
// button instead, as it did before.
//
// The footer leaves out the "Alpha terms of use" and "Privacy notice" links
// until those documents exist, as lcw-back-end#57 and aws-lambda-issuer#30
// say to for the account and badge emails. Add them here when they're
// published: unlike those emails, nothing switches them on from settings.

const escapeHtml = (text) => String(text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// "March 3, 2027"; empty if the date can't be read
function day(iso) {
    const date = new Date(iso ?? "");
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// welcomeUrl: the welcome site's address, without a trailing slash; empty
// for no feedback link
export function inviteEmail({ code, link, expiresAt }, { welcomeUrl = "" } = {}) {
    const until = day(expiresAt);
    const feedbackUrl = welcomeUrl ? `${welcomeUrl}/feedback?from=invite-email` : "";
    const subject = "Your invite to the Learner Credential Wallet alpha";
    const thanks = "Thanks for signing up to help test the Learner Credential Wallet alpha. Here's your invite.";
    const open = "Press the button below to open the wallet's sign-up page, with your registration code filled in.";
    const keep = "It's just for you, so please don't share it.";
    const alpha = "The alpha is an early version, for testing only. Your wallet will offer you our test badge: use it instead of your real badges or certificates. When the alpha ends, we delete every account and everything in it.";
    const feedback = "If anything goes wrong, even before your wallet is set up, tell us:";
    // Without a feedback link: "Share feedback" names the wallet's button
    const feedbackInWallet = "Once you're in, use the Share feedback button in the wallet to tell us how it goes.";
    const questions = "Questions? Reply to this email.";
    const hosted = "Digital Credentials Commons, hosted by Strada Education Foundation";
    const why = "You're getting this because this address was used to sign up for the Learner Credential Wallet alpha.";
    const text =
        `${thanks}\n\n` +
        `${open}\n\n` +
        `Set up your wallet: ${link}\n\n` +
        `Your code is ${code}. ${keep}` + (until ? ` It works until ${until}.` : "") + "\n\n" +
        `${alpha}\n\n` +
        (feedbackUrl ? `${feedback} ${feedbackUrl}` : feedbackInWallet) + "\n\n" +
        `${questions}\n\n` +
        `${hosted}. ${why}`;
    const html =
        "<!doctype html><html><body style='margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1f2937;'>" +
        "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' style='background:#f3f4f6;padding:24px 0;'><tr><td align='center'>" +
        "<table role='presentation' width='560' cellpadding='0' cellspacing='0' style='max-width:560px;width:100%;background:#ffffff;border-radius:12px;border:1px solid #e5e7eb;'>" +
        "<tr><td style='padding:24px 32px 8px 32px;font-size:16px;font-weight:600;'>Learner Credential Wallet</td></tr>" +
        "<tr><td style='padding:8px 32px 24px 32px;font-size:16px;line-height:1.5;'>" +
        `<p>${thanks}</p>` +
        `<p>${open}</p>` +
        `<p style='margin:24px 0;'><a href='${escapeHtml(link)}' style='display:inline-block;background:#3730a3;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;'>Set up your wallet</a></p>` +
        `<p>Your code is <span style='font-family:ui-monospace,Menlo,Consolas,monospace;'>${escapeHtml(code)}</span>. ${keep}` + (until ? ` It works until ${escapeHtml(until)}.` : "") + "</p>" +
        `<p>${alpha}</p>` +
        (feedbackUrl
            ? `<p>${feedback} <a href='${escapeHtml(feedbackUrl)}' style='font-weight:600;'>Share feedback</a>.</p>`
            : `<p>${feedbackInWallet}</p>`) +
        `<p style='font-size:14px;color:#6b7280;'>${questions}</p>` +
        "</td></tr>" +
        `<tr><td style='padding:16px 32px;border-top:1px solid #e5e7eb;font-size:13px;color:#6b7280;'>${hosted}. ${why}</td></tr>` +
        "</table></td></tr></table></body></html>";
    return { subject, text, html };
}
