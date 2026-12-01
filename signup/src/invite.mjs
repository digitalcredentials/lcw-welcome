// "Invite the next N": invites the next N people in the queue, in sign-up
// order. Not on the public API. The admin console (lcw-admin-back-end) starts
// it with lambda:InvokeFunction, so only people signed in there can run it.
//   { "count": 25, "dryRun": true }
//       -> { dryRun, wouldInvite: [{ email, name, organization, signedUpAt }] }
//   { "count": 25, "runId": "<a new id>", "startedBy": "admin@example.org", "ifLastRun": "<runId>" or null }
//       -> { runId, invited: [emails], skipped, failed, capReached, stoppedEarly, stoppedOnFailures }
//   { "count": 25, "startedBy": "you@example.org", "fromTerminal": true }   (from a terminal, RUNBOOK.md)
//   A run needs ifLastRun or fromTerminal, not both. runId (1 to 100 letters, digits or hyphens; made
//   if not given) and startedBy (whoever started it) are optional. Anything not as above ->
//   { error }, with nothing invited. While another run is going -> { error: "a run is already going" }.
//   The caller must check for error: it's an answer, not a failed invocation, so it doesn't alarm.
//
// How the admin console starts it: in the background (InvocationType "Event"),
// since a run can take up to 15 minutes. It first reads the counters table's
// invite-run row (store.mjs) and doesn't start a run while one is going. Then
// it sends ifLastRun: that row's runId, or null if there's no row. A run
// refuses if another has started since that row was read, so two admins
// clicking at once invite N people, not 2N, even if Lambda holds the second
// start back until the first run has finished (ReservedConcurrentExecutions: 1).
// It also sends a new runId of its own. A background run's answer goes nowhere,
// so the console waits for the invite-run row to hold that runId, then reads
// the run there, with when it started and finished and startedBy. A start
// with a runId the row already holds is refused, so an event Lambda delivers
// twice runs once.
//
// Run from a terminal instead (RUNBOOK.md), it answers when done.
// fromTerminal: true skips the ifLastRun check; one run at a time still holds.
//
// No invoke is ever retried, by Lambda (template.yaml's EventInvokeConfig) or
// by the caller: a retry is a second run, which invites another N.
//
// "Invite the next N" can invite a few fewer than N, if someone in the queue was
// invited a moment before (the queue's index lags a little; they're counted as
// skipped), or signed up seconds ago. It doesn't top up from further down the
// queue. A second run after the first has finished invites the next N, as asked.
// It stops early if the daily email cap is reached, the function is about to
// time out, or 3 invites fail in a row (lcw-back-end or SES is probably down);
// whoever is left stays queued.
import { dynamoStore } from "./store.mjs";
import { apiKeyReader, codeMinter, sesMailer } from "./clients.mjs";
import { configFromEnv, makeService, describeError } from "./service.mjs";

const service = makeService({
    store: dynamoStore(),
    mintCode: codeMinter({ apiKey: apiKeyReader() }),
    sendEmail: sesMailer(),
    config: configFromEnv()
});

export const handler = async (event, context) => {
    let result;
    try {
        result = await service.inviteNext({
            count: event?.count,
            dryRun: event?.dryRun,
            startedBy: event?.startedBy,
            ifLastRun: event?.ifLastRun,
            fromTerminal: event?.fromTerminal,
            runId: event?.runId,
            timeLeft: () => context?.getRemainingTimeInMillis?.() ?? Infinity
        });
    } catch (error) {
        console.error("INVITE_FAILED: inviting the next group stopped:", describeError(error, { stack: true }));
        throw error;
    }
    // Counts only: the answer goes to the admin console, the log keeps no addresses
    const counts = Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.length : v]));
    // The runId sent, if any, so a console's start can be found in the log even when it was refused
    const sent = typeof event?.runId === "string" ? `, runId ${JSON.stringify(event.runId.slice(0, 100))}` : "";
    console.log(`Invite the next N (count: ${JSON.stringify(event?.count ?? null)}${event?.dryRun === true ? ", dry run" : ""}${sent}):`, JSON.stringify(counts));
    return result;
};
