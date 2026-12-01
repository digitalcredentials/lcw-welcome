// Shared by the tests: a store that keeps everything in memory, with the
// same rules as store.mjs's conditions, and fakes for the code minter and mailer.

export function memoryStore() {
    const signups = new Map(), counters = new Map(), records = new Map();
    let run = null;
    const copy = (row) => (row ? { ...row } : null);
    return {
        signups, counters, records,
        async getSignup(email) { return copy(signups.get(email)); },
        async createSignup({ email, name, organization, signedUpAt }) {
            if (signups.has(email)) return false;
            signups.set(email, { email, name, signedUpAt, status: "queued", ...(organization && { organization }) });
            return true;
        },
        async markAutoInvite(email, value, token) {
            const row = signups.get(email);
            if (!row || row.autoInvite !== undefined || row.status !== "queued") throw Object.assign(new Error("ConditionalCheckFailed"), { name: "ConditionalCheckFailedException" });
            row.autoInvite = value;
            row.decidedBy = token;
        },
        async claim(email, at, staleBefore) {
            const row = signups.get(email);
            if (!(row?.status === "queued" || (row?.status === "inviting" && row.claimedAt < staleBefore))) return null;
            row.status = "inviting";
            row.claimedAt = at;
            return copy(row);
        },
        async saveCode(email, { code, link, expiresAt }, claimedAt) {
            const row = signups.get(email);
            if (row?.status !== "inviting" || row.claimedAt !== claimedAt) throw new Error("ConditionalCheckFailed");
            Object.assign(row, { code, link, expiresAt: expiresAt ?? "" });
        },
        async release(email, claimedAt, { failed = false, giveUp = false } = {}) {
            const row = signups.get(email);
            if (row?.status !== "inviting" || row.claimedAt !== claimedAt) return;
            row.status = giveUp ? "failed" : "queued";
            if (failed) row.failures = (row.failures ?? 0) + 1;
        },
        async markInvited(email, at, claimedAt) {
            const row = signups.get(email);
            if (row?.status !== "inviting" || row.claimedAt !== claimedAt) throw new Error("ConditionalCheckFailed");
            Object.assign(row, { status: "invited", invitedAt: at, lastEmailedAt: at });
            delete row.claimedAt;
        },
        async markEmailed(email, at, before, maxResends) {
            const row = signups.get(email);
            if (row?.status !== "invited" || (row.lastEmailedAt && !(row.lastEmailedAt < before))) return false;
            if ((row.resends ?? 0) >= maxResends) return false;
            row.lastEmailedAt = at;
            row.resends = (row.resends ?? 0) + 1;
            return true;
        },
        async unmarkEmailed(email, at, previous) {
            const row = signups.get(email);
            if (row?.lastEmailedAt !== at) return;
            if (previous) row.lastEmailedAt = previous; else delete row.lastEmailedAt;
            row.resends = (row.resends ?? 0) - 1;
        },
        async listQueued(limit, staleBefore) {
            return [...signups.values()].filter((r) => r.status === "queued" || (r.status === "inviting" && r.claimedAt < staleBefore)).sort((a, b) => a.signedUpAt.localeCompare(b.signedUpAt)).slice(0, limit).map(copy);
        },
        async take(counter, max) {
            const n = counters.get(counter) ?? 0;
            if (n >= max) return false;
            counters.set(counter, n + 1);
            return true;
        },
        async giveBack(counter) { const n = counters.get(counter) ?? 0; if (n > 0) counters.set(counter, n - 1); },
        async count(counter) { return counters.get(counter) ?? 0; },
        // The invite-run row
        get run() { return run; },
        set run(value) { run = value; },
        async startRun({ runId, startToken, startedAt, startedBy, count, lockedUntil, ifLastRun }) {
            if (run?.lockedUntil && !(run.lockedUntil <= startedAt)) return false;
            if (ifLastRun !== undefined && (run?.runId ?? null) !== ifLastRun) return false;
            if (run?.runId === runId) return false;
            run = { key: "invite-run", runId, startToken, startedAt, count, lockedUntil, ...(startedBy && { startedBy }) };
            return true;
        },
        async finishRun(startToken, finishedAt, result) {
            if (run?.startToken !== startToken || !run.lockedUntil) return false;
            delete run.lockedUntil;
            Object.assign(run, { finishedAt, result: JSON.parse(JSON.stringify(result)) });
            return true;
        },
        async getRun() { return run ? structuredClone(run) : null; },
        // Console starts' records (invite-run#<runId>)
        async recordRunFinished(runId, { startedAt, startedBy, count, finishedAt, result }, removeAt) {
            records.set(runId, { key: `invite-run#${runId}`, runId, startedAt, count, finishedAt, result: JSON.parse(JSON.stringify(result)), removeAt, ...(startedBy && { startedBy }) });
        },
        async recordRunRefused(runId, refusedAt, refused, removeAt) {
            if (records.has(runId)) return false;
            records.set(runId, { key: `invite-run#${runId}`, runId, refusedAt, refused, removeAt });
            return true;
        },
        async getRunRecord(runId) { return records.has(runId) ? structuredClone(records.get(runId)) : null; }
    };
}

