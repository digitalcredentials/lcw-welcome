// The real store (store.mjs) and service against DynamoDB Local, so the
// conditions on each write are checked by DynamoDB itself, including when
// many requests arrive at once.
//
//   docker run --rm -d -p 8000:8000 --name lcw-welcome-ddb amazon/dynamodb-local
//   cd signup/src && DYNAMODB_ENDPOINT=http://localhost:8000 npm run test:dynamodb
//
// The tables are made here with the same keys and index as template.yaml.
import { CreateTableCommand, DeleteTableCommand, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { dynamoStore, tableClient } from "../store.mjs";
import { makeService } from "../service.mjs";
import { fakeMinter, fakeMailer, quietLog, manualClock, checker, asTerminal, kept } from "./helpers.mjs";

const endpoint = process.env.DYNAMODB_ENDPOINT ?? "http://localhost:8000";
// The deployed client's settings (one try, so nothing here passes only on a retry), with
// longer to answer, as DynamoDB Local is slower than DynamoDB with many requests at once
const client = tableClient({ endpoint, requestTimeout: 5000, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" } });
const { check, done } = checker();

async function freshTables(suffix) {
    const signupsTable = `signups-${suffix}`, countersTable = `counters-${suffix}`;
    for (const name of [signupsTable, countersTable]) {
        try { await client.send(new DeleteTableCommand({ TableName: name })); } catch { /* not there */ }
    }
    await client.send(new CreateTableCommand({
        TableName: signupsTable,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [{ AttributeName: "email", AttributeType: "S" }, { AttributeName: "status", AttributeType: "S" }, { AttributeName: "signedUpAt", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "email", KeyType: "HASH" }],
        GlobalSecondaryIndexes: [{ IndexName: "status-index", KeySchema: [{ AttributeName: "status", KeyType: "HASH" }, { AttributeName: "signedUpAt", KeyType: "RANGE" }], Projection: { ProjectionType: "ALL" } }]
    }));
    await client.send(new CreateTableCommand({
        TableName: countersTable,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [{ AttributeName: "key", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "key", KeyType: "HASH" }]
    }));
    return { signupsTable, countersTable };
}

async function setup(suffix, overrides = {}) {
    const tables = await freshTables(suffix);
    const store = dynamoStore({ client, ...tables });
    const mintCode = fakeMinter(), sendEmail = fakeMailer(), log = quietLog(), clock = manualClock();
    const config = { autoInviteLimit: 10, dailyEmailCap: 1000, ipHourlyLimit: 1000, resendGapMinutes: 60, resendDailyCap: 1000, maxResends: 100, maxFailures: 3, maxBatch: 100, ...overrides };
    // A small delay in minting, so requests that arrive together really overlap
    const slowMint = async (email) => { await new Promise((r) => setTimeout(r, 5)); return mintCode(email); };
    slowMint.calls = mintCode.calls;
    const service = asTerminal(makeService({ store, mintCode: slowMint, sendEmail, config, log, clock }));
    return { ...tables, store, mintCode, sendEmail, log, clock, service };
}
const person = (i) => ({ name: `Person ${i}`, email: `p${i}@example.org` });
const statuses = async (store, n) => Promise.all(Array.from({ length: n }, (_, i) => store.getSignup(`p${i + 1}@example.org`).then((r) => r?.status)));

// --- 30 people sign up at once: exactly the first-N limit are invited
{
    const t = await setup("burst");
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => t.service.signUp(person(i + 1), `10.0.0.${i}`)));
    const all = await statuses(t.store, 30);
    check("30 sign-ups at once all get 202", answers.every((a) => a.status === 202));
    check("exactly 10 are invited and 20 queued", all.filter((s) => s === "invited").length === 10 && all.filter((s) => s === "queued").length === 20, all);
    check("10 emails, to 10 different people", t.sendEmail.sent.length === 10 && new Set(t.sendEmail.sent.map((m) => m.to)).size === 10);
    check("the auto-invite count is exactly 10", (await t.store.count("auto-invites")) === 10);
    check("today's email count is exactly 10", (await t.store.count("emails#2026-12-15")) === 10);

    // Two admins press "invite the next 15" at once: one run goes, the other is refused by its lock
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 15, startedBy: "a@dcc.example" }), t.service.inviteNext({ count: 15, startedBy: "b@dcc.example" })]);
    const after = await statuses(t.store, 30);
    const ran = [a, b].filter((r) => r.invited), refused = [a, b].filter((r) => r.error === "a run is already going");
    const to = t.sendEmail.sent.map((m) => m.to);
    check("two runs at once: one runs, the other is refused", ran.length === 1 && refused.length === 1, { a, b });
    check("...so 15 are invited, not 30, nobody twice, and the table agrees", ran[0]?.invited.length === 15 && new Set(to).size === to.length && to.length === 25 && after.filter((s) => s === "invited").length === 25 && after.filter((s) => s === "queued").length === 5);
}

