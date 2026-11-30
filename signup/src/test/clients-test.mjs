// The calls outside the service's tables (the API key, POST /registration-codes and SES), and the
// table client and store where no DynamoDB is needed (time limits, the queue listing each address once).
//   cd signup/src && npm test
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { mockClient } from "aws-sdk-client-mock";
import { apiKeyReader, codeMinter, sesMailer } from "../clients.mjs";
import { dynamoStore, tableClient } from "../store.mjs";
import { checker } from "./helpers.mjs";

const { check, done } = checker();

// --- The API key
{
    const ssm = mockClient(SSMClient);
    ssm.on(GetParameterCommand).resolves({ Parameter: { Value: "the-key" } });
    const read = apiKeyReader({ name: "/test/api-key", ssm: new SSMClient({ region: "us-east-1" }) });
    const first = await read(), second = await read();
    const calls = ssm.commandCalls(GetParameterCommand);
    check("the key comes from the named parameter, decrypted", first === "the-key" && calls[0].args[0].input.Name === "/test/api-key" && calls[0].args[0].input.WithDecryption === true);
    check("it's read once and kept", second === "the-key" && calls.length === 1);
    ssm.reset();
    ssm.on(GetParameterCommand).resolves({ Parameter: {} });
    const empty = apiKeyReader({ name: "/x", ssm: new SSMClient({ region: "us-east-1" }) });
    let threw = false;
    try { await empty(); } catch { threw = true; }
    check("an empty parameter is an error, not an empty key", threw);
    ssm.restore();
}

// --- A key lcw-back-end rejects is read again on the next try, not kept for 5 minutes
{
    const ssm = mockClient(SSMClient);
    let value = "old-key";
    ssm.on(GetParameterCommand).callsFake(() => ({ Parameter: { Value: value } }));
    const apiKey = apiKeyReader({ name: "/x", ssm: new SSMClient({ region: "us-east-1" }) });
    let accepts = "new-key", status = 401;
    const sent = [];
    const fetchImpl = async (url, init) => {
        sent.push(init.headers["x-api-key"]);
        const ok = init.headers["x-api-key"] === accepts;
        return { status: ok ? 201 : status, json: async () => ({ code: "LCW-A", link: "https://w.example/#/register?code=LCW-A" }) };
    };
    const mint = codeMinter({ url: "https://api.example/registration-codes", apiKey, fetchImpl });
    // Answers the code made, or "rejected", so a wrong answer is reported here instead of crashing the test
    const tryMint = () => mint("ann@example.org").then((m) => m.code, () => "rejected");
    const first = await tryMint();
    value = "new-key";   // the team replaces the key
    const second = await tryMint();
    check("after a 401, the next try reads the key again and uses the new one", first === "rejected" && second === "LCW-A" && sent.join() === "old-key,new-key" && ssm.commandCalls(GetParameterCommand).length === 2, sent);
    status = 403; accepts = "newer-key"; value = "newer-key";
    const third = await tryMint(), fourth = await tryMint();
    check("...and after a 403", third === "rejected" && fourth === "LCW-A" && sent.slice(2).join() === "new-key,newer-key", sent);
    status = 500; accepts = "none"; value = "other-key";
    const before = ssm.commandCalls(GetParameterCommand).length;
    await tryMint(); await tryMint();
    check("...but a 500 (an outage, not the key) doesn't make it read the key again", ssm.commandCalls(GetParameterCommand).length === before && sent.slice(4).join() === "newer-key,newer-key", sent);
    ssm.restore();
}

// --- POST /registration-codes
{
    const requests = [];
    const answer = { status: 201, body: { code: "LCW-ABC", link: "https://w.example/#/register?code=LCW-ABC", expiresAt: "2027-03-01T00:00:00.000Z" } };
    const fetchImpl = async (url, init) => {
        requests.push({ url, init });
        return { status: answer.status, json: async () => answer.body };
    };
    const mint = codeMinter({ url: "https://api.example/registration-codes", apiKey: async () => "the-key", fetchImpl });
    const minted = await mint("ann@example.org");
    const { url, init } = requests[0];
    check("it posts to the endpoint", url === "https://api.example/registration-codes" && init.method === "POST");
    check("with the key in x-api-key, as JSON", init.headers["x-api-key"] === "the-key" && init.headers["Content-Type"] === "application/json");
    check("with the person's email as issuedTo", JSON.parse(init.body).issuedTo === "ann@example.org");
    check("with a time limit", init.signal instanceof AbortSignal);
    check("and no following redirects, which would carry the key elsewhere", init.redirect === "error");
    check("and answers the code, link and expiry", minted.code === "LCW-ABC" && minted.link.endsWith("LCW-ABC") && minted.expiresAt === "2027-03-01T00:00:00.000Z");
    for (const [status, body, label] of [[401, { error: "Missing or wrong API key." }, "a 401"], [500, {}, "a 500"], [201, { code: "X" }, "a 201 with no link"], [500, { code: "LCW-X", link: "https://w.example/#/register?code=LCW-X" }, "a 500 with a body that looks right"], [200, { code: "LCW-X", link: "https://w.example/#/register?code=LCW-X" }, "a 200 (not 201)"]]) {
        answer.status = status; answer.body = body;
        let threw = false;
        try { await mint("ann@example.org"); } catch { threw = true; }
        check(`${label} is an error`, threw);
    }
}