// A code minter that answers like POST /registration-codes, or fails when told to
// (fail = true, or a function of the email that answers true to fail for it), answering `status` (500)
export function fakeMinter() {
    let n = 0;
    const minter = async (email) => {
        minter.calls.push(email);
        if (typeof minter.fail === "function" ? minter.fail(email) : minter.fail) throw Object.assign(new Error(`POST /registration-codes answered ${minter.status ?? 500}`), { status: minter.status ?? 500 });
        n++;
        const code = `LCW-TEST${String(n).padStart(12, "0")}`;
        return { code, link: `https://wallet.example.org/#/register?code=${code}`, expiresAt: minter.expiresAt ?? "2027-03-01T00:00:00.000Z" };
    };
    minter.calls = [];
    return minter;
}

// A mailer that keeps what it's sent, or fails when told to (fail = true, or a function of the
// message) with an error named `errorName` (MessageRejected)
export function fakeMailer() {
    const mailer = async (message) => {
        if (typeof mailer.fail === "function" ? mailer.fail(message) : mailer.fail) {
            // Like the SDK's errors: SES's answer's status in $metadata (400 unless set; none for a
            // timeout, or with status null for a connection that failed), and a network error's code
            const name = mailer.errorName ?? "MessageRejected";
            const status = mailer.status !== undefined ? mailer.status : ["TimeoutError", "AbortError"].includes(name) ? null : 400;
            throw Object.assign(new Error(`Email address is not verified: ${message.to}`), { name, $metadata: status == null ? {} : { httpStatusCode: status }, ...(mailer.code && { code: mailer.code }) });
        }
        mailer.sent.push(message);
    };
    mailer.sent = [];
    return mailer;
}

// Collects log lines instead of printing them
export function quietLog() {
    const lines = [];
    const add = (level) => (...parts) => lines.push(`${level} ${parts.join(" ")}`);
    return { lines, log: add("log"), warn: add("warn"), error: add("error") };
}

// A clock the test moves by hand
export function manualClock(start = "2026-12-15T15:00:00.000Z") {
    let now = new Date(start);
    const clock = () => new Date(now);
    clock.advance = (ms) => { now = new Date(now.getTime() + ms); };
    clock.set = (iso) => { now = new Date(iso); };
    return clock;
}

export function checker() {
    let failures = 0;
    const check = (label, ok, detail) => {
        console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined && !ok ? ` (${JSON.stringify(detail)})` : ""}`);
        if (!ok) failures++;
    };
    const done = () => {
        console.log(failures ? `\n${failures} FAILED` : "\nall ok");
        process.exit(failures ? 1 : 0);
    };
    return { check, done };
}

// What a run keeps of its answer, on the invite-run row and in its record: counts, not addresses
export const kept = (answer) => ({ ...answer, invited: answer.invited.length, skipped: answer.skipped.length, failed: answer.failed.length });

// The service as a terminal would use it: a run sends fromTerminal: true unless it says
// ifLastRun or fromTerminal itself. (The rule that one of those is needed is tested on the service itself.)
export function asTerminal(service) {
    return { ...service, inviteNext: (args = {}) => service.inviteNext("ifLastRun" in args || "fromTerminal" in args ? args : { ...args, fromTerminal: true }) };
}