// --- One person presses Send ten times at once
{
    const t = await setup("double");
    const answers = await Promise.allSettled(Array.from({ length: 10 }, () => t.service.signUp(person(1), "10.0.0.1")));
    check("ten sign-ups at once with one email: one invite, one code; the others get 202 or are asked to try again in a minute",
        answers.some((a) => a.value?.status === 202) && answers.every((a) => [202, 503].includes(a.value?.status)) && t.sendEmail.sent.length === 1 && t.mintCode.calls.length === 1, answers.map((a) => a.value?.status ?? a.reason?.name));
    check("...and one first-N place taken", (await t.store.count("auto-invites")) === 1);
    check("...and one row, invited", (await t.store.getSignup("p1@example.org")).status === "invited");
    t.clock.advance(2 * 3_600_000);
    await Promise.all(Array.from({ length: 5 }, () => t.service.signUp(person(1), "10.0.0.1")));
    check("signing up again five times at once, later, re-sends the code once", t.sendEmail.sent.length === 2 && t.mintCode.calls.length === 1 && t.sendEmail.sent[1].text.includes((await t.store.getSignup("p1@example.org")).code));
}

// --- The limit per IP address, with requests at once
{
    const t = await setup("ip", { ipHourlyLimit: 10 });
    const answers = await Promise.all(Array.from({ length: 15 }, (_, i) => t.service.signUp(person(i + 1), "203.0.113.9")));
    check("15 at once from one address: exactly 10 accepted, 5 refused", answers.filter((a) => a.status === 202).length === 10 && answers.filter((a) => a.status === 429).length === 5);
    const ipRow = (await client.send(new GetItemCommand({ TableName: t.countersTable, Key: { key: { S: `ip#${(await import("node:crypto")).createHash("sha256").update("203.0.113.9").digest("hex").slice(0, 32)}#2026-12-15T15` } } }))).Item;
    check("the IP counter is removed later (removeAt about two hours ahead)", ipRow && Number(ipRow.removeAt.N) - Date.parse("2026-12-15T15:00:00Z") / 1000 >= 7000, ipRow);
}

// --- The daily cap, with requests at once
{
    const t = await setup("cap", { dailyEmailCap: 5, autoInviteLimit: 100 });
    await Promise.all(Array.from({ length: 12 }, (_, i) => t.service.signUp(person(i + 1), `10.0.1.${i}`)));
    const all = await statuses(t.store, 12);
    check("12 at once with a cap of 5: exactly 5 emails", t.sendEmail.sent.length === 5 && all.filter((s) => s === "invited").length === 5);
    check("...the other 7 are queued and keep their first-N places", all.filter((s) => s === "queued").length === 7 && (await t.store.count("auto-invites")) === 12 && (await t.store.getSignup("p12@example.org")).autoInvite === 1);
    check("...and the alert line is logged", t.log.lines.some((l) => l.startsWith("error DAILY_EMAIL_CAP_REACHED")));
}