// --- SES
{
    const ses = mockClient(SESv2Client);
    ses.on(SendEmailCommand).resolves({ MessageId: "1" });
    const send = sesMailer({ from: "support@lcw.app", ses: new SESv2Client({ region: "us-east-1" }) });
    await send({ to: "ann@example.org", subject: "S", text: "T", html: "<p>H</p>" });
    const input = ses.commandCalls(SendEmailCommand)[0].args[0].input;
    check("it sends from support@lcw.app to the person", input.FromEmailAddress === "support@lcw.app" && input.Destination.ToAddresses.join() === "ann@example.org");
    check("with the subject, text and HTML", input.Content.Simple.Subject.Data === "S" && input.Content.Simple.Body.Text.Data === "T" && input.Content.Simple.Body.Html.Data === "<p>H</p>");
    ses.restore();
}

// --- A stalled SES call gives up, instead of running until the function times out
{
    const { createServer } = await import("node:net");
    const sockets = [];
    const server = createServer((socket) => sockets.push(socket));   // accepts, never answers
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ses = new SESv2Client({ region: "us-east-1", endpoint: `http://127.0.0.1:${server.address().port}`, credentials: { accessKeyId: "x", secretAccessKey: "x" }, maxAttempts: 1 });
    const send = sesMailer({ from: "support@lcw.app", ses, timeoutMs: 300 });
    const started = Date.now();
    let error;
    // The test's own limit, so a send with no time limit fails here instead of hanging
    const tooLong = new Promise((resolve) => setTimeout(resolve, 3000).unref());
    try { await Promise.race([send({ to: "ann@example.org", subject: "S", text: "T", html: "H" }), tooLong]); } catch (e) { error = e; }
    const took = Date.now() - started;
    // It comes back with no HTTP status, which service.mjs takes as "SES may have sent it"
    check("a send SES never answers fails after the time limit, with no HTTP status", ["AbortError", "TimeoutError"].includes(error?.name) && error.$metadata?.httpStatusCode === undefined && took >= 250 && took < 3000, { took, error: error?.name });
    sockets.forEach((socket) => socket.destroy());
    server.close();
}

