// The sign-up rules, run against an in-memory store and fake minter and mailer.
//   cd signup/src && npm test
import { makeService, describeError, configFromEnv } from "../service.mjs";
import { inviteEmail } from "../email.mjs";
import { memoryStore, fakeMinter, fakeMailer, quietLog, manualClock, checker, asTerminal, kept } from "./helpers.mjs";

const { check, done } = checker();
const HOUR = 3_600_000;

function setup(overrides = {}) {
    const store = memoryStore(), mintCode = fakeMinter(), sendEmail = fakeMailer(), log = quietLog(), clock = manualClock();
    const config = { autoInviteLimit: 3, dailyEmailCap: 100, ipHourlyLimit: 100, resendGapMinutes: 60, resendDailyCap: 100, maxResends: 100, maxFailures: 3, maxBatch: 100, ...overrides };
    const raw = makeService({ store, mintCode, sendEmail, config, log, clock, wait: async () => {} }), service = asTerminal(raw);
    let n = 0;
    // Signs someone up a millisecond after the last, from their own IP address unless told otherwise
    const signUp = (input, ip = `10.0.0.${++n}`) => { clock.advance(1); return service.signUp(input, ip); };
    return { store, mintCode, sendEmail, log, clock, service, raw, signUp };
}
const person = (i, extra = {}) => ({ name: `Person ${i}`, email: `p${i}@example.org`, ...extra });

// --- The first N are invited straight away; the rest wait
{
    const t = setup();
    const answers = [];
    for (let i = 1; i <= 5; i++) answers.push(await t.signUp(person(i, i === 1 ? { organization: "  DCC  " } : {})));
    check("every sign-up gets 202 { ok: true }", answers.every((a) => a.status === 202 && a.body.ok === true));
    check("the first 3 are invited", [1, 2, 3].every((i) => t.store.signups.get(`p${i}@example.org`).status === "invited"));
    check("the 4th and 5th are queued", [4, 5].every((i) => t.store.signups.get(`p${i}@example.org`).status === "queued"));
    check("3 codes made, one for each invited person", t.mintCode.calls.join() === "p1@example.org,p2@example.org,p3@example.org", t.mintCode.calls);
    check("3 invites emailed, to the right people", t.sendEmail.sent.map((m) => m.to).join() === "p1@example.org,p2@example.org,p3@example.org");
    const row = t.store.signups.get("p1@example.org");
    check("the invited row keeps the code, link and expiry", row.code === "LCW-TEST000000000001" && row.link.endsWith(row.code) && row.expiresAt === "2027-03-01T00:00:00.000Z" && Boolean(row.invitedAt));
    check("the email carries that person's link and code", t.sendEmail.sent[0].text.includes(row.link) && t.sendEmail.sent[0].html.includes(row.code));
    check("the organization is kept, trimmed", row.organization === "DCC");
    check("no organization, no organization field", !("organization" in t.store.signups.get("p2@example.org")));
    check("the auto-invite count is 3", t.store.counters.get("auto-invites") === 3);
    check("the first 3 rows record their first-N place; the others don't", [1, 2, 3].every((i) => t.store.signups.get(`p${i}@example.org`).autoInvite === 1) && [4, 5].every((i) => !t.store.signups.get(`p${i}@example.org`).autoInvite));
    check("today's email count is 3", t.store.counters.get("emails#2026-12-15") === 3);
}

// --- What the form sends is checked
{
    const t = setup();
    const answers = {
        notObject: await t.service.signUp("hello", "1.1.1.1"),
        noName: await t.signUp({ email: "a@example.org" }),
        blankName: await t.signUp({ name: "   ", email: "a@example.org" }),
        longName: await t.signUp({ name: "x".repeat(201), email: "a@example.org" }),
        badEmail: await t.signUp({ name: "A", email: "not-an-email" }),
        longEmail: await t.signUp({ name: "A", email: `${"x".repeat(250)}@example.org` }),
        longOrg: await t.signUp({ name: "A", email: "a@example.org", organization: "x".repeat(201) }),
        numberEmail: await t.signUp({ name: "A", email: 42 })
    };
    check("a body that isn't an object -> 400", answers.notObject.status === 400);
    check("no name, or a blank one -> 400 \"Enter your name.\"", [answers.noName, answers.blankName].every((a) => a.status === 400 && a.body.error === "Enter your name."));
    check("a name over 200 characters -> 400", answers.longName.status === 400);
    check("a bad or over-long email, or one that isn't text -> 400", [answers.badEmail, answers.longEmail, answers.numberEmail].every((a) => a.status === 400 && a.body.error === "Check your email address."));
    check("an organization over 200 characters -> 400", answers.longOrg.status === 400);
    check("nothing refused was stored or sent", t.store.signups.size === 0 && t.sendEmail.sent.length === 0);
}

// --- The honeypot
{
    const t = setup();
    const answer = await t.signUp({ ...person(1), website: "http://spam.example" });
    check("a filled-in honeypot gets the usual 202", answer.status === 202 && answer.body.ok === true);
    check("...but nothing is stored, made or sent", t.store.signups.size === 0 && t.mintCode.calls.length === 0 && t.sendEmail.sent.length === 0);
    const blank = await t.signUp({ ...person(2), website: "  " });
    check("a blank honeypot is a normal sign-up", blank.status === 202 && t.store.signups.has("p2@example.org"));
}

// --- One code per email address
{
    const t = setup({ autoInviteLimit: 1 });
    await t.signUp({ name: "Ann", email: "  Ann@Example.ORG " });
    check("the address is stored trimmed and lowercased", t.store.signups.has("ann@example.org") && t.store.signups.size === 1);
    t.clock.advance(5 * 60_000);
    await t.signUp({ name: "Someone else", email: "ann@example.org" });
    check("signing up again within the hour sends nothing more", t.sendEmail.sent.length === 1 && t.mintCode.calls.length === 1);
    check("...and doesn't change the name", t.store.signups.get("ann@example.org").name === "Ann");
    t.clock.advance(HOUR);
    await t.signUp({ name: "Ann", email: "ANN@example.org" });
    check("after an hour, signing up again re-sends the same code", t.sendEmail.sent.length === 2 && t.mintCode.calls.length === 1 && t.sendEmail.sent[1].text.includes("LCW-TEST000000000001"));
    await t.signUp({ name: "Ann", email: "ann@example.org" });
    check("...and only once an hour", t.sendEmail.sent.length === 2);

    await t.signUp(person(2));
    await t.signUp(person(2));
    check("a queued person signing up again is still queued once, with nothing sent", t.store.signups.get("p2@example.org").status === "queued" && t.sendEmail.sent.length === 2);
}

// --- One code per email, even after it expires (a new one would allow a second wallet)
{
    const t = setup();
    t.mintCode.expiresAt = "2026-12-20T00:00:00.000Z";
    await t.signUp(person(1));
    t.clock.set("2026-12-21T00:00:00.000Z");
    await t.signUp(person(1));
    check("after the code expires, signing up again sends nothing (the expired code is no use) and makes no new code",
        t.mintCode.calls.length === 1 && t.sendEmail.sent.length === 1 && t.log.lines.some((l) => l.startsWith("warn") && l.includes("has expired")) && t.store.signups.get("p1@example.org").resends === undefined);
}
{
    // A code made on a try that never finished, which expired before the invite went
    const t = setup({ autoInviteLimit: 1 });
    t.mintCode.expiresAt = "2026-12-20T00:00:00.000Z";
    t.sendEmail.fail = true;
    await t.signUp(person(1));
    t.sendEmail.fail = false;
    t.mintCode.expiresAt = "2027-04-01T00:00:00.000Z";
    t.clock.set("2026-12-21T00:00:00.000Z");
    await t.service.inviteNext({ count: 1 });
    const row = t.store.signups.get("p1@example.org");
    check("an invite whose saved code expired before it went makes a new code and sends that", t.mintCode.calls.length === 2 && row.status === "invited" && row.code === "LCW-TEST000000000002" && t.sendEmail.sent[0].text.includes(row.code));
}

// --- The limit per IP address per hour
{
    const t = setup({ ipHourlyLimit: 2 });
    const a = await t.signUp(person(1), "203.0.113.9");
    const b = await t.signUp(person(2), "203.0.113.9");
    const c = await t.signUp(person(3), "203.0.113.9");
    check("2 sign-ups from one address are accepted", a.status === 202 && b.status === 202);
    check("the 3rd in the same hour -> 429, marked as the per-network limit", c.status === 429 && /Too many sign-ups/.test(c.body.error) && c.body.reason === "ip-hourly-limit" && !t.store.signups.has("p3@example.org"));
    const other = await t.signUp(person(4), "198.51.100.7");
    check("another address is still accepted", other.status === 202);
    t.clock.advance(HOUR);
    const later = await t.signUp(person(3), "203.0.113.9");
    check("the next hour, the first address is accepted again", later.status === 202 && t.store.signups.has("p3@example.org"));
    check("the address isn't kept, only a hash of it", [...t.store.counters.keys()].every((k) => !k.includes("203.0.113.9")));
}

// --- The daily email cap
{
    const t = setup({ autoInviteLimit: 10, dailyEmailCap: 2 });
    for (let i = 1; i <= 3; i++) await t.signUp(person(i));
    check("emails stop at the cap", t.sendEmail.sent.length === 2);
    check("the person over the cap is queued, with no code made", t.store.signups.get("p3@example.org").status === "queued" && t.mintCode.calls.length === 2);
    check("...and keeps their place among the first N", t.store.counters.get("auto-invites") === 3 && t.store.signups.get("p3@example.org").autoInvite === 1);
    check("reaching the cap logs the alert line", t.log.lines.some((l) => l.startsWith("error DAILY_EMAIL_CAP_REACHED")));
    t.clock.set("2026-12-16T00:00:01.000Z");
    await t.signUp(person(4));
    check("the next day (UTC), invites go out again", t.store.signups.get("p4@example.org").status === "invited");
    await t.signUp(person(3));
    check("the person who hit the cap, signing up again, gets the invite they were owed", t.store.signups.get("p3@example.org").status === "invited" && t.store.counters.get("auto-invites") === 4);
}