// --- The queue's order, and failures put people back in it
{
    const t = await setup("order", { autoInviteLimit: 0 });
    for (let i = 1; i <= 4; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.2.${i}`); }
    const dry = await t.service.inviteNext({ count: 3, dryRun: true });
    check("the queue lists in sign-up order", dry.wouldInvite.map((p) => p.email).join() === "p1@example.org,p2@example.org,p3@example.org");
    t.mintCode.fail = true;
    const failed = await t.service.inviteNext({ count: 1 });
    t.mintCode.fail = false;
    check("an invite that fails puts the person back at the front", failed.failed.join() === "p1@example.org" && (await t.service.inviteNext({ count: 1, dryRun: true })).wouldInvite[0].email === "p1@example.org");
    check("...and gives back today's email", (await t.store.count("emails#2026-12-15")) === 0);
    await t.store.giveBack("emails#2026-12-15");
    check("giving back never goes below zero", (await t.store.count("emails#2026-12-15")) === 0);
    const row = await t.store.getSignup("p1@example.org");
    check("the row keeps its sign-up details", row.name === "Person 1" && row.status === "queued" && !row.code);
}

// --- A sign-up stuck halfway is picked up again, once, with its code kept
{
    const t = await setup("stuck", { autoInviteLimit: 0 });
    for (let i = 1; i <= 3; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.3.${i}`); }
    const at = t.clock().toISOString();
    const claimed = await t.store.claim("p1@example.org", at, "");
    await t.store.saveCode("p1@example.org", { code: "LCW-KEPT", link: "https://w.example/#/register?code=LCW-KEPT", expiresAt: "2027-03-01T00:00:00.000Z" }, at);
    check("a claim moves a queued sign-up to \"inviting\"", claimed?.status === "inviting" && claimed.claimedAt === at);
    check("a second claim right away is refused", (await t.store.claim("p1@example.org", at, new Date(Date.parse(at) - 15 * 60_000).toISOString())) === null);
    const soon = await t.service.inviteNext({ count: 3, dryRun: true });
    check("right away, the queue leaves it out", soon.wouldInvite.map((p) => p.email).join() === "p2@example.org,p3@example.org");
    t.clock.advance(16 * 60_000);
    const later = await t.service.inviteNext({ count: 3, dryRun: true });
    check("15 minutes later, the queue lists it first, in its place", later.wouldInvite.map((p) => p.email).join() === "p1@example.org,p2@example.org,p3@example.org");
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 1 }), t.service.inviteNext({ count: 1 })]);
    const toP1 = t.sendEmail.sent.filter((m) => m.to === "p1@example.org");
    check("two runs at once: one finishes it once, with the code it already had; the other is refused",
        toP1.length === 1 && toP1[0].text.includes("LCW-KEPT") && !t.mintCode.calls.includes("p1@example.org") && t.sendEmail.sent.length === 1 &&
        [a, b].some((r) => r.invited?.join() === "p1@example.org") && [a, b].some((r) => r.error === "a run is already going"),
        { minted: t.mintCode.calls, a, b });
    const row = await t.store.getSignup("p1@example.org");
    check("...and it ends invited, with no claim left", row.status === "invited" && row.code === "LCW-KEPT" && row.claimedAt === undefined);
}

// --- A run and the person signing up again race for the same stuck row, on DynamoDB's own conditions
{
    const t = await setup("race", { autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.9.${i}`); }
    const at = t.clock().toISOString();
    await t.store.claim("p1@example.org", at, "");
    await t.store.saveCode("p1@example.org", { code: "LCW-RACE", link: "https://w.example/#/register?code=LCW-RACE", expiresAt: "2027-03-01T00:00:00.000Z" }, at);
    t.clock.advance(16 * 60_000);
    const [run] = await Promise.all([t.service.inviteNext({ count: 2 }), t.service.signUp(person(1), "10.0.9.1")]);
    const toP1 = t.sendEmail.sent.filter((m) => m.to === "p1@example.org");
    check("a run and a re-sign-up racing for one stuck row: it's finished once, with the code it had",
        toP1.length === 1 && toP1[0].text.includes("LCW-RACE") && !t.mintCode.calls.includes("p1@example.org") && (await t.store.getSignup("p1@example.org")).status === "invited",
        { to: t.sendEmail.sent.map((m) => m.to), run });
    check("...and the run invites the next person", run.invited.includes("p2@example.org"));
}

// --- Two runs that both get past the lock (one freed by hand while a run was going, say):
// the claims on each row still invite each person once
{
    const t = await setup("bypass", { autoInviteLimit: 0 });
    for (let i = 1; i <= 12; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.10.${i}`); }
    t.store.startRun = async () => true;
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 6 }), t.service.inviteNext({ count: 6 })]);
    const to = t.sendEmail.sent.map((m) => m.to), both = a.invited.concat(b.invited);
    check("two runs past the lock: nobody invited or emailed twice", new Set(to).size === to.length && new Set(both).size === both.length && to.length === both.length && both.length >= 6, { a, b });
}