// --- How the real SDK reports each way a send can fail, which service.mjs relies on to tell
// "may have gone" (no answer, or a 5xx: stays counted) from "surely didn't" (a 4xx, or never
// connecting: given back). The default SES client, as deployed, tries a send once, never
// retrying one that may have gone; only a throttled send (a 429) is tried again, 3 tries at most.
{
    const { createServer } = await import("node:http");
    const net = await import("node:net");
    const saved = { ...process.env };
    let server;
    try {
        Object.assign(process.env, { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "x" });
        delete process.env.AWS_PROFILE;
        const trySend = async (endpoint) => {
            process.env.AWS_ENDPOINT_URL_SESV2 = endpoint;
            const send = sesMailer({ from: "support@lcw.app", throttledWaitMs: 10 });   // the default client
            try { await send({ to: "ann@example.org", subject: "S", text: "T", html: "H" }); return "sent"; } catch (error) { return error; }
        };
        let tries = 0;
        const json = (res, status, type, body) => res.writeHead(status, { "Content-Type": "application/json", ...(type && { "x-amzn-ErrorType": type }) }).end(JSON.stringify(body));
        const answers = {
            "/drop": (req, res) => req.socket.destroy(),
            "/500": (req, res) => json(res, 500, "InternalFailure", { message: "oops" }),
            "/400": (req, res) => json(res, 400, "BadRequestException", { message: "Illegal address" }),
            "/429": (req, res) => json(res, 429, "TooManyRequestsException", { message: "Maximum sending rate exceeded" }),
            "/429-then-ok": (req, res) => (tries < 3 ? json(res, 429, "TooManyRequestsException", { message: "slow down" }) : json(res, 200, null, { MessageId: "m1" }))
        };
        server = createServer((req, res) => {
            tries++;
            const answer = answers[req.url.split("/v2")[0]];
            answer ? answer(req, res) : res.writeHead(404).end();
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        const result = {};
        for (const path of Object.keys(answers)) {
            tries = 0;
            const error = await trySend(base + path);
            result[path] = error === "sent" ? { sent: true, tries } : { status: error?.$metadata?.httpStatusCode, code: error?.code, name: error?.name, tries };
        }
        const closed = net.createServer();
        await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
        const closedPort = closed.address().port;
        await new Promise((resolve) => closed.close(resolve));
        const refused = await trySend(`http://127.0.0.1:${closedPort}`);
        check("the default SES client tries a send once, never retrying one that failed (other than throttled)", ["/drop", "/500", "/400"].every((p) => result[p].tries === 1), result);
        check("a dropped connection comes back with no status (so it may have gone)", result["/drop"].status === undefined && result["/drop"].name !== undefined, result["/drop"]);
        check("a 5xx comes back with its status (so it may have gone)", result["/500"].status === 500, result["/500"]);
        check("a refusal comes back as BadRequestException with status 400 (so it surely didn't go)", result["/400"].status === 400 && result["/400"].name === "BadRequestException", result["/400"]);
        check("a throttled send is tried again, and sent once SES lets it through", result["/429-then-ok"].sent === true && result["/429-then-ok"].tries === 3, result["/429-then-ok"]);
        check("...but 3 tries at most, then fails with its 429 (so it surely didn't go)", result["/429"].status === 429 && result["/429"].tries === 3, result["/429"]);
        check("a connection never made comes back as ECONNREFUSED, with no status (so it surely didn't go)", refused?.code === "ECONNREFUSED" && refused?.$metadata?.httpStatusCode === undefined, { code: refused?.code, name: refused?.name });
    } finally {
        server?.close();
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
}

// --- A throttled send that runs out of time while waiting answers the 429, not a timeout
{
    let tries = 0;
    const ses = { send: async () => { tries++; throw Object.assign(new Error("slow down"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429 } }); } };
    const send = sesMailer({ from: "support@lcw.app", ses, timeoutMs: 50, throttledWaitMs: 3000 });
    let error;
    const started = Date.now();
    try { await send({ to: "ann@example.org", subject: "S", text: "T", html: "H" }); } catch (e) { error = e; }
    const took = Date.now() - started;
    check("a throttled send that runs out of time while waiting fails with its 429, not as a timeout, without trying again", error?.$metadata?.httpStatusCode === 429 && tries === 1, { tries, error: error?.name });
    check("...as soon as the time limit is up, not once the wait is over", took < 1500, { took });
}
// --- Every throttled try shares the send's one time limit
{
    const signals = [];
    const ses = { send: async (command, options) => { signals.push(options.abortSignal); if (signals.length < 3) throw Object.assign(new Error("slow down"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429 } }); } };
    await sesMailer({ from: "support@lcw.app", ses, throttledWaitMs: 1 })({ to: "ann@example.org", subject: "S", text: "T", html: "H" });
    check("throttled tries all share the send's one time limit", signals.length === 3 && signals.every((sig) => sig instanceof AbortSignal && sig === signals[0]), signals.length);
}

// --- The queue lists each address once, even when the index's lag puts a row in both the
// "queued" and the stuck-"inviting" answers
{
    const { DynamoDBClient, QueryCommand } = await import("@aws-sdk/client-dynamodb");
    const ddb = mockClient(DynamoDBClient);
    const item = (email, status, signedUpAt) => ({ email: { S: email }, status: { S: status }, signedUpAt: { S: signedUpAt }, claimedAt: { S: "2026-12-15T14:00:00.000Z" } });
    ddb.on(QueryCommand, { ExpressionAttributeValues: { ":queued": { S: "queued" } } }, false)
        .resolves({ Items: [item("p1@example.org", "queued", "2026-12-15T10:00:00.000Z"), item("p2@example.org", "queued", "2026-12-15T11:00:00.000Z")] });
    ddb.on(QueryCommand, { ExpressionAttributeValues: { ":inviting": { S: "inviting" } } }, false)
        .resolves({ Items: [item("p1@example.org", "inviting", "2026-12-15T10:00:00.000Z"), item("p0@example.org", "inviting", "2026-12-15T09:00:00.000Z")] });
    const store = dynamoStore({ client: new DynamoDBClient({ region: "us-east-1" }), signupsTable: "s", countersTable: "c" });
    const listed = await store.listQueued(10, "2026-12-15T14:45:00.000Z");
    const asked = ddb.commandCalls(QueryCommand).length;
    check("a row in both answers is listed once, in sign-up order", asked === 2 && listed.map((r) => r.email).join() === "p0@example.org,p1@example.org,p2@example.org", { asked, listed: listed.map((r) => r.email) });
    ddb.restore();
}

// --- A stalled table call gives up too, after its tries
{
    const { createServer } = await import("node:net");
    const sockets = [];
    const server = createServer((socket) => sockets.push(socket));   // accepts, never answers
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = tableClient({ endpoint: `http://127.0.0.1:${server.address().port}`, region: "us-east-1", credentials: { accessKeyId: "x", secretAccessKey: "x" } });
    const store = dynamoStore({ client, signupsTable: "s", countersTable: "c" });
    const started = Date.now();
    let error;
    const tooLong = new Promise((resolve) => setTimeout(resolve, 5000).unref());
    try { await Promise.race([store.getSignup("a@example.org"), tooLong]); } catch (e) { error = e; }
    const took = Date.now() - started;
    check("a table call that's never answered fails after its 1-second answer limit (the default), with one try, never a retry", error !== undefined && took >= 900 && took < 2000 && sockets.length === 1, { took, tries: sockets.length, error: error?.name });
    sockets.forEach((socket) => socket.destroy());
    server.close();
}

done();