// --- When making the code or sending the email fails
for (const what of ["mintCode", "sendEmail"]) {
    const t = setup();
    t[what].fail = true;
    const answer = await t.signUp(person(1));
    check(`${what} failing: the form still gets 202`, answer.status === 202);
    check(`${what} failing: the person goes back in the queue`, t.store.signups.get("p1@example.org").status === "queued");
    check(`${what} failing: today's email is given back; they keep their first-N place`, t.store.counters.get("auto-invites") === 1 && t.store.counters.get("emails#2026-12-15") === 0 && t.store.signups.get("p1@example.org").autoInvite === 1);
    check(`${what} failing: INVITE_FAILED is logged, for the alarm`, t.log.lines.some((l) => l.startsWith("error INVITE_FAILED")));
    t[what].fail = false;
    const later = await t.service.inviteNext({ count: 5 });
    check(`${what} failing: the next "invite the next N" invites them`, later.invited.join() === "p1@example.org" && t.store.signups.get("p1@example.org").status === "invited");
}

// --- The invite went but recording it failed
{
    const t = setup();
    const markInvited = t.store.markInvited;
    t.store.markInvited = async () => { throw new Error("table unavailable"); };
    const answer = await t.signUp(person(1));
    check("recording failing after the email went: still 202, logged, and the row is left \"inviting\"",
        answer.status === 202 && t.sendEmail.sent.length === 1 && t.store.signups.get("p1@example.org").status === "inviting" && t.log.lines.some((l) => l.includes("sent but not recorded")));
    t.store.markInvited = markInvited;
    const soon = await t.service.inviteNext({ count: 5 });
    check("...right after, \"invite the next N\" leaves it alone", soon.invited.length === 0 && t.sendEmail.sent.length === 1);
    t.clock.advance(16 * 60_000);
    const later = await t.service.inviteNext({ count: 5 });
    check("...15 minutes later, it's finished, with the same code (no second one made)",
        later.invited.join() === "p1@example.org" && t.mintCode.calls.length === 1 && t.sendEmail.sent[1].text.includes("LCW-TEST000000000001") && t.store.signups.get("p1@example.org").status === "invited");
}

// --- A sign-up stuck halfway (the function timed out, or putting it back failed) isn't lost
{
    const t = setup();
    t.sendEmail.fail = true;
    t.store.release = async () => { throw new Error("table unavailable"); };
    const answer = await t.signUp(person(1));
    check("putting it back failing: still 202, logged, and left \"inviting\" with its code kept",
        answer.status === 202 && t.store.signups.get("p1@example.org").status === "inviting" && t.store.signups.get("p1@example.org").code === "LCW-TEST000000000001" && t.log.lines.some((l) => l.includes("couldn't put a sign-up back")));
    t.sendEmail.fail = false;
    t.clock.advance(5 * 60_000);
    await t.signUp(person(1));
    check("signing up again within 15 minutes leaves it alone", t.sendEmail.sent.length === 0);
    t.clock.advance(11 * 60_000);
    await t.signUp(person(1));
    check("signing up again after 15 minutes finishes the invite, with the code already made",
        t.sendEmail.sent.length === 1 && t.mintCode.calls.length === 1 && t.sendEmail.sent[0].text.includes("LCW-TEST000000000001") && t.store.signups.get("p1@example.org").status === "invited");
}
{
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    await t.signUp(person(2));
    await t.store.claim("p1@example.org", new Date(t.clock().getTime() - 20 * 60_000).toISOString(), "");   // stuck since 20 minutes ago
    const dry = await t.service.inviteNext({ count: 5, dryRun: true });
    check("\"invite the next N\" lists a stuck sign-up in its place in the queue", dry.wouldInvite.map((p) => p.email).join() === "p1@example.org,p2@example.org");
}

// --- When sending fails after the code was made, trying again reuses that code
{
    const t = setup();
    t.sendEmail.fail = true;
    await t.signUp(person(1));
    t.sendEmail.fail = false;
    await t.service.inviteNext({ count: 1 });
    check("the retry sends the code made the first time, and makes no second one", t.mintCode.calls.length === 1 && t.sendEmail.sent[0].text.includes("LCW-TEST000000000001"));
}

// --- Invite the next N
{
    const t = setup({ autoInviteLimit: 0, maxBatch: 50 });
    for (let i = 1; i <= 6; i++) await t.signUp(person(i));
    check("with the first-N limit at 0, everyone waits", t.sendEmail.sent.length === 0);
    for (const count of [0, -1, 51, 2.5, "3", undefined]) {
        const answer = await t.service.inviteNext({ count });
        check(`count ${JSON.stringify(count)} is refused`, typeof answer.error === "string" && t.sendEmail.sent.length === 0);
    }
    for (const dryRun of ["true", "false", 1, null]) {
        const answer = await t.service.inviteNext({ count: 2, dryRun });
        check(`dryRun ${JSON.stringify(dryRun)} is refused, not run for real`, typeof answer.error === "string" && t.sendEmail.sent.length === 0 && t.store.signups.get("p1@example.org").status === "queued");
    }
    const dry = await t.service.inviteNext({ count: 2, dryRun: true });
    check("a dry run lists the next 2, oldest first", dry.dryRun === true && dry.wouldInvite.map((p) => p.email).join() === "p1@example.org,p2@example.org");
    check("...with name and sign-up time, and sends nothing", dry.wouldInvite[0].name === "Person 1" && Boolean(dry.wouldInvite[0].signedUpAt) && t.sendEmail.sent.length === 0 && t.store.signups.get("p1@example.org").status === "queued");
    const first = await t.service.inviteNext({ count: 2 });
    check("inviting 2 invites the 2 oldest", first.invited.join() === "p1@example.org,p2@example.org" && t.sendEmail.sent.length === 2);
    const rest = await t.service.inviteNext({ count: 10 });
    check("asking for more than are waiting invites everyone left, in order", rest.invited.join() === "p3@example.org,p4@example.org,p5@example.org,p6@example.org");
    const none = await t.service.inviteNext({ count: 3 });
    check("with nobody waiting, nothing happens", none.invited.length === 0 && t.sendEmail.sent.length === 6);
    check("invites from the admin console don't count toward the first N", (t.store.counters.get("auto-invites") ?? 0) === 0);
}
{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 3; i++) await t.signUp(person(i));
    let left = 61_000;   // the run reads it once for its lock, then before each invite and each step
    const answer = await t.service.inviteNext({ count: 3, timeLeft: () => (left -= 6_000) });
    check("when time runs short, it stops early, says so, and the rest stay queued",
        answer.stoppedEarly === true && answer.invited.length === 1 && t.store.signups.get("p3@example.org").status === "queued");
}
{
    const t = setup({ autoInviteLimit: 0, dailyEmailCap: 2 });
    for (let i = 1; i <= 4; i++) await t.signUp(person(i));
    const answer = await t.service.inviteNext({ count: 4 });
    check("at the daily cap, inviting stops and says so", answer.capReached === true && answer.invited.length === 2);
    check("...and the rest stay queued, in order", t.store.signups.get("p3@example.org").status === "queued" && t.store.signups.get("p4@example.org").status === "queued");
}
{
    // A run and a sign-up's own invite at once: the run finds the row already claimed
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) await t.signUp(person(i));
    const listed = await t.store.listQueued(2);
    t.store.listQueued = async () => listed;   // the run sees both rows, as the queue's index can lag
    const [answer] = await Promise.all([t.service.inviteNext({ count: 2 }), t.service.inviteOne("p1@example.org")]);
    check("a run and a sign-up's invite at once invite each person once", t.sendEmail.sent.length === 2 && answer.invited.join() === "p2@example.org" && answer.skipped.join() === "p1@example.org", answer);
}

