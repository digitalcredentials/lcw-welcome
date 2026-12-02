# Running sign-up

What to do before launch, day to day, and when something goes wrong. How it works is in [README.md](README.md).

All commands need AWS access to the account the stack is in. Emails are kept lowercase in the table, so look people up in lowercase.

## Before launch

After the first deploy (see README.md):

- [ ] The subscription email AWS sent to `AlertEmail` is confirmed.
- [ ] Alerts arrive. Set one alarm off by hand, check the email arrives, then set it back:
  ```bash
  aws cloudwatch set-alarm-state --alarm-name lcw-welcome-signup-problems --state-value ALARM --state-reason "TEST: checking alerts arrive"
  aws cloudwatch set-alarm-state --alarm-name lcw-welcome-signup-problems --state-value OK --state-reason "TEST done"
  ```
- [ ] The page is built with `SIGNUP_API` set to the stack's `SignupUrl` and is live at `AllowedOrigins`.
- [ ] One real sign-up end to end, with an address you can read, from the live page:
  - the invite arrives from support@lcw.app, and not in spam;
  - its link opens the wallet's register page with the code filled in;
  - its Share feedback link opens the live feedback page, with "Sent from" filled in as "Link: invite-email" (open the form, don't send it);
  - an account can be made with that code.
- [ ] Remove that test sign-up from the table (see "Removing someone"), then give its first-100 place back, since removing a row doesn't:
  ```bash
  aws dynamodb update-item --table-name lcw-welcome-counters --key '{"key":{"S":"auto-invites"}}' \
    --update-expression "ADD n :minus" --condition-expression "n > :zero" \
    --expression-attribute-values '{":minus":{"N":"-1"},":zero":{"N":"0"}}'
  ```
- [ ] If that invite didn't send ("AccessDenied" in the log): check SES in the console for a default configuration set or sending authorization policy on `lcw.app`, and whether the account is still in the SES sandbox.
- [ ] The rest of the launch list in the top-level README.md is done (the old shared code removed from `pws-coupons`, and so on).

## Day to day

**See who's waiting**: in the admin console's "Alpha sign-ups" tab, once it's there. Or:

```bash
aws dynamodb query --table-name lcw-welcome-signups --index-name status-index \
  --key-condition-expression "#s = :q" --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":q":{"S":"queued"}}' --select COUNT
```

**Invite the next group**: in the admin console's "Alpha sign-ups" tab (digitalcredentials/lcw-admin-front-end#5; until it's there, use the terminal, below). Pick how many, check who that would be, and confirm. People are invited in sign-up order. Each email counts toward the daily cap (300 by default), so keep a group under what's left of today's cap. The run goes on in the background (up to 15 minutes for 100); the tab shows it as going, then its result. Only one run can go at a time: the button is off while one is going, and if two people click at once, only one run goes.

The result says how many were invited and how many failed. "Stopped at the daily email limit" (`capReached`) means it stopped at the daily cap; "stopped after 3 failures in a row" (`stoppedOnFailures`) means lcw-back-end or SES is probably down (see the alerts below); "stopped early" (`stoppedEarly`) means it ran short of time. Whoever wasn't reached stays queued, in order: run it again once the cause is fixed.

**If the console isn't available**, someone with AWS access can run it from a terminal. Check with a dry run first, then invite:

```bash
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 0 --function-name lcw-welcome-invite --cli-binary-format raw-in-base64-out \
  --payload '{"count": 25, "dryRun": true}' /dev/stdout
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 0 --function-name lcw-welcome-invite --cli-binary-format raw-in-base64-out \
  --payload '{"count": 25, "startedBy": "you@example.org", "fromTerminal": true}' /dev/stdout
```

`--cli-read-timeout 0` and `AWS_MAX_ATTEMPTS=1` matter: without them, the AWS CLI gives up waiting after 60 seconds and tries again while the first run is still going. That try is refused (`TooManyRequestsException`, "Rate Exceeded", or `"a run is already going"`) and invites nobody, as is anyone else's run meanwhile. A dry run while a run is going is refused only by the first of those, from a terminal. Wait for the answer before running it again. The run shows in the console like any other, with your `startedBy`.

**See the run going now, or the last one** (what the console shows):

```bash
aws dynamodb get-item --table-name lcw-welcome-counters --key '{"key":{"S":"invite-run"}}' --consistent-read
```

`lockedUntil` later than now: a run is going. `finishedAt` and `result`: it's done, and `result` is its answer (how many were invited, skipped and failed; the sign-ups table says who). `lockedUntil` passed and no `finishedAt`: it was cut off (see "A run shown as going").

### A run shown as going

