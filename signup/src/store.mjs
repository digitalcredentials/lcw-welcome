// The sign-up service's two DynamoDB tables. Everything that reads or writes
// them is here, so the rules that keep two requests from stepping on each
// other (the condition on each write) are in one place.
//
// Sign-ups table, one row per email address (lowercased):
//   email, name, organization, signedUpAt, status, autoInvite, decidedBy, and once invited:
//   code, link, expiresAt (the code's), invitedAt, lastEmailedAt, resends
//   (re-sends so far), and failures (invites that failed, if any)
// status is "queued" (waiting), "inviting" (an invite is being sent right
// now, since claimedAt), "invited", or "failed" (its invite failed too many
// times, so it's out of the queue until someone puts it back). An invite still "inviting" after a
// while didn't finish (a timeout, say), so it counts as queued again. A code
// is kept on the row as soon as it's made, so finishing that invite later
// sends the same code. The status-index (status, signedUpAt) lists the
// queue in sign-up order.
//
// A sign-up given one of the first-N places has autoInvite = 1, and one that
// wasn't has 0. (None at all means an error cut the sign-up short before that
// was decided.) If a first-N invite fails, it keeps the place and stays
// queued, first in line, until it's tried again.
//
// Each step of an invite after the claim (saveCode, release, markInvited)
// checks claimedAt is still the claim it made, so an invite that was too slow
// and taken over (once stale) can't undo or finish the one that took over.
//
// Counters table, one row per counter: key, n, and removeAt (epoch seconds;
// DynamoDB deletes the row after it) on counters that only matter for a while:
//   auto-invites           how many of the first-N places are taken
//   emails#<YYYY-MM-DD>    invite emails sent that day (UTC)
//   resends#<YYYY-MM-DD>   re-sent invites that day (UTC)
//   ip#<hash>#<hour>       sign-ups from one network in one hour, kept 2 hours: an
//                          IPv4 address, or an IPv6 /64, as an unsalted hash (it
//                          hides the address at a glance, but someone who can read
//                          the table could work an IPv4 address out from it)
// and one row that isn't a counter:
//   invite-run             the "invite the next N" run going now, or the last one:
//                          runId, startedAt, startedBy (if given), count, startToken
//                          (this start's own, so only it can finish or free the
//                          row), and lockedUntil while it's going (its lock); once it's done,
//                          finishedAt and result (its answer, as JSON, with counts, not addresses). A run is
//                          going while lockedUntil is later than now. One whose
//                          lockedUntil has passed, with no finishedAt, was cut off
//                          (a crash or a timeout), and its lock has lapsed.
//                          The admin console (lcw-admin-back-end) reads this row.
//   invite-run#<runId>     how one start from the console ended, kept 7 days (removeAt),
//                          so the console can find it after a newer run has replaced
//                          invite-run: runId, and once finished, startedAt, startedBy,
//                          count, finishedAt and result; or if refused, refusedAt and
//                          refused (the error it answered).
import {
    DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand, QueryCommand,
    ConditionalCheckFailedException
} from "@aws-sdk/client-dynamodb";

const S = (value) => ({ S: String(value) });
const N = (value) => ({ N: String(value) });

// A DynamoDB item as a plain object (strings and numbers only, which is all these tables hold)
function plain(item) {
    if (!item) return null;
    return Object.fromEntries(Object.entries(item).map(([name, value]) => [name, value.N !== undefined ? Number(value.N) : value.S]));
}

// Runs a conditional write; false when its condition stopped it
async function conditional(client, command) {
    try {
        return await client.send(command);
    } catch (error) {
        if (error instanceof ConditionalCheckFailedException || error?.name === "ConditionalCheckFailedException") return false;
        throw error;
    }
}

// The table client: each call gives up after 1.5 seconds, half a second to
// connect and a second to answer (DynamoDB usually answers in a few milliseconds), so a stalled call fails within the sign-up
// function's time (service.mjs) and the invite can be put back, instead of
// the function timing out partway. One try only: a retry of a write that
// landed but answered slowly would trip over its own write (or count twice).
// The service already copes with a call whose answer is lost (faults-test.mjs).
export function tableClient({ endpoint = process.env.DYNAMODB_ENDPOINT, requestTimeout = 1000, ...rest } = {}) {
    // throwOnRequestTimeout: newer SDKs only log a warning at requestTimeout without it
    return new DynamoDBClient({ ...(endpoint && { endpoint }), requestHandler: { requestTimeout, connectionTimeout: 500, throwOnRequestTimeout: true }, maxAttempts: 1, ...rest });
}