// --- One run of "invite the next N" at a time, and what it keeps (lcw-welcome#15)
{
    // Two admins start "invite the next 2" at once: one runs, the other is refused
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 5; i++) await t.signUp(person(i));
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 2, startedBy: "a@dcc.example" }), t.service.inviteNext({ count: 2, startedBy: "b@dcc.example" })]);
    const refused = [a, b].filter((r) => r.error === "a run is already going");
    check("two runs at once: one is refused with \"a run is already going\"", refused.length === 1, { a, b });
    check("...so 2 people are invited in all, not 4", t.sendEmail.sent.length === 2 && [a, b].flatMap((r) => r.invited ?? []).join() === "p1@example.org,p2@example.org");
    check("...and the refused one changed nothing on the run's row: it's the first run's", t.store.run.startedBy === "a@dcc.example" && t.store.run.runId === a.runId);
}
{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 3; i++) await t.signUp(person(i));
    check("before any run, there's no run row", (await t.store.getRun()) === null);
    const startedAt = t.clock().toISOString();
    const answer = await t.service.inviteNext({ count: 2, startedBy: "  admin@dcc.example " });
    const run = await t.store.getRun();
    check("a run's answer carries its runId", typeof answer.runId === "string" && answer.runId.length > 10);
    check("the run is kept: runId, when it started and finished, who started it (trimmed), and the count", run.runId === answer.runId && run.startedAt === startedAt && run.finishedAt === startedAt && run.startedBy === "admin@dcc.example" && run.count === 2, run);
    check("...with its answer, as counts: no addresses kept", JSON.stringify(run.result) === JSON.stringify(kept(answer)) && answer.invited.length === 2 && !JSON.stringify(run.result).includes("@"), run.result);
    check("...and its lock freed", !("lockedUntil" in run));
    t.clock.advance(60_000);
    const next = await t.service.inviteNext({ count: 2 });
    const second = await t.store.getRun();
    check("the next run starts once the last has finished, and replaces the row", next.invited.join() === "p3@example.org" && second.runId === next.runId && second.result.invited === 1);
    check("...without the last run's startedBy, as this one gave none", !("startedBy" in second));
}
{
    // While a run holds the lock (one going in another function, say)
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) await t.signUp(person(i));
    const now = t.clock().getTime();
    t.store.run = { key: "invite-run", runId: "other", startedAt: new Date(now - 60_000).toISOString(), count: 5, lockedUntil: new Date(now + 60_000).toISOString() };
    const answer = await t.service.inviteNext({ count: 2, startedBy: "admin@dcc.example" });
    check("while another run holds the lock: \"a run is already going\", and nobody is invited", answer.error === "a run is already going" && t.sendEmail.sent.length === 0 && t.store.signups.get("p1@example.org").status === "queued");
    check("...the other run's row is untouched", t.store.run.runId === "other" && !t.store.run.startedBy);
    check("...and it's logged, without the address", t.log.lines.some((l) => l.includes("didn't start: another run is going")) && !t.log.lines.some((l) => l.includes("admin@dcc.example")));
    const dry = await t.service.inviteNext({ count: 2, dryRun: true });
    check("a dry run still answers while a run is going, and doesn't touch the row", dry.wouldInvite.length === 2 && t.store.run.runId === "other");
    // A run cut off (by the function's timeout) never freed its lock; it holds until lockedUntil, then lapses
    t.clock.set(new Date(Date.parse(t.store.run.lockedUntil) - 1).toISOString());
    check("just before lockedUntil, it still holds", (await t.service.inviteNext({ count: 1 })).error === "a run is already going");
    t.clock.advance(1);
    const after = await t.service.inviteNext({ count: 1 });
    check("at lockedUntil (no longer later than now, as the README says), a new run starts", after.invited?.join() === "p1@example.org", after);
}
{
    // How long the lock is held: the time the function has left (at most 15 minutes) and a minute more
    const lockFor = async (timeLeft) => {
        const t = setup({ autoInviteLimit: 0 });
        let held;
        const real = t.store.startRun;
        t.store.startRun = async (run) => { held = Date.parse(run.lockedUntil) - Date.parse(run.startedAt); return real(run); };
        await t.service.inviteNext({ count: 1, ...(timeLeft !== undefined && { timeLeft: () => timeLeft }) });
        return held / 60_000;
    };
    check("the lock holds 16 minutes with 15 left, 6 with 5 left, and 16 with no limit known", (await lockFor(900_000)) === 16 && (await lockFor(300_000)) === 6 && (await lockFor()) === 16);
}
{
    // ifLastRun: the admin console sends the runId of the last run it saw (null if none),
    // so a start held back by Lambda until another run has finished can't run after it
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 6; i++) await t.signUp(person(i));
    const seen = (await t.store.getRun())?.runId ?? null;   // both admins' consoles read the row: no run yet
    const first = await t.service.inviteNext({ count: 2, startedBy: "a@dcc.example", ifLastRun: seen });
    t.clock.advance(5_000);
    const held = await t.service.inviteNext({ count: 2, startedBy: "b@dcc.example", ifLastRun: seen });
    check("ifLastRun null, with no run yet: it runs", first.invited.join() === "p1@example.org,p2@example.org");
    check("a second start that saw the same (no run), arriving after the first finished: refused, nobody invited", held.error?.startsWith("another run has started since you last looked") && t.sendEmail.sent.length === 2, held);
    check("...and the row is still the first run's", t.store.run.runId === first.runId && t.store.run.startedBy === "a@dcc.example");
    const third = await t.service.inviteNext({ count: 2, ifLastRun: first.runId });
    check("ifLastRun naming the last run: it runs", third.invited.join() === "p3@example.org,p4@example.org");
    const stale = await t.service.inviteNext({ count: 2, ifLastRun: first.runId });
    check("ifLastRun naming an older run: refused", stale.error?.startsWith("another run has started") && t.sendEmail.sent.length === 4);
    const neither = await t.raw.inviteNext({ count: 2 });
    check("neither ifLastRun nor fromTerminal: refused, nobody invited, the row untouched", neither.error?.startsWith("send ifLastRun") && t.sendEmail.sent.length === 4 && t.store.run.runId === third.runId, neither);
    check("...though a dry run needs neither", (await t.raw.inviteNext({ count: 2, dryRun: true })).wouldInvite.length === 2);
    check("...and a dry run ignores the fields only a run uses, even odd ones", (await t.raw.inviteNext({ count: 2, dryRun: true, startedBy: null, fromTerminal: true, ifLastRun: null, runId: "a b" })).wouldInvite?.length === 2);
    const noCheck = await t.service.inviteNext({ count: 2, fromTerminal: true });
    check("fromTerminal: true: runs with no ifLastRun check", noCheck.invited.join() === "p5@example.org,p6@example.org");
}
{
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const bad = [
        ["startedBy", 42], ["startedBy", ""], ["startedBy", "   "], ["startedBy", null], ["startedBy", "x".repeat(255)],
        ["startedBy", "Jane"], ["startedBy", "us-east-1:1234-abcd"], ["startedBy", "two words@dcc.example"], ["startedBy", "a@b@c"],
        ["ifLastRun", 7], ["ifLastRun", ""], ["ifLastRun", {}], ["ifLastRun", "x".repeat(101)],
        ["fromTerminal", false], ["fromTerminal", "true"], ["fromTerminal", 1],
        ["fromTerminal", true, { ifLastRun: null }],
        ["runId", ""], ["runId", 5], ["runId", "has space"], ["runId", "x".repeat(101)], ["runId", "a/b"]
    ];
    for (const [field, value, also = {}] of bad) {
        const answer = await t.service.inviteNext({ count: 1, [field]: value, ...also });
        const label = `${field} ${JSON.stringify(value).slice(0, 20)}${Object.keys(also).length ? " with " + JSON.stringify(also) : ""}`;
        check(`${label} is refused: nothing invited, no run recorded`, typeof answer.error === "string" && (answer.error.startsWith(field) || answer.error.includes("not both")) && t.sendEmail.sent.length === 0 && t.store.run === null, answer);
    }
    check("startedBy is only a label: any address is taken, even one the sign-up form wouldn't", (await t.raw.inviteNext({ count: 1, fromTerminal: true, startedBy: "jos\u00e9@dcc.example" })).invited !== undefined);
    await t.signUp(person(2));
    check("a long but valid startedBy (254, and spaces around it) is taken", (await t.service.inviteNext({ count: 1, startedBy: ` ${"x".repeat(242)}@example.org ` })).invited?.length === 1);
}
{
    // The caller's own runId: the row holds it, so the console can tell its run from another's
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 3; i++) await t.signUp(person(i));
    const mine = await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "console-run-1" });
    check("a given runId is the run's: in its answer and on the row", mine.runId === "console-run-1" && t.store.run.runId === "console-run-1" && t.store.run.result.runId === "console-run-1");
    // Lambda delivers the same event twice (at-least-once): the repeat is refused, even from a terminal
    t.clock.advance(60_000);
    const repeat = await t.service.inviteNext({ count: 1, ifLastRun: "console-run-1", runId: "console-run-1" });
    const repeatTerminal = await t.service.inviteNext({ count: 1, fromTerminal: true, runId: "console-run-1" });
    check("the same start delivered again: \"this run has already been started\", nobody more invited", repeat.error === "this run has already been started" && repeatTerminal.error === "this run has already been started" && t.sendEmail.sent.length === 1, { repeat, repeatTerminal });
    // Two consoles that saw the same run: each waits for its own runId, so the refused one knows
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 1, ifLastRun: "console-run-1", runId: "a" }), t.service.inviteNext({ count: 1, ifLastRun: "console-run-1", runId: "b" })]);
    check("two consoles at once: the row holds only the runId of the one that went", [a, b].filter((r) => r.invited).length === 1 && t.store.run.runId === [a, b].find((r) => r.invited).runId);
}
{
    // A retry of recording a run's answer finds the row is another run's: the earlier try probably landed
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const real = t.store.finishRun;
    let calls = 0;
    t.store.finishRun = async (...args) => { if (++calls === 1) { await real(...args); throw new Error("injected: the answer was lost"); } return false; };
    await t.service.inviteNext({ count: 1 });
    check("a retry that finds the answer already recorded (by its own earlier try) warns, and doesn't alert", calls === 2 && !t.log.lines.some((l) => l.includes("INVITE_FAILED")) && t.log.lines.some((l) => l.startsWith("warn") && l.includes("recorded by an earlier try")));
}
{
    // The first try doesn't land, and the lock is freed by hand before the retry: that's alerted, not taken as recorded
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    let calls = 0;
    t.store.finishRun = async () => { if (++calls === 1) { delete t.store.run.lockedUntil; throw new Error("injected: finishRun timed out"); } return false; };
    await t.service.inviteNext({ count: 1 });
    check("a retry that finds the lock freed meanwhile (no answer recorded): alerts that the lock had been freed", calls === 2 && t.log.lines.some((l) => (l.startsWith("error INVITE_FAILED: a run (runId ") && l.includes(") finished, but its lock had been freed"))));
}
{
    // A run that fails partway (reading the queue) still frees its lock and records why
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.listQueued = async () => { throw new Error("injected: the queue couldn't be read, for p9@example.org"); };
    let threw = null;
    try { await t.service.inviteNext({ count: 1 }); } catch (error) { threw = error.message; }
    check("a run whose queue can't be read throws (so the function fails and alarms)", threw?.includes("couldn't be read"));
    check("...frees its lock, and records the error, with any address taken out", !t.store.run.lockedUntil && t.store.run.result.error.includes("couldn't be read") && !JSON.stringify(t.store.run).includes("p9@"), t.store.run);
}
{
    // Recording a run's answer is tried 3 times
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const real = t.store.finishRun;
    let calls = 0;
    t.store.finishRun = async (...args) => { if (++calls < 3) throw new Error("injected: finishRun failed"); return real(...args); };
    const answer = await t.service.inviteNext({ count: 1 });
    check("recording a run's answer that fails twice lands on the 3rd try", calls === 3 && t.store.run.result?.invited === 1 && !t.store.run.lockedUntil && answer.invited.length === 1);
    await t.signUp(person(2));
    calls = -10;
    const again = await t.service.inviteNext({ count: 1 });
    check("failing all 3 times: the run still answers, and the team is alerted that it shows as going until lockedUntil",
        again.invited?.length === 1 && t.store.run.lockedUntil && t.log.lines.some((l) => l.startsWith("error INVITE_FAILED: a run's answer wasn't recorded") && l.includes(t.store.run.lockedUntil)));
}
{
    // Taking the lock fails: nothing is invited, and if the lock was taken even so, it's freed
    for (const landed of [false, true]) {
        const t = setup({ autoInviteLimit: 0 });
        await t.signUp(person(1));
        const real = t.store.startRun;
        t.store.startRun = async (run) => { if (landed) await real(run); throw new Error("injected: startRun's answer was lost"); };
        let threw = null;
        try { await t.service.inviteNext({ count: 1 }); } catch (error) { threw = error.message; }
        check(`taking the lock fails (${landed ? "but it landed" : "it didn't land"}): throws, nobody invited, and no lock left held`,
            threw?.includes("startRun") && t.sendEmail.sent.length === 0 && !t.store.run?.lockedUntil, t.store.run);
    }
}