A run holds its lock until it's done, or at most a minute past the function's 15-minute timeout (`lockedUntil`). If the function crashed or timed out, no run can start until then; after that the lock lapses by itself, and the row shows a run with no `finishedAt`. If an alert said "a run's answer wasn't recorded, so the admin console shows it as going", the run did finish (its invites went; see the log), but the row still shows it as going until `lockedUntil`. If one said "a run couldn't start (runId …)", its lock may or may not have been taken: look at the row, and only if its `runId` is that one and it has a `lockedUntil` is the lock held, by a run that never ran.

Usually, wait for `lockedUntil` to pass. To free it sooner, first make sure no run is going: the log's last line for that run is "Invite the next N (count: …)" or "inviting the next group stopped", or nothing has been logged for over 15 minutes. Then, with the row's `runId`:

```bash
cat > free-run.json <<EOF
{":id": {"S": "<runId>"}, ":now": {"S": "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"}, ":r": {"S": "{\"error\": \"freed by hand\"}"}}
EOF
aws dynamodb update-item --table-name lcw-welcome-counters --key '{"key":{"S":"invite-run"}}' \
  --update-expression "SET finishedAt = :now, #r = :r REMOVE lockedUntil, startToken" --condition-expression "runId = :id AND attribute_exists(lockedUntil)" \
  --expression-attribute-names '{"#r":"result"}' --expression-attribute-values file://free-run.json
rm free-run.json
```

The console then shows that run as done, with the result "freed by hand". If it answers `ConditionalCheckFailedException`, the row isn't that run's, or holds no lock: nothing was changed.

Anyone the cut-off run was partway through inviting is invited by the next run, once 15 minutes have passed.

### A run's lock was freed while it was going

The alert "a run finished, but its lock had been freed by hand or another run had started" means a run went on after its lock was freed by hand (and perhaps another run started then). Its invites went (the log has its counts), but the row doesn't show it: it shows whatever came after, so don't free anything. Nobody is invited twice, even if two runs overlapped: each person is claimed by one run at a time. Next time, free a lock by hand only once sure no run is going (above).

### A run the console says didn't start

The alert "a run (runId …) finished, but its record wasn't kept" means the run went, but if a newer run replaced the `invite-run` row before the console looked, the console may say it didn't start. Tell whoever started it (the log line before it names the run's counts) not to start it again; if they already did, the people it invited were the next in the queue, so nobody was invited twice. Each console start keeps its own record, `invite-run#<runId>`, for 7 days:

```bash
aws dynamodb get-item --table-name lcw-welcome-counters --key '{"key":{"S":"invite-run#<runId>"}}' --consistent-read
```

`finishedAt` and `result`: it went, and `result` is its answer. `refused`: it didn't start, and why; but after this alert, a `refused` record for that runId may be wrong (a second copy of the start, which Lambda can deliver, refused after the run went), so go by the log. Nothing: it hasn't finished, or Lambda dropped the start, or (after this alert) the record wasn't kept.

## When an alert arrives

| Alert | What it means | What to do |
|---|---|---|
| `lcw-welcome-daily-email-cap-reached` | Today's emails (UTC) reached `DailyEmailCap`. No more invites go out until tomorrow (UTC). Nobody is lost: they stay queued, and anyone among the first 100 keeps their place. | Look at today's sign-ups. **If they look real**, raise `DailyEmailCap` (redeploy) or wait for tomorrow, then run "invite the next N". **If they look like junk**, see "A flood of junk sign-ups". |
| `lcw-welcome-signup-problems` | An invite failed, or a sign-up did. The person is back in their place in the queue, unless their invite has now failed 3 times. | Read the log (below). **"(making the code)"** means lcw-back-end's `/registration-codes` is failing: tell James. **"(sending the email)"** means SES is failing: check SES in the console (sending paused, a quota, the domain). **"3 invites failed in a row"** means one of those is down or set up wrong (SES refusing every address, say: check `FromEmail`). Once fixed, run "invite the next N"; the people who failed go first. **"set aside as failed"** means SES refused one address 3 times: see "Failed sign-ups". **"wasn't enough time left"** means an invite was too slow to start, in a sign-up's request or in an "invite the next N" run (which then stops early): they keep their place; run "invite the next N" to invite them, once no run is going. Often, DynamoDB or lcw-back-end is slow. **"a run's answer wasn't recorded, so the admin console shows it as going"** or **"a run couldn't start"**: see "A run shown as going". **"its lock had been freed by hand or another run had started"**: see "A run's lock was freed while it was going". **"it can't be told whether its answer was recorded"**: look at the row ("See the run going now, or the last one"); if it shows that run as going, see "A run shown as going". **"its record wasn't kept"**: see "A run the console says didn't start". |
| `lcw-welcome-signup-function-errors` / `lcw-welcome-invite-function-errors` | A function crashed or timed out. | Read its log. An invite cut off partway can be finished after 15 minutes, by the next "invite the next N" (run it) or by the person signing up again, with the code already made. |

Reading the logs:

```bash
aws logs tail /aws/lambda/lcw-welcome-signup --since 2h
aws logs tail /aws/lambda/lcw-welcome-invite --since 2h
```