// --- An invite taken over once stale: the slow one can't undo or finish it
{
    const t = await setup("owner", { autoInviteLimit: 0 });
    await t.service.signUp(person(1), "10.0.4.1");
    const first = "2026-12-15T15:00:00.000Z", second = "2026-12-15T15:16:00.000Z";
    await t.store.claim("p1@example.org", first, "");
    check("a stale claim is taken over", (await t.store.claim("p1@example.org", second, "2026-12-15T15:01:00.000Z"))?.claimedAt === second);
    await t.store.release("p1@example.org", first);
    let row = await t.store.getSignup("p1@example.org");
    check("the slow one's release does nothing", row.status === "inviting" && row.claimedAt === second);
    let refused = 0;
    try { await t.store.saveCode("p1@example.org", { code: "X", link: "L" }, first); } catch (e) { if (e.name === "ConditionalCheckFailedException") refused++; }
    try { await t.store.markInvited("p1@example.org", first, first); } catch (e) { if (e.name === "ConditionalCheckFailedException") refused++; }
    check("...its saveCode and markInvited are refused", refused === 2);
    await t.store.saveCode("p1@example.org", { code: "Y", link: "L" }, second);
    await t.store.markInvited("p1@example.org", second, second);
    row = await t.store.getSignup("p1@example.org");
    check("...and the one that took over finishes it", row.status === "invited" && row.code === "Y" && row.claimedAt === undefined);
    await t.store.release("p1@example.org", second);
    check("releasing an invited row does nothing", (await t.store.getSignup("p1@example.org")).status === "invited");
}

// --- Recording a first-N place: once, and only on a row that's there
{
    const t = await setup("mark", { autoInviteLimit: 0 });
    await t.store.createSignup({ email: "p1@example.org", name: "P1", signedUpAt: "2026-12-15T15:00:00.000Z" });
    await t.store.markAutoInvite("p1@example.org", 1, "first");
    check("markAutoInvite records the place, and whose answer it is", (await t.store.getSignup("p1@example.org")).autoInvite === 1 && (await t.store.getSignup("p1@example.org")).decidedBy === "first");
    let again = false;
    try { await t.store.markAutoInvite("p1@example.org", 0, "second"); } catch (e) { again = e.name === "ConditionalCheckFailedException"; }
    check("...once: a second answer is refused and the first kept", again && (await t.store.getSignup("p1@example.org")).autoInvite === 1 && (await t.store.getSignup("p1@example.org")).decidedBy === "first");
    let refused = false;
    try { await t.store.markAutoInvite("nobody@example.org", 1, "x"); } catch (e) { refused = e.name === "ConditionalCheckFailedException"; }
    check("...and is refused for an address that hasn't signed up (no row made)", refused && (await t.store.getSignup("nobody@example.org")) === null);
    await t.service.signUp(person(2), "10.0.6.2");
    check("a sign-up after the first N has autoInvite 0", (await t.store.getSignup("p2@example.org")).autoInvite === 0);
}