{
    // Which refusal: without ifLastRun only the lock refuses, whatever the row says by the time it's read
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.startRun = async () => false;   // refused, then the run finishes before the row is read
    t.store.getRun = async () => ({ runId: "other", finishedAt: "x" });
    check("no ifLastRun, refused: \"a run is already going\", even if that run has just finished", (await t.service.inviteNext({ count: 1 })).error === "a run is already going");
    check("with ifLastRun, refused, and no run going: \"another run has started since\"", (await t.service.inviteNext({ count: 1, ifLastRun: "older" })).error?.startsWith("another run has started since"));
    t.store.getRun = async () => ({ runId: "seen", finishedAt: "x" });
    check("refused, then the run the caller saw (ifLastRun) finished before the row was read: \"a run is already going\"", (await t.service.inviteNext({ count: 1, ifLastRun: "seen" })).error === "a run is already going");
    t.store.getRun = async () => { throw new Error("injected"); };
    check("no ifLastRun, and the row can't be read: still \"a run is already going\"", (await t.service.inviteNext({ count: 1 })).error === "a run is already going");
    check("with ifLastRun, and the row can't be read: \"a run is already going\"", (await t.service.inviteNext({ count: 1, ifLastRun: "older" })).error === "a run is already going");
}
{
    // Taking the lock fails, and freeing it doesn't land: the team is told how to check, with the runId
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.startRun = async () => { throw new Error("injected: startRun failed"); };
    t.store.finishRun = async () => { throw new Error("injected: finishRun failed"); };
    try { await t.service.inviteNext({ count: 1, runId: "run-x" }); } catch { /* expected */ }
    t.store.finishRun = async () => false;
    try { await t.service.inviteNext({ count: 1, runId: "run-y" }); } catch { /* expected */ }
    check("taking the lock fails and freeing it doesn't land (throws, or finds nothing to free): INVITE_FAILED names the runId and until when",
        ["run-x", "run-y"].every((id) => t.log.lines.some((l) => l.startsWith(`error INVITE_FAILED: a run couldn't start (runId ${id}). If its lock was taken even so, no run can start until 2026-12-15T15:16`))), t.log.lines);
}
{
    // A repeat of the same start (same runId), whose start throws, can't record over the run that went
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const first = await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "console-run" });
    const realStart = t.store.startRun;
    t.store.startRun = async (run) => { await realStart(run); throw new Error("injected: startRun timed out"); };
    try { await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "console-run" }); } catch { /* expected */ }
    check("a repeated start that throws leaves the run that went, and its answer, alone", t.store.run.runId === "console-run" && t.store.run.result.invited === 1 && first.invited.join() === "p1@example.org", t.store.run);
}
{
    // A lock freed by hand while its run was going: the run's answer isn't recorded over what came after
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) await t.signUp(person(i));
    const realList = t.store.listQueued;
    t.store.listQueued = async (...args) => { delete t.store.run.lockedUntil; return realList(...args); };   // freed by hand meanwhile
    await t.service.inviteNext({ count: 1, fromTerminal: true });
    check("a run whose lock was freed by hand meanwhile: its answer isn't recorded, and the alert says so",
        t.store.run.result === undefined && t.log.lines.some((l) => (l.startsWith("error INVITE_FAILED: a run (runId ") && l.includes(") finished, but its lock had been freed"))));
}
{
    // ifLastRun names a run, but there's been none
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    check("ifLastRun naming a run when there's been none: says so", (await t.service.inviteNext({ count: 1, ifLastRun: "old-id" })).error?.startsWith("ifLastRun names a run, but there's been none"));
}
{
    // The first try at recording the answer doesn't land, and the lock is freed by hand (RUNBOOK.md) before the
    // retry, even by a command that leaves startToken: that's alerted, not taken as this run's answer recorded
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const real = t.store.finishRun;
    let calls = 0;
    t.store.finishRun = async (...args) => {
        if (++calls === 1) {
            Object.assign(t.store.run, { finishedAt: "2026-12-15T15:00:30.000Z", result: { error: "freed by hand" } });
            delete t.store.run.lockedUntil;
            throw new Error("injected: finishRun timed out");
        }
        return real(...args);
    };
    await t.service.inviteNext({ count: 1 });
    check("a lock freed by hand between tries at recording the answer: alerted, not warned as recorded",
        calls === 2 && t.log.lines.some((l) => l.startsWith("error INVITE_FAILED: a run (runId ") && l.includes("lock had been freed")) && !t.log.lines.some((l) => l.includes("recorded by an earlier try")), t.log.lines);
}