export function dynamoStore({
    client = tableClient(),
    signupsTable = process.env.SIGNUPS_TABLE_NAME,
    countersTable = process.env.COUNTERS_TABLE_NAME
} = {}) {
    const key = (email) => ({ email: S(email) });

    return {
        async getSignup(email) {
            const { Item } = await client.send(new GetItemCommand({ TableName: signupsTable, Key: key(email), ConsistentRead: true }));
            return plain(Item);
        },

        // Adds a queued sign-up; false if the address has already signed up
        async createSignup({ email, name, organization, signedUpAt }) {
            const done = await conditional(client, new PutItemCommand({
                TableName: signupsTable,
                Item: {
                    email: S(email), name: S(name), signedUpAt: S(signedUpAt), status: S("queued"),
                    ...(organization && { organization: S(organization) })
                },
                ConditionExpression: "attribute_not_exists(email)"
            }));
            return done !== false;
        },

        // Records whether a sign-up has one of the first-N places (1) or not (0),
        // once: refused if the row isn't there, already has an answer, or isn't
        // queued any more ("invite the next N" took it, so no place is needed).
        // decidedBy (the deciding request's token) shows whose answer it is.
        async markAutoInvite(email, value, token) {
            await client.send(new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET autoInvite = :value, decidedBy = :token",
                ConditionExpression: "attribute_exists(email) AND attribute_not_exists(autoInvite) AND #status = :queued",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":value": N(value), ":token": S(token), ":queued": S("queued") }
            }));
        },

        // Moves a sign-up that's queued, or stuck "inviting" since before
        // `staleBefore`, to "inviting" and returns it; null if it's neither
        // (someone else is inviting it right now, or it's invited)
        async claim(email, at, staleBefore) {
            const done = await conditional(client, new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET #status = :inviting, claimedAt = :at",
                ConditionExpression: "#status = :queued OR (#status = :inviting AND claimedAt < :stale)",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":inviting": S("inviting"), ":queued": S("queued"), ":at": S(at), ":stale": S(staleBefore) },
                ReturnValues: "ALL_NEW"
            }));
            return done ? plain(done.Attributes) : null;
        },

        // Keeps a newly made code on the row, before it's emailed
        async saveCode(email, { code, link, expiresAt }, claimedAt) {
            await client.send(new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET code = :code, link = :link, expiresAt = :expiresAt",
                ConditionExpression: "#status = :inviting AND claimedAt = :claimedAt",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":inviting": S("inviting"), ":claimedAt": S(claimedAt), ":code": S(code), ":link": S(link), ":expiresAt": S(expiresAt ?? "") }
            }));
        },

        // Puts a sign-up whose invite didn't go out back in the queue, in its
        // old place (its signedUpAt is unchanged). With failed, counts a failure;
        // with giveUp, sets it aside as "failed" instead, out of the queue.
        async release(email, claimedAt, { failed = false, giveUp = false } = {}) {
            await conditional(client, new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET #status = :status" + (failed ? " ADD failures :one" : ""),
                ConditionExpression: "#status = :inviting AND claimedAt = :claimedAt",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                    ":status": S(giveUp ? "failed" : "queued"), ":inviting": S("inviting"), ":claimedAt": S(claimedAt),
                    ...(failed && { ":one": N(1) })
                }
            }));
        },

        async markInvited(email, at, claimedAt) {
            await client.send(new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET #status = :invited, invitedAt = :at, lastEmailedAt = :at REMOVE claimedAt",
                ConditionExpression: "#status = :inviting AND claimedAt = :claimedAt",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":invited": S("invited"), ":inviting": S("inviting"), ":at": S(at), ":claimedAt": S(claimedAt) }
            }));
        },

        // Records a re-sent invite, if the last email went before `before` and
        // fewer than `maxResends` have been re-sent; false otherwise. Counts it in
        // `resends`. One request wins when two arrive together.
        async markEmailed(email, at, before, maxResends) {
            const done = await conditional(client, new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: "SET lastEmailedAt = :at ADD resends :one",
                ConditionExpression: "#status = :invited AND (attribute_not_exists(lastEmailedAt) OR lastEmailedAt < :before)" +
                    " AND (attribute_not_exists(resends) OR resends < :max)",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":at": S(at), ":before": S(before), ":invited": S("invited"), ":one": N(1), ":max": N(maxResends) }
            }));
            return done !== false;
        },

        // Undoes markEmailed when the re-send didn't go out (a cap, or SES
        // failed), so trying again isn't blocked for the re-send gap and the
        // re-send isn't counted. Only if lastEmailedAt is still the `at` that
        // markEmailed set.
        async unmarkEmailed(email, at, previous) {
            await conditional(client, new UpdateItemCommand({
                TableName: signupsTable,
                Key: key(email),
                UpdateExpression: (previous ? "SET lastEmailedAt = :previous" : "REMOVE lastEmailedAt") + " ADD resends :minus",
                ConditionExpression: "lastEmailedAt = :at",
                ExpressionAttributeValues: { ":at": S(at), ":minus": N(-1), ...(previous && { ":previous": S(previous) }) }
            }));
        },

        // The first `limit` sign-ups waiting for an invite, oldest first: the
        // queued ones, and any stuck "inviting" since before `staleBefore`
        async listQueued(limit, staleBefore) {
            const queued = await client.send(new QueryCommand({
                TableName: signupsTable,
                IndexName: "status-index",
                KeyConditionExpression: "#status = :queued",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":queued": S("queued") },
                ScanIndexForward: true,
                Limit: limit
            }));
            // Stuck ones are rare, so this reads every "inviting" row and keeps the stale ones
            const stuck = [];
            let ExclusiveStartKey;
            do {
                const page = await client.send(new QueryCommand({
                    TableName: signupsTable,
                    IndexName: "status-index",
                    KeyConditionExpression: "#status = :inviting",
                    FilterExpression: "claimedAt < :stale",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: { ":inviting": S("inviting"), ":stale": S(staleBefore) },
                    ScanIndexForward: true,
                    ExclusiveStartKey
                }));
                stuck.push(...(page.Items ?? []));
                ExclusiveStartKey = page.LastEvaluatedKey;
            } while (ExclusiveStartKey);
            // The index can lag a status change, so a row just moved between "queued" and "inviting"
            // may be in both answers: keep each address once, or a run would try the same person twice
            const once = new Map([...(queued.Items ?? []), ...stuck].map(plain).map((r) => [r.email, r]));
            return [...once.values()].sort((a, b) => a.signedUpAt.localeCompare(b.signedUpAt)).slice(0, limit);
        },

        // Takes one from a counter that allows `max`; false when it's used up.
        // removeAt (epoch seconds), when given, lets DynamoDB delete the row later.
        async take(counter, max, removeAt) {
            // The condition below lets the first one through when the row doesn't exist yet, whatever max is
            if (!(max >= 1)) return false;
            const done = await conditional(client, new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S(counter) },
                UpdateExpression: removeAt ? "ADD n :one SET removeAt = :removeAt" : "ADD n :one",
                ConditionExpression: "attribute_not_exists(n) OR n < :max",
                ExpressionAttributeValues: { ":one": N(1), ":max": N(max), ...(removeAt && { ":removeAt": N(removeAt) }) }
            }));
            return done !== false;
        },

        // Gives one back to a counter, after what it was taken for didn't happen
        async giveBack(counter) {
            await conditional(client, new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S(counter) },
                UpdateExpression: "ADD n :minus",
                ConditionExpression: "n > :zero",
                ExpressionAttributeValues: { ":minus": N(-1), ":zero": N(0) }
            }));
        },

        // Starts an "invite the next N" run: takes the lock on the invite-run row,
        // if no run holds it (lockedUntil now or past, or none), and records the run.
        // With ifLastRun (a runId, or null for none), only if the last run is still
        // that one, so a start the caller asked for after seeing that run can't
        // follow another run that started since. Never with the runId the row
        // already holds. False when refused.
        async startRun({ runId, startToken, startedAt, startedBy, count, lockedUntil, ifLastRun }) {
            const done = await conditional(client, new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S("invite-run") },
                UpdateExpression: "SET runId = :runId, startToken = :startToken, startedAt = :startedAt, #count = :count, lockedUntil = :lockedUntil" +
                    (startedBy ? ", startedBy = :startedBy" : "") + " REMOVE finishedAt, #result" + (startedBy ? "" : ", startedBy"),
                // Never twice with the same runId: a repeat of the same start (Lambda can deliver an event twice)
                ConditionExpression: "(attribute_not_exists(lockedUntil) OR lockedUntil <= :startedAt) AND (attribute_not_exists(runId) OR runId <> :runId)" +
                    (ifLastRun === undefined ? "" : ifLastRun === null ? " AND attribute_not_exists(runId)" : " AND runId = :ifLastRun"),
                ExpressionAttributeNames: { "#count": "count", "#result": "result" },
                ExpressionAttributeValues: {
                    ":runId": S(runId), ":startToken": S(startToken), ":startedAt": S(startedAt), ":count": N(count), ":lockedUntil": S(lockedUntil),
                    ...(startedBy && { ":startedBy": S(startedBy) }),
                    ...(typeof ifLastRun === "string" && { ":ifLastRun": S(ifLastRun) })
                }
            }));
            return done !== false;
        },

        // Records a run's answer and frees the lock, only if the row is still this
        // start's (its startToken) and still locked; false otherwise (another start's
        // row, a lock freed by hand, or an answer already recorded). A lapsed lock no newer run has
        // taken is still finished: it lapses only after the function's timeout, so no run is then going.
        async finishRun(startToken, finishedAt, result) {
            const done = await conditional(client, new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S("invite-run") },
                UpdateExpression: "SET finishedAt = :finishedAt, #result = :result REMOVE lockedUntil",
                ConditionExpression: "startToken = :startToken AND attribute_exists(lockedUntil)",
                ExpressionAttributeNames: { "#result": "result" },
                ExpressionAttributeValues: { ":startToken": S(startToken), ":finishedAt": S(finishedAt), ":result": S(JSON.stringify(result)) }
            }));
            return done !== false;
        },

        // The invite-run row, with result parsed; null if there's never been a run
        async getRun() {
            const { Item } = await client.send(new GetItemCommand({ TableName: countersTable, Key: { key: S("invite-run") }, ConsistentRead: true }));
            const run = plain(Item);
            if (run?.result !== undefined) run.result = JSON.parse(run.result);
            return run;
        },

        // A console start's record (invite-run#<runId>), once it has finished: startedAt,
        // startedBy, count, finishedAt and result. Replaces a refusal recorded for the
        // same runId, as the run went after all. Safe to repeat.
        async recordRunFinished(runId, { startedAt, startedBy, count, finishedAt, result }, removeAt) {
            await client.send(new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S(`invite-run#${runId}`) },
                UpdateExpression: "SET runId = :runId, startedAt = :startedAt, #count = :count, finishedAt = :finishedAt, #result = :result, removeAt = :removeAt" +
                    (startedBy ? ", startedBy = :startedBy" : "") + " REMOVE refusedAt, refused",
                ExpressionAttributeNames: { "#count": "count", "#result": "result" },
                ExpressionAttributeValues: {
                    ":runId": S(runId), ":startedAt": S(startedAt), ":count": N(count), ":finishedAt": S(finishedAt),
                    ":result": S(JSON.stringify(result)), ":removeAt": N(removeAt), ...(startedBy && { ":startedBy": S(startedBy) })
                }
            }));
        },

        // A console start's record, when it was refused: refusedAt and refused (the
        // error it answered). Only if there's no record yet, so it never hides a run
        // that went. False if there was one.
        async recordRunRefused(runId, refusedAt, refused, removeAt) {
            const done = await conditional(client, new UpdateItemCommand({
                TableName: countersTable,
                Key: { key: S(`invite-run#${runId}`) },
                UpdateExpression: "SET runId = :runId, refusedAt = :refusedAt, refused = :refused, removeAt = :removeAt",
                ConditionExpression: "attribute_not_exists(#key)",
                ExpressionAttributeNames: { "#key": "key" },
                ExpressionAttributeValues: { ":runId": S(runId), ":refusedAt": S(refusedAt), ":refused": S(refused), ":removeAt": N(removeAt) }
            }));
            return done !== false;
        },

        // A console start's record, with result parsed; null if there's none
        async getRunRecord(runId) {
            const { Item } = await client.send(new GetItemCommand({ TableName: countersTable, Key: { key: S(`invite-run#${runId}`) }, ConsistentRead: true }));
            const record = plain(Item);
            if (record?.result !== undefined) record.result = JSON.parse(record.result);
            return record;
        },

        async count(counter) {
            const { Item } = await client.send(new GetItemCommand({ TableName: countersTable, Key: { key: S(counter) }, ConsistentRead: true }));
            return Item?.n ? Number(Item.n.N) : 0;
        }
    };
}
