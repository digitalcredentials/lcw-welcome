# Sign-up service

The back end for the welcome page's early-access form (#3, #4). It keeps the sign-ups and the queue, invites the first 100 straight away, and emails each invite with a registration code from lcw-back-end. It's a small AWS SAM stack, deployed to the same AWS account as lcw-back-end.

## How it works

- **The form** posts `{ name, email, organization, website }` to `POST /signup`. `website` is the honeypot: a field people never see, so only a bot fills it in.
- **The first 100 sign-ups** (`AutoInviteLimit`) are invited straight away. The 100 counts people, not accounts made. If one of their invites fails, they keep their place among the 100 and stay first in the queue. They're invited when they sign up again, or by the next "invite the next N", whichever comes first, so later sign-ups can't overtake them.
- **Everyone after that is queued.** "Invite the next N" (`lcw-welcome-invite`) invites the next N in sign-up order. The admin console starts it; there's no public route to it.
- **One run of "invite the next N" at a time.** A run takes a lock (the `invite-run` row in the counters table) and frees it when done; a second run meanwhile answers "a run is already going" and invites nobody. The same row keeps the last run: when it started and finished, who started it (`startedBy`), and its answer, so the admin console can show it. Lambda never retries a run, as each retry would invite another N. See "Inviting the next group" below.
- **Each invite** asks lcw-back-end's `POST /registration-codes` for a code, then emails the link it answers from `support@lcw.app`. The link opens the wallet's register page with the code filled in. A code is used up when an account made with it is confirmed, and works for 90 days (lcw-back-end's settings).
- **Signing up again with the same email** re-sends the same code, at most once an hour and 3 times in all (`MaxResends`). A new code is never made, even after the old one expires: that would let one address set up a second wallet. Once the code has expired, signing up again sends nothing; they email support for a new one, as the wallet's register page already says. (A code made on a try that never finished, and expired before the invite went, is replaced.)
- **The invite email's "Share feedback" links the welcome page's feedback page**, `<WelcomeUrl>/feedback?from=invite-email`, which records it as "Link: invite-email". It's for anyone whose set-up goes wrong before they reach the wallet's own Share feedback button. With `WelcomeUrl` empty (the default), the email names that button instead, with no link.
- **The invite email holds nothing typed into the form**, not even the name. Anyone can sign up any address, so anything typed there would let a stranger send their own words from support@lcw.app.
- **Every accepted sign-up gets the same answer** (`202 { ok: true }`), so the form can't be used to find out who has signed up.
- **If an invite fails** (making the code or sending the email), the person goes back to their place in the queue and the team is alerted. A code is kept as soon as it's made, so trying again sends that same code. If a re-send fails, or hits the daily cap, its time is undone, so signing up again later isn't blocked for an hour.
- **An address SES refuses 3 times** (`MAX_FAILURES`, SES's `BadRequestException`) in "invite the next N" runs is set aside as `failed`, out of the queue, so it can't sit at the front of it. The runbook says how to put it back. Nothing else counts against the person: not lcw-back-end's errors (it answers 400 only to a broken request), an outage, throttling, a timeout, a table error or the daily cap. "Invite the next N" also stops after 3 failures of any kind in a row, since lcw-back-end or SES is then probably down or set up wrong (SES also answers `BadRequestException` to a bad sender address). So a setup mistake sets aside 3 people a run at most, with an alert, and the runbook puts them back. Refusals when someone signs up aren't counted, since nothing stops those.
- **Time limits:** reading the API key gives up after 2 seconds, making a code after 6, sending after 4, and each table call after 1.5. Table calls get one try each: a retry of a write that landed but answered slowly would trip over it. Sends get one try too, as a retried send could go twice, uncounted, except that a throttled send (which surely didn't go) is tried up to 3 times. An invite isn't started without 17 seconds left of the sign-up function's 22, so it isn't cut off partway; if one isn't started, the team is alerted to run "invite the next N".
- **A table error partway through** a sign-up, re-send or invite leaves nothing half-done: the step is undone, or finished when the person signs up again or the next "invite the next N" runs. `test/faults-test.mjs` checks this for every table call.
- **An invite that never finished** (the function timed out partway, say) counts as queued again after 15 minutes. The next "invite the next N", or the person signing up again, finishes it with the code already made. Each step of an invite checks it still holds the claim it made, so a slow invite that was taken over can't undo the one that took over (though both may send the email, so the person may get it twice).

## Misuse protection

| What | Setting | Default |
|---|---|---|
| A honeypot field | | |
| Sign-ups per network per hour: one IPv4 address, or one IPv6 /64, since an IPv6 user can switch between addresses in their /64. The page says "too many from your network" only for this limit. | `IpHourlyLimit` | 10 |
| One code per email address. Only plain ASCII addresses are accepted (no `< > " , ; ( )`, spaces or accented letters, so one address can't hide another), and no dots or hyphens where SES refuses them. | | |
| Invite emails per day (UTC). Reaching it stops invites until the next day and emails `AlertEmail`. People stay queued. | `DailyEmailCap` | 300 |
| Re-sent invites per day (UTC), counted apart from invites, so re-sending can't stop invites. Reaching it is logged, not alerted. | `ResendDailyCap` | 50 |
| Re-sends to one address, ever, so nobody can use sign-up to email one address over and over | `MaxResends` | 3 |
| Requests to the whole API (API Gateway answers 429 past it, and the page shows its "try again" message) | `DefaultRouteSettings` in `template.yaml` | 10 a second, bursts of 20 |

No CAPTCHA unless misuse shows up.

Limits to know about:

- **One person can take many of the first 100 places.** Addresses aren't confirmed before an invite, and `me+1@gmail.com`, `me+2@gmail.com` and any address at a catch-all domain each count as someone new. From 10 networks, a script could take all 100 within an hour and get 100 codes. A confirm-your-email step (or a CAPTCHA) would stop this; see the runbook for what to do if it happens.
- **Invites go to unconfirmed addresses, from an AWS account shared with lcw-back-end.** Many invites to addresses that don't exist would raise SES's bounce rate. Past AWS's limits, SES can pause sending for the whole account, which would stop the wallet's own emails too. Turning on SES's account-level suppression list, and bounce and complaint alarms, guards against this.
- **An invited address answers a little slower when it's re-sent**, since the email goes out before the answer. Someone timing answers could tell an address has been invited, at the cost of emailing that person (3 times at most).

- **The whole-API limit is shared.** A script sending more than 10 requests a second slows sign-up for everyone while it runs. AWS WAF can't be attached to an HTTP API, so the fix, if it happens, is a REST API with WAF rate rules, or a CAPTCHA.
- **A code can be made but never sent.** If lcw-back-end makes a code but its answer is lost (a timeout, say), the next try makes another. The first is never sent to anyone and is 16 random characters, so it can't be used in practice; it just sits unused in the coupons table. lcw-back-end could stop this by answering the same code for the same `issuedTo`.
- **An invite whose send failed without SES refusing it may have gone anyway**: one SES took over 4 seconds to answer, a dropped connection, or a 5xx from SES. It's tried again, which may send it twice; today's count keeps it, so the daily cap is never passed. Only a 4xx answer from SES (refused, throttled, sending paused), a connection never made, or no AWS credentials gives the email back. A re-send like that stays counted too, toward the day's and the address's limits.
- **A table error at the wrong moment can leave one first-100 place unused.** If a write about a place times out, it may still land later, so the place stays counted. Places are never given to two people. (If it happens to the 100th place, that person is queued instead.) In the same way, today's email count can end a little high, never low.
- **The per-network count is kept as an unsalted hash, for 2 hours** (DynamoDB deletes it after that). The hash hides the address at a glance, but someone who can read the table could work an IPv4 address out from it.

## What's where

- `template.yaml`: the API, the two functions, the two tables, and the alarms. `AlertEmail` hears about the daily cap, a failed invite, and any error or timeout in either function.
- `src/service.mjs`: the rules above.
- `src/store.mjs`: everything that reads or writes the tables, with the condition on each write that keeps two requests at once from inviting someone twice.
- `src/clients.mjs`: the API key, `POST /registration-codes`, and SES.
- `src/email.mjs`: the invite email. Its wording is item 6 of the alpha legal copy review, waiting on Legal (see `PLACEHOLDERS.md`).
- `src/signup.mjs`, `src/invite.mjs`: the two Lambda handlers.
- `src/package.json`: the AWS SDK clients are pinned to the version tested and deployed with the functions, rather than the one the Lambda runtime happens to ship, since the time limits on each call depend on how the SDK behaves.

Tables: `lcw-welcome-signups` (one row per email; `status` is `queued`, `inviting`, `invited` or `failed`; the code is kept on the row; `autoInvite` is 1 for one of the first 100 and 0 otherwise) and `lcw-welcome-counters` (the first-100 count, each day's invite emails and re-sends, and each network's sign-ups this hour).

## Test

```bash
cd signup/src
npm install
npm test                        # the rules, and the calls to lcw-back-end, SES and Parameter Store, all faked

# The tables' write conditions, against DynamoDB Local, with many requests at once
docker run --rm -d -p 8000:8000 --name lcw-welcome-ddb amazon/dynamodb-local
DYNAMODB_ENDPOINT=http://localhost:8000 npm run test:dynamodb
docker stop lcw-welcome-ddb
```

The page's side is tested with the rest of the page (`npm test` at the top of the repo).

### Smoke test: click through it

`npm run smoke` (in `signup/src`, with Docker running) runs the page and the real `signup.mjs` and `invite.mjs` handlers on your computer, with DynamoDB Local in Docker. Parameter Store, `POST /registration-codes` and SES are stood in for on `127.0.0.1:4601`, with made-up credentials, so nothing can reach real AWS and no email is sent.

- **The page:** http://localhost:4600. Sign up as you would.
- **The control panel:** http://localhost:4600/_smoke. It shows the table, every email SES was asked to send (open one to see it as it would arrive), and the log, with the lines that alert the team in red. Its buttons run "invite the next N" (and its dry run) as the terminal does, start it in the background as the admin console will, make code-making slow or fail, take the sign-up API down, and reset everything. It also shows the `invite-run` row: the run going now, or the last one.

Its settings are small, so each rule shows up within a few sign-ups: 2 invited straight away, 6 invite emails a day, 8 sign-ups an hour from one network, a re-send after 1 minute, 4 re-sends a day, and 2 re-sends per address. Each can be changed, for example `AUTO_INVITE_LIMIT=5 npm run smoke`. The invite email's Share feedback link opens the local feedback page; `WELCOME_URL= npm run smoke` shows the email with no welcome site address set. The stand-in SES refuses any address starting `refused` (`refused1@example.org`, say), to show an address being set aside as `failed` after 3 tries. Ctrl+C stops it and removes its Docker container.

## Deploy

Before the first deploy:

- **The API key** for `POST /registration-codes` must be in Parameter Store in this account, at `RegistrationCodeApiKeyParameter`. It's the same parameter lcw-back-end checks the key against. Never put the key in the page, the repo or a chat.
- **SES** must be able to send as `FromEmail` (`support@lcw.app`, so the `lcw.app` domain verified) and be out of sandbox mode, or it only sends to verified addresses.
- **Lambda concurrency:** "invite the next N" reserves one concurrent run (so only one can go at a time), and AWS requires 10 to stay unreserved. An account whose limit is still the new-account 10 can't deploy it until the limit is raised.

```bash
cd signup
sam build
sam deploy --guided   # once; it asks for each parameter and saves the answers to samconfig.toml
```

Parameters to check: `AllowedOrigins` (the welcome page's real address), `WelcomeUrl` (the same address, so the invite email links its feedback page; left empty, the email still goes, without the link), `RegistrationCodesUrl` (lcw-back-end's `RegistrationCodesUrl` output for that environment; it has no default, so it can't point at the wrong environment by mistake), and `AlertEmail`. After the first deploy, confirm the subscription email AWS sends to `AlertEmail`.

Then build the page with the stack's `SignupUrl` output:

```bash
SIGNUP_API=<SignupUrl> npm run build
```

## Removing the stack

The two tables are kept when the stack is deleted (`sam delete`), and have deletion protection on, so the queue and the first-100 count can't be lost by mistake. Deploying again finds them in the way, so to start over (a sandbox, say), delete them by hand after the stack, once sure. Each prints "Deleted" when done:

```bash
for t in lcw-welcome-signups lcw-welcome-counters; do
  aws dynamodb update-table --table-name "$t" --no-deletion-protection-enabled > /dev/null &&
  aws dynamodb wait table-exists --table-name "$t" &&
  aws dynamodb delete-table --table-name "$t" > /dev/null &&
  echo "Deleted $t"
done
```

## Running it

[RUNBOOK.md](RUNBOOK.md) covers the checks before launch, inviting the next group, what to do for each alert, answering people who write in, and turning sign-up off.

## Inviting the next group

The admin console starts "invite the next N" (digitalcredentials/lcw-admin-back-end#5). How it calls `lcw-welcome-invite`:

1. When showing the admin what a run would do (who would be invited, and the confirm button), read the `invite-run` row in the counters table (`CountersTableName` output; key `{"key": {"S": "invite-run"}}`, a consistent read), and keep its `runId`. A run is going while its `lockedUntil` is later than now: don't offer to start one then. (Allow a few seconds' slack: the run compares it with Lambda's clock, not the console's.) A dry run (`"dryRun": true`, a normal invoke) answers `TooManyRequestsException` whenever the function is busy, since only one invocation runs at a time: for the whole of a run (up to 15 minutes), and for a moment while a start is refused. Say a run is going, and to try again.
2. When the admin confirms, invoke it in the background (`InvocationType: Event`) with `{ "count": N, "runId": "<a new UUID>", "startedBy": "<the admin's email>", "ifLastRun": "<the runId kept in step 1>" }`, or `"ifLastRun": null` if there was no row. Send the runId kept when the admin was shown what would happen, not one read again at the click: then if another run has started meanwhile, this one is refused rather than inviting a group the admin didn't see. `ifLastRun` is required: a run that sends neither it nor `fromTerminal: true` (the terminal's way) is refused. `startedBy` must be an email address (it's kept as a label). Never retry the invoke.
3. Read this start's own record (key `{"key": {"S": "invite-run#<the runId sent>"}}`) and the row, both consistent reads, every few seconds:
   - The record has `finishedAt`: the run went and is done; `result` is its answer. Stop. (The row may already show a newer run, or, rarely, still show this one as going until its `lockedUntil`, if freeing the lock failed; the team is alerted then.)
   - The record has `refused`: it didn't start, and never will; `refused` says why. Stop.
   - The row's `runId` is the one sent: it's going. Keep reading both, for as long as the row's `lockedUntil` is later than now, until the record (or the row, with `finishedAt`) shows it done. Once the row is another run's, only the record tells. If `lockedUntil` passes with no `finishedAt` on either, it was cut off (a timeout or a crash); a run cut off keeps no record.

   If neither shows anything after about 90 seconds, say it didn't start. Lambda dropped it after holding it back for a minute, which leaves no trace at all; or the payload was refused as malformed, or the table failed, before a record could be kept (the log says which, by runId). Never show another run's result as this one's. Records are kept 7 days. The row holds: `runId`, `startedAt`, `startedBy`, `count`, and once it's done, `finishedAt` and `result` (the run's answer, as JSON: how many were `invited`, `skipped` and `failed`, and `capReached`, `stoppedEarly`, `stoppedOnFailures`; or `error`). It holds counts, not addresses, so deleting someone's sign-up removes their address everywhere; the sign-ups table says who was invited, and when. A row whose `lockedUntil` has passed, with no `finishedAt`, is a run that was cut off (a timeout or a crash); its lock has lapsed. Rarely, a start whose lock write timed out shows as going though it never ran, and then as cut off; the team is alerted ("a run couldn't start").

`ifLastRun` is what keeps two admins clicking at once to N people, not 2N. Lambda runs one at a time and holds a second background start back until the first has finished (up to a minute; after that it's dropped). Without `ifLastRun`, that held-back start would then find the lock free and invite another N. With it, it sees another run has started since its admin looked, and refuses. A refused background start leaves its record (`refused`) and a log line; the row still shows the run that went.

From a terminal, with AWS access (the fallback; RUNBOOK.md):

```bash
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 0 --function-name lcw-welcome-invite --cli-binary-format raw-in-base64-out \
  --payload '{"count": 25, "dryRun": true}' /dev/stdout   # who would be invited; sends nothing
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 0 --function-name lcw-welcome-invite --cli-binary-format raw-in-base64-out \
  --payload '{"count": 25, "startedBy": "you@example.org", "fromTerminal": true}' /dev/stdout   # invites them
```