// --- Console starts' records (invite-run#<runId>), so the console can find its run after a newer one replaces the row
{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 4; i++) await t.signUp(person(i));
    // The record is kept before the lock is freed, so it's there by the time a newer run can replace the row
    const realFinish = t.store.finishRun;
    let recordWhenFreed;
    t.store.finishRun = async (...args) => { recordWhenFreed = await t.store.getRunRecord("c1"); return realFinish(...args); };
    const c1 = await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "c1", startedBy: " a@dcc.example " });
    t.store.finishRun = realFinish;
    const r1 = t.store.records.get("c1");
    check("a console run's record: its answer, startedAt, startedBy (trimmed), count, finishedAt, kept 7 days",
        JSON.stringify(r1.result) === JSON.stringify(kept(c1)) && !JSON.stringify(r1).includes("@example.org") && r1.startedAt === t.store.run.startedAt && r1.startedBy === "a@dcc.example" && r1.count === 1 && r1.finishedAt &&
        r1.removeAt === Math.floor(Date.parse(r1.finishedAt) / 1000) + 7 * 86_400, r1);
    check("...kept before the lock was freed", recordWhenFreed?.result?.invited === 1);
    const refused = await t.service.inviteNext({ count: 1, ifLastRun: "not-c1", runId: "c2" });
    check("a refused console start's record says why", t.store.records.get("c2")?.refused === refused.error && refused.error.startsWith("another run has started since"), t.store.records.get("c2"));
    await t.service.inviteNext({ count: 1, ifLastRun: "c1", runId: "c1" });
    check("a repeat of a start that went leaves its record alone", t.store.records.get("c1").result?.invited === 1 && !t.store.records.get("c1").refused);
    await t.service.inviteNext({ count: 1, fromTerminal: true });
    check("a start that sent no runId (the terminal's) keeps no record", t.store.records.size === 2);
    t.store.listQueued = async () => { throw new Error("injected: the queue couldn't be read"); };
    try { await t.service.inviteNext({ count: 1, ifLastRun: t.store.run.runId, runId: "c3" }); } catch { /* expected */ }
    check("a console run that throws records why", t.store.records.get("c3")?.result?.error?.startsWith("the run stopped"), t.store.records.get("c3"));
}
{
    // Keeping a finished run's record is tried 3 times; if all fail, the team is told the console may say it didn't start
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) await t.signUp(person(i));
    const real = t.store.recordRunFinished;
    let calls = 0;
    t.store.recordRunFinished = async (...args) => { if (++calls < 3) throw new Error("injected: record failed"); return real(...args); };
    const first = await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "r1" });
    check("a run's record that fails twice lands on the 3rd try, and the lock is still freed", calls === 3 && t.store.records.get("r1")?.result?.invited === 1 && !t.store.run.lockedUntil && first.invited.length === 1);
    calls = -10;
    const second = await t.service.inviteNext({ count: 1, ifLastRun: "r1", runId: "r2" });
    check("failing all 3 times: the run still answers, frees its lock, and the team is alerted, with the runId",
        second.invited?.length === 1 && !t.store.run.lockedUntil && t.store.run.result?.invited === 1 &&
        t.log.lines.some((l) => l.startsWith("error INVITE_FAILED: a run (runId r2) finished, but its record wasn't kept")), t.log.lines);
}
{
    // A repeat of a console start (Lambda delivered it twice) while its run is still going: no "refused" record,
    // or the console would show a run that's going as not started
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.run = { key: "invite-run", runId: "c-going", startToken: "t", startedAt: "2026-12-15T14:59:00.000Z", count: 1, lockedUntil: "2026-12-15T15:15:00.000Z" };
    const repeat = await t.service.inviteNext({ count: 1, ifLastRun: "older", runId: "c-going" });
    check("a repeat while its run is going: refused as a repeat, and no record kept", repeat.error === "this run has already been started" && !t.store.records.has("c-going"), { repeat, record: t.store.records.get("c-going") });
    // Refused, and the row can't be read: why (or whether it's a repeat) can't be told, so no record either
    t.store.getRun = async () => { throw new Error("injected"); };
    const unread = await t.service.inviteNext({ count: 1, ifLastRun: "older", runId: "c-unread" });
    check("refused, and the row can't be read: no record kept (the console says it didn't start)", unread.error && !t.store.records.has("c-unread"));
}
{
    // A retry at recording the answer is refused, and the row can't be read to see if an earlier try landed
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const real = t.store.finishRun;
    let calls = 0;
    t.store.finishRun = async (...args) => { if (++calls === 1) { await real(...args); throw new Error("injected: the answer was lost"); } return false; };
    t.store.getRun = async () => { throw new Error("injected: getRun failed"); };
    await t.service.inviteNext({ count: 1 });
    check("...and the row can't be read: alerted that it can't be told, not that the lock was freed",
        t.log.lines.some((l) => l.startsWith("error INVITE_FAILED: a run (runId ") && l.includes("can't be told whether its answer was recorded")) && !t.log.lines.some((l) => l.includes("lock had been freed")), t.log.lines);
}
{
    // Refused while the row still holds the run the caller saw, locked: not final, as a later copy of the
    // start (Lambda delivering it again) can run once that run is done. So no "refused" record.
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.run = { key: "invite-run", runId: "seen", startToken: "t", startedAt: "2026-12-15T14:59:00.000Z", count: 1, lockedUntil: "2026-12-15T15:00:30.000Z" };
    const first = await t.service.inviteNext({ count: 1, ifLastRun: "seen", runId: "c-early" });
    check("refused while the run it saw is still going: \"a run is already going\", and no record kept", first.error === "a run is already going" && !t.store.records.has("c-early"), t.store.records.get("c-early"));
    t.clock.advance(31_000);
    const again = await t.service.inviteNext({ count: 1, ifLastRun: "seen", runId: "c-early" });
    check("...a later copy of it then runs, and its record says so", again.invited?.length === 1 && t.store.records.get("c-early")?.finishedAt && !t.store.records.get("c-early").refused);
}
{
    // ifLastRun null, refused, and the row has gone by the time it's read (deleted by hand): not "send null"
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.startRun = async () => false;
    t.store.getRun = async () => null;
    const answer = await t.service.inviteNext({ count: 1, ifLastRun: null, runId: "c-null" });
    check("ifLastRun null, refused, and the row gone when read: \"a run is already going\", not \"send null\", and no record", answer.error === "a run is already going" && !t.store.records.has("c-null"), answer);
}
{
    // Keeping a refusal's record fails: only a warning (the console then says it didn't start, which is true)
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.store.recordRunRefused = async () => { throw new Error("injected: record failed"); };
    const answer = await t.service.inviteNext({ count: 1, ifLastRun: "old-id", runId: "r9" });
    check("a refusal whose record fails: the same answer, a warning, no alert",
        answer.error?.startsWith("ifLastRun names a run") && t.log.lines.some((l) => l.startsWith("warn") && l.includes("record wasn't kept")) && !t.log.lines.some((l) => l.includes("INVITE_FAILED")), t.log.lines);
}

// --- One of the first N whose invite failed isn't overtaken by later sign-ups
{
    const t = setup({ autoInviteLimit: 2 });
    t.mintCode.fail = true;
    await t.signUp(person(1));
    t.mintCode.fail = false;
    await t.signUp(person(2));
    await t.signUp(person(3));
    check("a failed first-N invite keeps the place: the 2nd is invited, the 3rd queued", t.store.signups.get("p2@example.org").status === "invited" && t.store.signups.get("p3@example.org").status === "queued" && !t.store.signups.get("p3@example.org").autoInvite);
    check("...and the 1st is first in the queue", (await t.service.inviteNext({ count: 1, dryRun: true })).wouldInvite[0].email === "p1@example.org");
    await t.signUp(person(3));
    check("the 3rd signing up again isn't invited (not one of the first N)", t.store.signups.get("p3@example.org").status === "queued");
    await t.signUp(person(1));
    check("the 1st signing up again is invited", t.store.signups.get("p1@example.org").status === "invited" && t.sendEmail.sent.at(-1).to === "p1@example.org");
    check("...and the count stays at 2", t.store.counters.get("auto-invites") === 2);
}
{
    const t = setup({ autoInviteLimit: 2 });
    await t.signUp(person(1));
    await t.signUp(person(1));
    await t.signUp(person(1));
    check("signing up again doesn't take another first-N place", t.store.counters.get("auto-invites") === 1);
}

// --- Only a new sign-up takes a first-N place, so someone signing up again can't take one from a new person
{
    const t = setup({ autoInviteLimit: 2 });
    await t.signUp(person(1));
    const takes = [];
    const take = t.store.take;
    t.store.take = async (counter, ...rest) => { takes.push(counter); return take(counter, ...rest); };
    await t.signUp(person(1));
    t.clock.advance(2 * HOUR);
    await t.signUp(person(1));
    check("signing up again never touches the first-N count", !takes.includes("auto-invites"), takes);
}
{
    const t = setup({ autoInviteLimit: 2 });
    t.store.createSignup = async () => { throw new Error("throttled"); };
    let threw = false;
    try { await t.signUp(person(1)); } catch { threw = true; }
    check("if making the row fails, no first-N place is used", threw && !t.store.counters.has("auto-invites"));
}
{
    const t = setup({ autoInviteLimit: 2 });
    t.store.markAutoInvite = async () => { throw new Error("throttled"); };
    let threw = false;
    try { await t.signUp(person(1)); } catch { threw = true; }
    check("if recording the place fails, nothing is sent, and the place stays taken (the write may still land)", threw && t.store.counters.get("auto-invites") === 1 && t.sendEmail.sent.length === 0);
}
{
    const t = setup();
    const saveCode = t.store.saveCode;
    t.store.saveCode = async () => { throw new Error("ConditionalCheckFailed"); };
    await t.signUp(person(1));
    check("if keeping the code fails, the log names that step, and nothing is sent", t.log.lines.some((l) => l.includes("INVITE_FAILED for a sign-up (keeping the code on the row)")) && t.sendEmail.sent.length === 0);
    t.store.saveCode = saveCode;
}

// --- A re-send that doesn't go out doesn't block trying again
{
    const t = setup({ autoInviteLimit: 5, resendDailyCap: 1 });
    await t.signUp(person(1));
    await t.signUp(person(2));
    t.clock.set("2026-12-15T23:00:00.000Z");
    await t.signUp(person(1));                            // uses up today's re-sends (1)
    check("a re-send goes, and counts toward today's re-sends", t.sendEmail.sent.length === 3 && t.store.counters.get("resends#2026-12-15") === 1);
    check("...but not toward the invites' daily cap", t.store.counters.get("emails#2026-12-15") === 2);
    t.clock.set("2026-12-15T23:59:30.000Z");
    await t.signUp(person(2));
    check("a re-send past today's re-send cap sends nothing", t.sendEmail.sent.length === 3);
    check("...and puts the last-emailed time and re-send count back", t.store.signups.get("p2@example.org").lastEmailedAt === "2026-12-15T15:00:00.002Z" && t.store.signups.get("p2@example.org").resends === 0, t.store.signups.get("p2@example.org"));
    check("...and is logged, but doesn't alert the team", t.log.lines.some((l) => l.includes("re-sends are used up")) && !t.log.lines.some((l) => l.includes("DAILY_EMAIL_CAP_REACHED")));
    t.clock.set("2026-12-16T00:00:30.000Z");             // a minute later, a new day
    await t.signUp(person(2));
    check("a minute later, on a new day, the re-send goes", t.sendEmail.sent.length === 4 && t.sendEmail.sent[3].to === "p2@example.org");
    t.sendEmail.fail = true;
    t.clock.set("2026-12-16T02:00:00.000Z");
    t.store.counters.set("resends#2026-12-16", 0);
    await t.signUp(person(1));
    check("a re-send SES refuses: logged, today's re-send given back, last-emailed time and count put back",
        t.log.lines.some((l) => l.includes("INVITE_FAILED re-sending")) && t.store.counters.get("resends#2026-12-16") === 0 && t.store.signups.get("p1@example.org").lastEmailedAt === "2026-12-15T23:00:00.001Z" && t.store.signups.get("p1@example.org").resends === 1);
    t.sendEmail.fail = false;
    t.clock.advance(60_000);
    await t.signUp(person(1));
    check("...a minute later, trying again sends it", t.sendEmail.sent.at(-1).to === "p1@example.org" && t.sendEmail.sent.length === 5);
}