// --- Failures are counted, and one that keeps failing is set aside out of the queue
{
    const t = await setup("failed", { autoInviteLimit: 0 });
    for (let i = 1; i <= 2; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.7.${i}`); }
    t.sendEmail.fail = (m) => m.to === "p1@example.org";
    t.sendEmail.errorName = "BadRequestException";
    await t.service.inviteNext({ count: 1 });
    await t.service.inviteNext({ count: 1 });
    let row = await t.store.getSignup("p1@example.org");
    check("two failures: still queued, with 2 counted", row.status === "queued" && row.failures === 2);
    await t.service.inviteNext({ count: 1 });
    row = await t.store.getSignup("p1@example.org");
    check("the 3rd sets it aside as \"failed\", keeping its details", row.status === "failed" && row.failures === 3 && row.name === "Person 1");
    const dry = await t.service.inviteNext({ count: 5, dryRun: true });
    check("...and the queue (status-index) no longer lists it", dry.wouldInvite.map((p) => p.email).join() === "p2@example.org");
    const claimedAt = "2026-12-15T16:00:00.000Z";
    await t.store.claim("p2@example.org", claimedAt, "");
    await t.store.release("p2@example.org", claimedAt);
    check("a release without failed (the daily cap) counts nothing", (await t.store.getSignup("p2@example.org")).failures === undefined && (await t.store.getSignup("p2@example.org")).status === "queued");
}

// --- Undoing a re-send's time
{
    const t = await setup("unmark", { autoInviteLimit: 1 });
    await t.service.signUp(person(1), "10.0.5.1");
    const invitedAt = (await t.store.getSignup("p1@example.org")).lastEmailedAt;
    const later = "2026-12-15T18:00:00.000Z";
    check("markEmailed after the gap moves the time on, and counts the re-send", await t.store.markEmailed("p1@example.org", later, "2026-12-15T17:00:00.000Z", 3) && (await t.store.getSignup("p1@example.org")).resends === 1);
    await t.store.unmarkEmailed("p1@example.org", "2026-12-15T19:00:00.000Z", invitedAt);
    check("unmarkEmailed with a different time does nothing", (await t.store.getSignup("p1@example.org")).lastEmailedAt === later);
    await t.store.unmarkEmailed("p1@example.org", later, invitedAt);
    check("unmarkEmailed with its own time puts the old one back, and uncounts the re-send", (await t.store.getSignup("p1@example.org")).lastEmailedAt === invitedAt && (await t.store.getSignup("p1@example.org")).resends === 0);
    await t.store.markEmailed("p1@example.org", later, "2026-12-15T17:00:00.000Z", 3);
    await t.store.unmarkEmailed("p1@example.org", later, undefined);
    check("with no old time, it removes it", (await t.store.getSignup("p1@example.org")).lastEmailedAt === undefined);

    // At most maxResends re-sends, even with many requests at once
    const times = ["2026-12-16T01:00:00.000Z", "2026-12-16T03:00:00.000Z", "2026-12-16T05:00:00.000Z"];
    for (const at of times) await t.store.markEmailed("p1@example.org", at, new Date(Date.parse(at) - 3_600_000).toISOString(), 3);
    check("three re-sends make 3", (await t.store.getSignup("p1@example.org")).resends === 3);
    check("a 4th is refused when maxResends is 3", !(await t.store.markEmailed("p1@example.org", "2026-12-16T09:00:00.000Z", "2026-12-16T08:00:00.000Z", 3)));
    await t.service.signUp(person(2), "10.0.5.2");
    await t.service.inviteNext({ count: 1 });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        t.store.markEmailed("p2@example.org", `2026-12-17T0${i}:00:00.000Z`, "2026-12-17T10:00:00.000Z", 2)));
    check("10 re-sends at once with maxResends 2: exactly 2 go", results.filter(Boolean).length === 2 && (await t.store.getSignup("p2@example.org")).resends === 2, results);
}

// --- The run's row (invite-run): one run at a time, with DynamoDB's own conditions
{
    const t = await setup("run", { autoInviteLimit: 0 });
    for (let i = 1; i <= 8; i++) { t.clock.advance(1000); await t.service.signUp(person(i), `10.0.8.${i}`); }
    check("no run yet: getRun answers null", (await t.store.getRun()) === null);
    // Ten starts at once, each straight to the store: exactly one takes the lock
    const starts = await Promise.all(Array.from({ length: 10 }, (_, i) => t.store.startRun({
        runId: `run-${i}`, startToken: `token-${i}`, startedAt: "2026-12-15T15:00:00.000Z", count: 3, lockedUntil: "2026-12-15T15:16:00.000Z", startedBy: `admin${i}@dcc.example`
    })));
    const winner = starts.indexOf(true);
    check("ten starts at once: exactly one takes the lock", starts.filter(Boolean).length === 1, starts);
    let run = await t.store.getRun();
    check("...and the row is that one's: runId, startedAt, startedBy, count, lockedUntil", run.runId === `run-${winner}` && run.startedBy === `admin${winner}@dcc.example` && run.count === 3 && run.lockedUntil === "2026-12-15T15:16:00.000Z" && run.startedAt === "2026-12-15T15:00:00.000Z", run);
    check("a start before lockedUntil is refused", !(await t.store.startRun({ runId: "x", startedAt: "2026-12-15T15:15:59.999Z", count: 1, lockedUntil: "2026-12-15T15:31:00.000Z" })));
    check("finishRun with another start's token is refused, and the lock holds", !(await t.store.finishRun("token-x", "2026-12-15T15:01:00.000Z", {})) && (await t.store.getRun()).lockedUntil);
    check("finishRun with its own start's token lands", await t.store.finishRun(`token-${winner}`, "2026-12-15T15:02:00.000Z", { runId: `run-${winner}`, invited: ["p1@example.org"], capReached: false }));
    check("...once: again, with the lock already freed, it's refused and the answer kept", !(await t.store.finishRun(`token-${winner}`, "2026-12-15T15:03:00.000Z", { error: "x" })) && (await t.store.getRun()).result.invited?.length === 1);
    run = await t.store.getRun();
    check("...recording finishedAt and the answer (parsed back), and freeing the lock", run.finishedAt === "2026-12-15T15:02:00.000Z" && run.result.invited[0] === "p1@example.org" && run.result.capReached === false && run.lockedUntil === undefined, run);
    check("ifLastRun naming another run is refused", !(await t.store.startRun({ runId: "y", startToken: "ty", startedAt: "2026-12-15T15:03:00.000Z", count: 1, lockedUntil: "2026-12-15T15:19:00.000Z", ifLastRun: "run-other" })));
    check("ifLastRun null (\"I saw no run\") is refused once there's been one", !(await t.store.startRun({ runId: "y", startToken: "ty", startedAt: "2026-12-15T15:03:00.000Z", count: 1, lockedUntil: "2026-12-15T15:19:00.000Z", ifLastRun: null })));
    check("ifLastRun naming the last run lands", await t.store.startRun({ runId: "z", startToken: "tz", startedAt: "2026-12-15T15:03:00.000Z", count: 2, lockedUntil: "2026-12-15T15:19:00.000Z", ifLastRun: `run-${winner}` }));
    run = await t.store.getRun();
    check("...replacing the row: no startedBy (none given), no finishedAt or result left from the last run", run.runId === "z" && run.startedBy === undefined && run.finishedAt === undefined && run.result === undefined && run.count === 2, run);
    check("a start with the runId the row holds is refused (a repeat of the same start)", !(await t.store.startRun({ runId: "z", startToken: "tz2", startedAt: "2026-12-15T15:19:00.001Z", count: 1, lockedUntil: "2026-12-15T15:35:00.000Z" })));
    check("at lockedUntil exactly (a run cut off), the lock has lapsed: the next start lands", await t.store.startRun({ runId: "after", startToken: "tafter", startedAt: "2026-12-15T15:19:00.000Z", count: 1, lockedUntil: "2026-12-15T15:35:00.000Z" }));
    const rawRow = (await client.send(new GetItemCommand({ TableName: t.countersTable, Key: { key: { S: "invite-run" } } }))).Item;
    check("the row has no removeAt, so DynamoDB's TTL never deletes it", rawRow && rawRow.removeAt === undefined);
    await t.store.finishRun("tafter", "2026-12-15T15:20:00.000Z", { runId: "after" });

    // Through the service: two runs at once, then a start held back until the first had finished
    t.clock.set("2026-12-15T16:00:00.000Z");
    const seen = (await t.store.getRun()).runId;
    const [a, b] = await Promise.all([t.service.inviteNext({ count: 3, ifLastRun: seen, startedBy: "a@dcc.example" }), t.service.inviteNext({ count: 3, ifLastRun: seen, startedBy: "b@dcc.example" })]);
    // A third start that saw the same run, arriving after the first has finished, as Lambda runs a held-back one
    const held = await t.service.inviteNext({ count: 3, ifLastRun: seen, startedBy: "c@dcc.example" });
    check("two consoles that saw the same run start at once, and a third arrives after: 3 invited in all, not 9",
        t.sendEmail.sent.length === 3 && [a, b, held].filter((r) => r.invited).length === 1 && [a, b, held].filter((r) => r.error).length === 2, { a, b, held });
    run = await t.store.getRun();
    const winnerAnswer = [a, b].find((r) => r.invited);
    check("...and the row holds the run that went, with its answer", run.runId === winnerAnswer.runId && JSON.stringify(run.result) === JSON.stringify(kept(winnerAnswer)) && !run.lockedUntil);

    // Console starts' records (invite-run#<runId>): a short run replaced by the next one can still be found
    t.clock.set("2026-12-15T17:00:00.000Z");
    const quick = await t.service.inviteNext({ count: 1, runId: "console-quick", ifLastRun: run.runId, startedBy: "a@dcc.example" });
    const next = await t.service.inviteNext({ count: 1, runId: "console-next", ifLastRun: "console-quick", startedBy: "b@dcc.example" });
    const late = await t.service.inviteNext({ count: 1, runId: "console-late", ifLastRun: "console-quick", startedBy: "c@dcc.example" });
    const quickRecord = await t.store.getRunRecord("console-quick");
    check("a console run replaced on invite-run by the next one: its own record still has its answer",
        quick.invited?.length === 1 && next.invited?.length === 1 && (await t.store.getRun()).runId === "console-next" &&
        quickRecord?.finishedAt && JSON.stringify(quickRecord.result) === JSON.stringify(kept(quick)) && quickRecord.startedBy === "a@dcc.example" && quickRecord.count === 1 && !quickRecord.refused, quickRecord);
    const rawRecord = (await client.send(new GetItemCommand({ TableName: t.countersTable, Key: { key: { S: "invite-run#console-quick" } } }))).Item;
    check("...kept 7 days: removeAt, which DynamoDB's TTL deletes it after", Number(rawRecord?.removeAt?.N) === Date.parse("2026-12-15T17:00:00.000Z") / 1000 + 7 * 86_400, rawRecord);
    const lateRecord = await t.store.getRunRecord("console-late");
    check("a refused console start's record says why", late.error && lateRecord?.refused === late.error && !lateRecord.finishedAt, lateRecord);
    const again = await t.service.inviteNext({ count: 1, runId: "console-next", ifLastRun: "console-next" });
    check("a repeat of a start that went is refused, and its record is still the run's answer",
        again.error === "this run has already been started" && (await t.store.getRunRecord("console-next")).result?.invited === 1 && !(await t.store.getRunRecord("console-next")).refused);
    check("a refusal is never recorded over a record that's there", !(await t.store.recordRunRefused("console-quick", "2026-12-15T18:00:00.000Z", "x", 1)) && (await t.store.getRunRecord("console-quick")).finishedAt);
    await t.store.recordRunFinished("console-late", { startedAt: "a", count: 1, finishedAt: "b", result: { runId: "console-late", invited: [] } }, 1);
    const wentAfterAll = await t.store.getRunRecord("console-late");
    check("...but a finished run's record replaces a refusal (a later copy of the start went)", wentAfterAll.finishedAt === "b" && wentAfterAll.refused === undefined && wentAfterAll.refusedAt === undefined, wentAfterAll);
    check("no record for a runId never sent: null", (await t.store.getRunRecord("never")) === null);
}

// --- The handler passes startedBy and ifLastRun on (invite.mjs, with its own store on DynamoDB Local).
// Each case here is refused before any invite, so nothing reaches Parameter Store, lcw-back-end or SES.
{
    const tables = await freshTables("handler");
    Object.assign(process.env, {
        DYNAMODB_ENDPOINT: endpoint, SIGNUPS_TABLE_NAME: tables.signupsTable, COUNTERS_TABLE_NAME: tables.countersTable,
        AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "local", AWS_SECRET_ACCESS_KEY: "local",
        REGISTRATION_CODES_URL: "https://registration-codes.invalid/", API_KEY_PARAMETER: "/none", FROM_EMAIL: "support@lcw.app"
    });
    const { handler } = await import("../invite.mjs");
    const context = { getRemainingTimeInMillis: () => 900_000 };
    const logged = [];
    const quiet = console.log; console.log = (...parts) => logged.push(parts.join(" ")); const quietWarn = console.warn; console.warn = () => {};
    let badBy, badIf, stale, noneSeen, going, neither, badId, repeat;
    const store = dynamoStore({ client, ...tables });
    try {
        badBy = await handler({ count: 1, startedBy: 42 }, context);
        badIf = await handler({ count: 1, ifLastRun: 7 }, context);
        await store.startRun({ runId: "last", startToken: "tlast", startedAt: "2026-01-01T00:00:00.000Z", count: 1, lockedUntil: "2026-01-01T00:16:00.000Z" });
        await store.finishRun("tlast", "2026-01-01T00:01:00.000Z", { runId: "last" });
        stale = await handler({ count: 1, ifLastRun: "older", startedBy: "admin@dcc.example" }, context);
        noneSeen = await handler({ count: 1, ifLastRun: null }, context);
        await store.startRun({ runId: "going", startToken: "tgoing", startedAt: new Date().toISOString(), count: 1, lockedUntil: new Date(Date.now() + 600_000).toISOString(), startedBy: "other@dcc.example" });
        going = await handler({ count: 1, startedBy: "admin@dcc.example", fromTerminal: true }, context);
        neither = await handler({ count: 1 }, context);
        badId = await handler({ count: 1, ifLastRun: null, runId: "no spaces allowed" }, context);
        repeat = await handler({ count: 1, fromTerminal: true, runId: "going" }, context);
    } finally {
        // Put back even if a call throws, so the checks' own output isn't swallowed
        console.log = quiet; console.warn = quietWarn;
    }
    check("the handler passes startedBy on: a bad one is refused", badBy.error?.startsWith("startedBy"), badBy);
    check("...and ifLastRun: a bad one is refused", badIf.error?.startsWith("ifLastRun"), badIf);
    check("...an older run's id is refused", stale.error?.startsWith("another run has started"), stale);
    check("...as is null once there's been a run", noneSeen.error?.startsWith("another run has started"), noneSeen);
    check("the handler's log line names the runId sent, so a refused console start can be found", logged.some((l) => l.includes('runId "going"') && l.includes("this run has already been started")), logged);
    check("...and fromTerminal: neither it nor ifLastRun is refused", neither.error?.startsWith("send ifLastRun"), neither);
    check("...and runId: a bad one is refused", badId.error?.startsWith("runId"), badId);
    check("...and a start with the going run's runId is refused as a repeat", repeat.error === "this run has already been started", repeat);
    check("while a run is going: \"a run is already going\", and the row is still that run's", going.error === "a run is already going" && (await store.getRun()).startedBy === "other@dcc.example", going);
}

for (const suffix of ["burst", "double", "ip", "cap", "order", "stuck", "owner", "unmark", "mark", "failed", "run", "handler", "race", "bypass"]) {
    for (const name of [`signups-${suffix}`, `counters-${suffix}`]) await client.send(new DeleteTableCommand({ TableName: name }));
}
done();