The logs hold no names or emails, so match a failure to a person by its time in the table.

Warnings that don't alert, worth a look if they're frequent:

- **"that sign-up's code has expired"**: someone invited over 90 days ago signed up again. Nothing was sent; see "My code expired" below.

Re-sends have their own daily cap (`ResendDailyCap`, 50), which doesn't alert. A log line "A re-send was refused: today's re-sends are used up" means people signing up again didn't get their email that day. Many of these in one day is a sign of misuse, not real demand.

## When someone writes in

**"I didn't get my email."** Look them up:

```bash
aws dynamodb get-item --table-name lcw-welcome-signups --key '{"email":{"S":"person@example.org"}}'
```

- **`queued`:** they haven't been invited yet. They're emailed when their group is let in.
- **`invited`:** ask them to check spam. Signing up again on the page re-sends the same code, once an hour, up to 3 times (`resends` on the row counts them). After that, or if re-sends for the day are used up, send them the `link` from their row by hand. It's their own code, so nothing new is made.
- **`inviting`:** an invite is in progress or was cut off. After 15 minutes it can be finished: run "invite the next N", or ask them to sign up again.
- **`failed`:** their invite failed 3 times. See "Failed sign-ups".
- **Not found:** they didn't sign up with that address (or a typo). They can sign up again.

**"My code expired."** Codes last 90 days. Signing up again sends nothing once the code has expired, and this service never makes a second code for the same address, so a new one has to come from lcw-back-end and be sent by hand. *Open question: James to say how support makes a replacement code.*

**"Please delete my details."** See "Removing someone". Their row is gone at once, but the table's point-in-time backups keep a copy for up to 35 days, after which it's gone for good. Say so in the reply.

## Removing someone

```bash
aws dynamodb delete-item --table-name lcw-welcome-signups --key '{"email":{"S":"person@example.org"}}'
```

If they were among the first 100, their place isn't given back (see "Before launch" to give it back by hand).

If they were invited, ask James to remove the codes issued to their address in lcw-back-end too: all of them, since a request to make a code that timed out can leave an extra one. Otherwise their code keeps working, and if they signed up again they'd get a second one, since this service no longer remembers the first.

If an admin ever put them back in the queue from the admin console, its activity log keeps their email in that record. List their records, then delete each one by its `createdAt`:

```bash
aws dynamodb query --table-name lcw-admin-audit \
  --key-condition-expression "targetEmail = :e" \
  --expression-attribute-values '{":e":{"S":"person@example.org"}}' \
  --projection-expression "createdAt, #a" --expression-attribute-names '{"#a":"action"}'
aws dynamodb delete-item --table-name lcw-admin-audit \
  --key '{"targetEmail":{"S":"person@example.org"},"createdAt":{"S":"<createdAt from the list>"}}'
```

Only put-backs name a sign-up's email there; invite runs keep counts, not names. Like the sign-ups table, the activity log's point-in-time backups keep a copy for up to 35 days.

## Failed sign-ups

When SES refuses an address 3 times in "invite the next N" runs, its sign-up is set aside as `failed`, so it doesn't hold up the queue. Outages don't count toward this. SES gives the same refusal for a bad sender address, so if several are set aside at once with "3 invites failed in a row", check `FromEmail`, fix it, and put them all back. To list them:

```bash
aws dynamodb query --table-name lcw-welcome-signups --index-name status-index \
  --key-condition-expression "#s = :f" --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":f":{"S":"failed"}}'
```

If the address looks wrong, leave it, or remove it (see "Removing someone"). If SES refused it because of a setup mistake that's now fixed, put it back in the queue, in its old place by sign-up time:

```bash
aws dynamodb update-item --table-name lcw-welcome-signups --key '{"email":{"S":"person@example.org"}}' \
  --update-expression "SET #s = :q REMOVE failures" --condition-expression "#s = :f" \
  --expression-attribute-names '{"#s":"status"}' --expression-attribute-values '{":q":{"S":"queued"},":f":{"S":"failed"}}'
```

## Turning sign-up off

To stop all sign-ups at once (a flood of junk, or a problem being fixed):

```bash
aws lambda put-function-concurrency --function-name lcw-welcome-signup --reserved-concurrent-executions 0
```

The form then shows "We couldn't sign you up just now. Please try again in a few minutes." Nothing already in the table changes, and "invite the next N" still works. To turn it back on:

```bash
aws lambda delete-function-concurrency --function-name lcw-welcome-signup
```

## A flood of junk sign-ups

Signs: the daily cap reached early, or many sign-ups with made-up addresses.

1. Turn sign-up off (above).
2. Look at the newest rows in the table. Delete the junk ones that are still `queued`. Invited ones have already been emailed.
3. Before turning it back on, lower `IpHourlyLimit` (redeploy). If the junk comes from many networks, add a CAPTCHA. That's a code change to the page and the service.