// --- Re-sends can't use up the invites' emails, and one address is re-sent at most maxResends times
{
    const t = setup({ autoInviteLimit: 1, dailyEmailCap: 2, maxResends: 3 });
    await t.signUp(person(1));
    for (let i = 0; i < 6; i++) { t.clock.advance(2 * HOUR); await t.signUp(person(1)); }
    check("one address is re-sent 3 times, then no more", t.sendEmail.sent.length === 4 && t.store.signups.get("p1@example.org").resends === 3);
    await t.signUp(person(2));
    const invited = await t.service.inviteNext({ count: 1 });
    check("...and the invites' daily cap still has room for the next invite", invited.invited.join() === "p2@example.org" && !invited.capReached);
}

// --- The email check: plain ASCII addresses only
{
    const t = setup();
    const bad = ["x<victim@example.org>", "a@b.c>", "\"a b\"@example.org", "a,b@example.org", "a;b@example.org", "(a)b@example.org", "jos\u00e9@example.org", "a@ex\u00e4mple.org", "a@example", "a@example.c",
        ".a@example.org", "a.@example.org", "a..b@example.org", "a@.example.org", "a@example..org", "a@-example.org", "a@example-.org"];
    const answers = [];
    for (const email of bad) answers.push(await t.signUp(person(1, { email })));
    check("addresses with < > \" , ; ( ), non-ASCII, no proper domain, or dots and hyphens where SES refuses them, are refused with 400", answers.every((a) => a.status === 400), bad.filter((_, i) => answers[i].status !== 400));
    check("...and nothing is stored or sent", t.store.signups.size === 0 && t.sendEmail.sent.length === 0);
    const good = ["a.b+tag@example.org", "o'brien@mail.example.co.uk", "A_B-C%d@Example-Mail.ORG", "o&neill@example.org", "user@example.xn--p1ai"];
    for (const email of good) await t.signUp(person(2, { email }));
    check("ordinary addresses, with + . ' _ - % &, and international domains in xn-- form, are accepted (and kept lowercase)", t.store.signups.size === good.length && t.store.signups.has("a_b-c%d@example-mail.org"));
}
{
    const t = setup({ autoInviteLimit: 1 });
    await t.signUp(person(1));
    t.sendEmail.fail = true;
    t.store.giveBack = async () => { throw new Error("throttled"); };
    t.clock.advance(2 * HOUR);
    const answer = await t.signUp(person(1));
    check("a failed re-send is undone even if giving back today's email fails, and the form still gets 202",
        answer.status === 202 && t.store.signups.get("p1@example.org").lastEmailedAt === "2026-12-15T15:00:00.001Z" && t.log.lines.some((l) => l.includes("Couldn't give back")));
}

// --- The same form sent several times at once takes one first-N place
{
    const t = setup({ autoInviteLimit: 3 });
    const answers = await Promise.allSettled([1, 2, 3].map(() => t.service.signUp(person(1), "10.0.0.1")));
    check("the same sign-up sent 3 times at once: one place, one code, one email; the others are asked to try again in a minute",
        answers[0].value?.status === 202 && answers.every((a) => [202, 503].includes(a.value?.status)) && t.store.counters.get("auto-invites") === 1 && t.mintCode.calls.length === 1 && t.sendEmail.sent.length === 1, answers.map((a) => a.value?.status ?? a.reason?.message));
}

// --- A sign-up cut short before its first-N place was decided gets it decided when they try again
{
    const t = setup({ autoInviteLimit: 3 });
    const markAutoInvite = t.store.markAutoInvite;
    t.store.markAutoInvite = async () => { throw new Error("throttled"); };
    let threw = false;
    try { await t.signUp(person(1)); } catch { threw = true; }
    t.store.markAutoInvite = markAutoInvite;
    check("cut short: the request fails, the row is there with no answer, and the place stays taken", threw && t.store.signups.get("p1@example.org").autoInvite === undefined && t.store.counters.get("auto-invites") === 1);
    t.clock.advance(10_000);
    const soon = await t.signUp(person(1));
    check("trying again within 30 seconds is asked to try again in a minute (its first request could still be running)", soon.status === 503 && t.store.signups.get("p1@example.org").autoInvite === undefined && t.sendEmail.sent.length === 0);
    const dry = await t.service.inviteNext({ count: 5, dryRun: true });
    check("...and \"invite the next N\" leaves it to that request for now", dry.wouldInvite.length === 0);
    t.clock.advance(30_000);
    await t.signUp(person(1));
    check("trying again after that gives them a first-N place and invites them (the first try's place is left unused)", t.store.signups.get("p1@example.org").autoInvite === 1 && t.store.signups.get("p1@example.org").status === "invited" && t.store.counters.get("auto-invites") === 2);
}
{
    const t = setup({ autoInviteLimit: 1 });
    await t.signUp(person(1));
    await t.signUp(person(2));
    check("someone after the first N has autoInvite 0 on their row", t.store.signups.get("p2@example.org").autoInvite === 0);
    t.clock.advance(2 * HOUR);
    await t.signUp(person(2));
    check("...and signing up again later doesn't decide it again", t.store.counters.get("auto-invites") === 1 && t.store.signups.get("p2@example.org").status === "queued");
}

// --- An invite that keeps failing is set aside, so it can't sit at the front of the queue
{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 3; i++) await t.signUp(person(i));
    t.sendEmail.fail = (m) => m.to === "p1@example.org";
    t.sendEmail.errorName = "BadRequestException";   // SES refusing the address
    await t.service.inviteNext({ count: 1 });
    await t.service.inviteNext({ count: 1 });
    check("after 2 failures, it's still queued, first, with 2 failures counted", t.store.signups.get("p1@example.org").status === "queued" && t.store.signups.get("p1@example.org").failures === 2);
    const third = await t.service.inviteNext({ count: 1 });
    check("the 3rd failure sets it aside as \"failed\", and says so in the log", third.failed.join() === "p1@example.org" && t.store.signups.get("p1@example.org").status === "failed" && t.log.lines.some((l) => l.includes("set aside as \"failed\"")));
    check("...and gives back today's emails each time", (t.store.counters.get("emails#2026-12-15") ?? 0) === 0);
    const dry = await t.service.inviteNext({ count: 3, dryRun: true });
    check("the queue no longer lists it", dry.wouldInvite.map((p) => p.email).join() === "p2@example.org,p3@example.org");
    await t.signUp(person(1));
    check("signing up again doesn't try it again", t.store.signups.get("p1@example.org").status === "failed");
    const rest = await t.service.inviteNext({ count: 3 });
    check("the others are invited", rest.invited.join() === "p2@example.org,p3@example.org");
}
{
    const t = setup({ autoInviteLimit: 0, dailyEmailCap: 0 });
    await t.signUp(person(1));
    for (let i = 0; i < 4; i++) await t.service.inviteNext({ count: 1 });
    check("the daily cap stopping an invite doesn't count as a failure", t.store.signups.get("p1@example.org").status === "queued" && t.store.signups.get("p1@example.org").failures === undefined);
}
{
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const saveCode = t.store.saveCode;
    t.store.saveCode = async () => { throw new Error("throttled"); };
    for (let i = 0; i < 4; i++) await t.service.inviteNext({ count: 1 });
    t.store.saveCode = saveCode;
    check("a table error doesn't count against the person either", t.store.signups.get("p1@example.org").status === "queued" && t.store.signups.get("p1@example.org").failures === undefined);
}
{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 5; i++) await t.signUp(person(i));
    t.mintCode.fail = true;
    const answer = await t.service.inviteNext({ count: 5 });
    check("3 failures in a row stop the run (lcw-back-end or SES is probably down), and it says so",
        answer.failed.length === 3 && answer.stoppedOnFailures === true && t.mintCode.calls.length === 3 && t.log.lines.some((l) => l.includes("3 invites failed in a row")));
    check("...and the rest aren't tried, so nothing is counted against them", [4, 5].every((i) => t.store.signups.get(`p${i}@example.org`).status === "queued" && t.store.signups.get(`p${i}@example.org`).failures === undefined));
    const three = await (async () => { const u = setup({ autoInviteLimit: 0 }); for (let i = 1; i <= 3; i++) await u.signUp(person(i)); u.mintCode.fail = true; return u.service.inviteNext({ count: 3 }); })();
    check("failing the last one isn't called stopping", three.failed.length === 3 && three.stoppedOnFailures === false);
}

{
    // An outage: none of these are the person's doing, so nobody is set aside
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.mintCode.fail = true;
    for (const status of [500, 503, 400, 422, 401, 403, 404, 409, 429, 408]) { t.mintCode.status = status; await t.service.inviteNext({ count: 1 }); }
    t.mintCode.fail = false;
    t.sendEmail.fail = true;
    for (const name of ["MessageRejected", "SendingPausedException", "TooManyRequestsException", "TimeoutError"]) { t.sendEmail.errorName = name; await t.service.inviteNext({ count: 1 }); }
    const row = t.store.signups.get("p1@example.org");
    check("no error from lcw-back-end (it answers 400 only to a broken request), and no outage, throttling or timeout, sets anyone aside", row.status === "queued" && row.failures === undefined, row);
}
{
    const t = setup({ autoInviteLimit: 1 });
    t.sendEmail.fail = true;
    t.sendEmail.errorName = "TimeoutError";
    await t.signUp(person(1));
    check("a send that timed out (SES may have sent it): back in the queue, but today's email stays counted", t.store.signups.get("p1@example.org").status === "queued" && t.store.counters.get("emails#2026-12-15") === 1 && t.log.lines.some((l) => l.includes("may have gone")));
    t.sendEmail.errorName = "MessageRejected";
    await t.service.inviteNext({ count: 1 });
    check("...while a send SES refused gives it back", t.store.counters.get("emails#2026-12-15") === 1);
}
{
    const t = setup({ autoInviteLimit: 2 });
    let left = 16_000;
    await t.service.signUp(person(1), "10.0.0.1", () => left);
    check("with under 17 seconds left, no code is made: back in the queue, no email counted, not counted against them, and the team is alerted to invite them",
        t.mintCode.calls.length === 0 && t.store.signups.get("p1@example.org").status === "queued" && t.store.signups.get("p1@example.org").failures === undefined && (t.store.counters.get("emails#2026-12-15") ?? 0) === 0 &&
        t.log.lines.some((l) => l.startsWith("error INVITE_FAILED") && l.includes("enough time left")));
    left = 18_000;
    await t.service.signUp(person(1), "10.0.0.1", () => left);
    check("...with enough, the first-N person signing up again is invited", t.store.signups.get("p1@example.org").status === "invited");
}

{
    const t = setup({ autoInviteLimit: 0 });
    for (let i = 1; i <= 5; i++) await t.signUp(person(i));
    t.sendEmail.fail = (m) => ["p1@example.org", "p2@example.org", "p3@example.org"].includes(m.to);
    t.sendEmail.errorName = "BadRequestException";
    const answer = await t.service.inviteNext({ count: 5 });
    check("3 refused addresses in a row stop the run too (SES refusing everyone means it's set up wrong)", answer.stoppedOnFailures === true && answer.failed.length === 3 && answer.invited.length === 0 && t.log.lines.some((l) => l.includes("set up wrong")));
    for (let i = 0; i < 2; i++) await t.service.inviteNext({ count: 5 });
    const after = await t.service.inviteNext({ count: 5 });
    check("...and once those are set aside, the run goes on to the others", after.invited.join() === "p4@example.org,p5@example.org");
}
{
    const t = setup({ autoInviteLimit: 1 });
    await t.signUp(person(1));
    t.clock.advance(2 * HOUR);
    t.sendEmail.fail = true;
    t.sendEmail.errorName = "TimeoutError";
    await t.signUp(person(1));
    const row = t.store.signups.get("p1@example.org");
    check("a re-send that timed out (SES may have sent it) stays counted, for the address and the day", row.resends === 1 && row.lastEmailedAt === t.clock().toISOString() && t.store.counters.get("resends#2026-12-15") === 1);
}
// What else may have gone: anything but a 4xx answer from SES or never connecting
const sendFailures = [
    ["a dropped connection", { errorName: "Error", status: null, code: "ECONNRESET" }, 1],
    ["a 5xx from SES", { errorName: "InternalFailure", status: 500 }, 1],
    ["throttling (a 429)", { errorName: "TooManyRequestsException", status: 429 }, 0],
    ["never connecting", { errorName: "Error", status: null, code: "ECONNREFUSED" }, 0],
    ["an unreachable host (which can cut off a connection SES already got the email on)", { errorName: "Error", status: null, code: "EHOSTUNREACH" }, 1],
    ["an unreachable network (the same)", { errorName: "Error", status: null, code: "ENETUNREACH" }, 1],
    ["no AWS credentials (before sending)", { errorName: "CredentialsProviderError", status: null }, 0]
];
for (const [label, how, counted] of sendFailures) {
    const t = setup({ autoInviteLimit: 1 });
    Object.assign(t.sendEmail, { fail: true }, how);
    await t.signUp(person(1));
    const row = t.store.signups.get("p1@example.org");
    check(`an invite whose send failed with ${label}: back in the queue, not counted against them, and today's email ${counted ? "stays counted (it may have gone)" : "given back (it surely didn't go)"}`,
        row.status === "queued" && row.failures === undefined && (t.store.counters.get("emails#2026-12-15") ?? 0) === counted, { row, emails: t.store.counters.get("emails#2026-12-15") });
}
for (const [label, how, counted] of sendFailures) {
    const t = setup({ autoInviteLimit: 1 });
    await t.signUp(person(1));
    t.clock.advance(2 * HOUR);
    Object.assign(t.sendEmail, { fail: true }, how);
    await t.signUp(person(1));
    const row = t.store.signups.get("p1@example.org");
    check(`a re-send that failed with ${label} ${counted ? "stays counted" : "is undone"}, for the address and the day`,
        (row.resends ?? 0) === counted && (t.store.counters.get("resends#2026-12-15") ?? 0) === counted, { resends: row.resends, today: t.store.counters.get("resends#2026-12-15") });
}
{
    // Two requests deciding the same place at once (possible only after an earlier error cut one short)
    const t = setup({ autoInviteLimit: 3 });
    const markAutoInvite = t.store.markAutoInvite;
    t.store.markAutoInvite = async () => { throw new Error("throttled"); };
    try { await t.signUp(person(1)); } catch { /* the first request fails */ }
    t.store.markAutoInvite = markAutoInvite;
    t.clock.advance(60_000);
    const answers = await Promise.allSettled([t.service.signUp(person(1), "10.0.0.1"), t.service.signUp(person(1), "10.0.0.1")]);
    check("two requests deciding one place at once: both 202, one place taken (plus the first try's, unused), one invite", answers.every((a) => a.value?.status === 202) && t.store.counters.get("auto-invites") === 2 && t.sendEmail.sent.length === 1, answers.map((a) => a.value?.status ?? a.reason?.message));
}

{
    // Recording the place lands but its answer is lost, and the check that follows fails too: the place is
    // kept, since giving it back could put two people in one place
    const t = setup({ autoInviteLimit: 3 });
    const markAutoInvite = t.store.markAutoInvite, getSignup = t.store.getSignup;
    t.store.markAutoInvite = async (...args) => { await markAutoInvite(...args); throw new Error("timed out"); };
    t.store.getSignup = async () => { throw new Error("throttled"); };
    try { await t.signUp(person(1)); } catch { /* 500 */ }
    t.store.markAutoInvite = markAutoInvite;
    t.store.getSignup = getSignup;
    check("a place whose recording can't be checked is kept, not given back", t.store.counters.get("auto-invites") === 1 && t.store.signups.get("p1@example.org").autoInvite === 1);
}

{
    // On the sign-up path there's no "3 in a row" stop, so a refusal there isn't counted (a setup
    // mistake could otherwise set aside everyone who signs up)
    const t = setup({ autoInviteLimit: 3 });
    t.sendEmail.fail = true;
    t.sendEmail.errorName = "BadRequestException";
    await t.signUp(person(1));
    for (let i = 0; i < 4; i++) { t.clock.advance(HOUR); await t.signUp(person(1)); }
    const row = t.store.signups.get("p1@example.org");
    check("SES refusing a first-N address when they sign up (and again) doesn't count against them", row.status === "queued" && row.failures === undefined && row.autoInvite === 1);
}

{
    // A sign-up cut short before its place was decided, invited by "invite the next N" while it signs up again
    const t = setup({ autoInviteLimit: 3 });
    const markAutoInvite = t.store.markAutoInvite;
    t.store.markAutoInvite = async () => { throw new Error("throttled"); };
    try { await t.signUp(person(1)); } catch { /* the first request fails */ }
    t.store.markAutoInvite = markAutoInvite;
    t.clock.advance(60_000);
    const take = t.store.take;
    t.store.take = async (counter, ...rest) => {
        // "invite the next N" takes the row just as this request takes a place
        if (counter === "auto-invites") await t.service.inviteNext({ count: 1 });
        return take(counter, ...rest);
    };
    const answer = await t.service.signUp(person(1), "10.0.0.1").catch((error) => ({ threw: error.message }));
    t.store.take = take;
    check("a place isn't spent on someone \"invite the next N\" is already inviting: given back, and the usual 202",
        answer.status === 202 && t.store.counters.get("auto-invites") === 1 && t.store.signups.get("p1@example.org").status === "invited" && t.sendEmail.sent.length === 1);
}
{
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    t.mintCode.fail = true;
    t.store.release = async () => { throw new Error("timed out"); };
    await t.service.inviteNext({ count: 1 });
    check("today's email is given back even if putting the sign-up back failed", (t.store.counters.get("emails#2026-12-15") ?? 0) === 0);
}

{
    // Recording the place times out, but the write lands just after the check that follows it
    const t = setup({ autoInviteLimit: 3 });
    const markAutoInvite = t.store.markAutoInvite, getSignup = t.store.getSignup;
    let late;
    t.store.markAutoInvite = async (...args) => { late = args; throw new Error("timed out"); };
    t.store.getSignup = async (email) => {
        const row = await getSignup(email);
        if (late) { const args = late; late = null; await markAutoInvite(...args); }
        return row;
    };
    try { await t.signUp(person(1)); } catch { /* 500 */ }
    t.store.markAutoInvite = markAutoInvite;
    t.store.getSignup = getSignup;
    const placed = [...t.store.signups.values()].filter((r) => r.autoInvite === 1).length;
    check("a write that lands after the check: its place isn't given back, so it can't go to two people", placed === 1 && t.store.counters.get("auto-invites") >= placed);
}

// --- No email addresses in the logs
{
    const t = setup({ autoInviteLimit: 1 });
    t.sendEmail.fail = true;   // its error names the address, as SES's can
    await t.signUp(person(1));
    check("an SES error naming the address is logged without it", t.log.lines.some((l) => l.includes("INVITE_FAILED") && l.includes("MessageRejected") && l.includes("[an address]")) && !t.log.lines.some((l) => l.includes("p1@example.org")));
    const error = new Error("Email address is not verified: Ann.O'Brien+x@mail.example.co.uk, b@c.org");
    check("describeError takes every address out", describeError(error) === "Error: Email address is not verified: [an address], [an address]");
    const withPath = new Error("x");
    withPath.stack = "Error: x\n    at send (/var/task/node_modules/@aws-sdk/client-sesv2/dist-cjs/index.js:1:2)";
    check("...including from the stack, but keeps file paths with @ in them", !describeError(error, { stack: true }).includes("example") && describeError(withPath, { stack: true }) === withPath.stack);
}

// --- An invite taken over after it went stale can't be undone or finished by the slow one
{
    const t = setup({ autoInviteLimit: 0 });
    await t.signUp(person(1));
    const first = "2026-12-15T15:00:00.000Z", second = "2026-12-15T15:16:00.000Z";
    await t.store.claim("p1@example.org", first, "");
    await t.store.claim("p1@example.org", second, "2026-12-15T15:01:00.000Z");   // stale, so taken over
    await t.store.release("p1@example.org", first);
    check("the slow one's release does nothing", t.store.signups.get("p1@example.org").status === "inviting" && t.store.signups.get("p1@example.org").claimedAt === second);
    let refused = 0;
    try { await t.store.saveCode("p1@example.org", { code: "X", link: "L" }, first); } catch { refused++; }
    try { await t.store.markInvited("p1@example.org", first, first); } catch { refused++; }
    check("...and its saveCode and markInvited are refused", refused === 2 && !t.store.signups.get("p1@example.org").code);
}

// --- The per-network limit counts an IPv6 /64 as one network
{
    const t = setup({ ipHourlyLimit: 2 });
    const a = await t.signUp(person(1), "2001:db8:1:2::1");
    const b = await t.signUp(person(2), "2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    const c = await t.signUp(person(3), "2001:0db8:0001:0002::ffff");
    const d = await t.signUp(person(4), "2001:db8:1:3::1");
    check("two addresses in one /64 use up its limit; a third is refused", a.status === 202 && b.status === 202 && c.status === 429);
    check("another /64 is counted on its own", d.status === 202);
    const e = await t.signUp(person(5), "::ffff:203.0.113.9");
    const f = await t.signUp(person(6), "203.0.113.9");
    const g = await t.signUp(person(7), "203.0.113.9");
    check("an IPv4 address written as IPv6 counts as that IPv4 address", e.status === 202 && f.status === 202 && g.status === 429);
}

// --- The email
{
    const t = setup();
    await t.signUp({ name: "Your account is suspended. Verify at evil.example", organization: "evil.example", email: "victim@example.org" });
    const sent = t.sendEmail.sent[0];
    check("nothing typed into the form goes into the email", !/evil|suspended/.test(sent.subject + sent.text + sent.html));
    const message = inviteEmail({ code: "LCW-ABC", link: "https://wallet.example.org/#/register?code=LCW-ABC", expiresAt: "2027-03-01T00:00:00.000Z" });
    check("the subject", message.subject === "Your invite to the Learner Credential Wallet alpha");
    check("the text has the link, code and the date it works until", message.text.includes("https://wallet.example.org/#/register?code=LCW-ABC") && message.text.includes("LCW-ABC") && message.text.includes("March 1, 2027"));
    check("the HTML links the button to the link", message.html.includes("href='https://wallet.example.org/#/register?code=LCW-ABC'"));
    const noDate = inviteEmail({ code: "C", link: "L", expiresAt: undefined });
    check("with no expiry date, the sentence about it is left out", !noDate.text.includes("works until") && !noDate.html.includes("works until"));
    check("with no expiry date, the code sentence still ends cleanly", noDate.text.includes("Your code is C. It's just for you, so please don't share it.\n\n"));

    // Item 6 of the alpha legal copy review, exactly: nothing added, dropped or moved
    const item6 = (dateSentence) => [
        "Thanks for signing up to help test the Learner Credential Wallet alpha. Here's your invite.",
        "Press the button below to open the wallet's sign-up page, with your registration code filled in.",
        "Set up your wallet",
        `Your code is LCW-ABC. It's just for you, so please don't share it.${dateSentence}`,
        "The alpha is an early version, for testing only. Your wallet will offer you our test badge: use it instead of your real badges or certificates. When the alpha ends, we delete every account and everything in it.",
        "Once you're in, use the Share feedback button in the wallet to tell us how it goes.",
        "Questions? Reply to this email.",
        "Digital Credentials Commons, hosted by Strada Education Foundation. You're getting this because this address was used to sign up for the Learner Credential Wallet alpha."
    ];
    const asText = (lines) => lines.map((line) => line === "Set up your wallet" ? `${line}: https://wallet.example.org/#/register?code=LCW-ABC` : line).join("\n\n");
    // What a reader sees in the HTML: each block's text, tags removed
    const blocks = (html) => [...html.matchAll(/<(p|td)\b[^>]*>((?:(?!<\/?(?:p|td|tr|table)\b).)*)<\/\1>/gs)].map((m) => m[2].replace(/<[^>]+>/g, "").trim()).filter(Boolean);
    const withDate = item6(" It works until March 1, 2027.");
    const noDateToo = inviteEmail({ code: "LCW-ABC", link: "https://wallet.example.org/#/register?code=LCW-ABC", expiresAt: undefined });
    check("the text is exactly item 6's wording", message.text === asText(withDate), message.text);
    check("the HTML shows exactly item 6's wording, under the wallet's name", JSON.stringify(blocks(message.html)) === JSON.stringify(["Learner Credential Wallet", ...withDate]), blocks(message.html));
    check("with no expiry date, the text is item 6's wording without the date sentence", noDateToo.text === asText(item6("")), noDateToo.text);
    check("with no expiry date, the HTML is item 6's wording without the date sentence", JSON.stringify(blocks(noDateToo.html)) === JSON.stringify(["Learner Credential Wallet", ...item6("")]), blocks(noDateToo.html));
    check("the text keeps the old draft's wording out", !/sets up one wallet|on a computer/i.test(message.text));
    check("the HTML keeps the old draft's wording out", !/sets up one wallet|on a computer|&middot; Learner Credential Wallet/i.test(message.html));
    check("with no welcome site address, the HTML has one link, the button (Share feedback names the wallet's button; no terms or privacy links yet)", (message.html.match(/<a /g) ?? []).length === 1);
    check("the text names no terms or privacy notice yet", !/terms of use|privacy notice/i.test(message.text));

    // With the welcome site's address: "Share feedback" links its feedback page, and the
    // sentence no longer waits for the person to be in the wallet (#26)
    const welcomeUrl = "https://welcome.example.org";
    const feedbackUrl = "https://welcome.example.org/feedback?from=invite-email";
    const linked = inviteEmail({ code: "LCW-ABC", link: "https://wallet.example.org/#/register?code=LCW-ABC", expiresAt: "2027-03-01T00:00:00.000Z" }, { welcomeUrl });
    const linkedLines = withDate.map((line) => line.startsWith("Once you're in") ? "If anything goes wrong, even before your wallet is set up, tell us: Share feedback." : line);
    check("with a welcome site address, the text is item 6's wording with the feedback page's address",
        linked.text === asText(linkedLines).replace("tell us: Share feedback.", `tell us: ${feedbackUrl}`), linked.text);
    check("with a welcome site address, the HTML shows item 6's wording with a Share feedback link", JSON.stringify(blocks(linked.html)) === JSON.stringify(["Learner Credential Wallet", ...linkedLines]), blocks(linked.html));
    check("...which opens the feedback page, recorded as from the invite email", linked.html.includes(`<a href='${feedbackUrl}' style='font-weight:600;'>Share feedback</a>.`));
    check("...and is the HTML's second link, after the button", (linked.html.match(/<a /g) ?? []).length === 2 && linked.html.indexOf(">Set up your wallet</a>") < linked.html.indexOf(">Share feedback</a>"));
    check("...and the email no longer asks the person to be in the wallet first", !/once you're in/i.test(linked.text + linked.html));
    check("an empty welcome site address leaves the link out", inviteEmail({ code: "C", link: "L" }, { welcomeUrl: "" }).text.includes("Once you're in, use the Share feedback button"));
    check("the HTML escapes the welcome site address", inviteEmail({ code: "C", link: "L" }, { welcomeUrl: "https://w.example/a'b&c" }).html.includes("href='https://w.example/a&#39;b&amp;c/feedback?from=invite-email'"));
    const odd = inviteEmail({ code: "<b>&'\"", link: "https://w.example/?a=1&b='x'", expiresAt: "2027-03-01T00:00:00.000Z" });
    check("the HTML escapes the code and the link", odd.html.includes("&lt;b&gt;&amp;&#39;&quot;") && !odd.html.includes("<b>&'") && odd.html.includes("href='https://w.example/?a=1&amp;b=&#39;x&#39;'"));
}

// --- The welcome site's address reaches every invite email: the first one, a re-send and "invite the next N"
{
    const t = setup({ autoInviteLimit: 1, welcomeUrl: "https://welcome.example.org" });
    await t.signUp(person(1));
    await t.signUp(person(2));
    t.clock.advance(61 * 60_000);
    await t.signUp(person(1));
    await t.service.inviteNext({ count: 1 });
    const sent = t.sendEmail.sent;
    check("the first invite, the re-send and the invite from \"invite the next N\" each link the feedback page",
        sent.length === 3 && sent.every((m) => m.text.includes("https://welcome.example.org/feedback?from=invite-email") && m.html.includes(">Share feedback</a>")),
        sent.map((m) => [m.to, m.text.includes("from=invite-email")]));
    const plain = setup();
    await plain.signUp(person(1));
    check("with no welcome site address set, the invite names the wallet's button", plain.sendEmail.sent[0].text.includes("Once you're in, use the Share feedback button"));
}

// --- The welcome site's address from the environment
{
    check("WELCOME_URL is read, without a trailing slash", configFromEnv({ WELCOME_URL: " https://welcome.example.org/ " }).welcomeUrl === "https://welcome.example.org");
    check("no WELCOME_URL, or an empty one, is no address", configFromEnv({}).welcomeUrl === "" && configFromEnv({ WELCOME_URL: "" }).welcomeUrl === "");
}

done();
