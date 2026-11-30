// The two things the service reaches outside its own tables for:
// lcw-back-end's POST /registration-codes, and SES.
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

// How long a container keeps the API key before reading it again, so a
// replaced key takes effect without a deploy (the same as lcw-back-end)
const KEY_CACHE_MS = 5 * 60 * 1000;

// The API key for POST /registration-codes, from Parameter Store. It lets
// its holder create wallet accounts, so it stays on the server: never in
// the page, the repo or a log.
export function apiKeyReader({ name = process.env.API_KEY_PARAMETER, ssm = new SSMClient() } = {}) {
    let cached, cachedAt = 0;
    const read = async () => {
        if (!cached || Date.now() - cachedAt > KEY_CACHE_MS) {
            const { Parameter } = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }), { abortSignal: AbortSignal.timeout(2000) });
            if (!Parameter?.Value) throw new Error("The API key parameter is empty");
            cached = Parameter.Value;
            cachedAt = Date.now();
        }
        return cached;
    };
    // Called when lcw-back-end rejects the key, so the next try reads it again instead of waiting out the 5 minutes.
    // A key that stays wrong costs a read per invite, but "invite the next N" stops after 3 failures in a row.
    read.forget = () => { cached = undefined; };
    return read;
}

// Makes one person's code. Answers { code, link, expiresAt }; throws if lcw-back-end didn't make one.
export function codeMinter({ url = process.env.REGISTRATION_CODES_URL, apiKey, fetchImpl = fetch, timeoutMs = 6000 } = {}) {
    return async (email) => {
        const response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-api-key": await apiKey() },
            body: JSON.stringify({ issuedTo: email }),
            // A redirect would carry the key to wherever it points, so it's an error instead
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (response.status === 401 || response.status === 403) apiKey.forget?.();
        if (response.status !== 201) throw Object.assign(new Error(`POST /registration-codes answered ${response.status}`), { status: response.status });
        const { code, link, expiresAt } = await response.json();
        if (typeof code !== "string" || typeof link !== "string") throw new Error("POST /registration-codes answered without a code and link");
        return { code, link, expiresAt };
    };
}

// Sends one email. Gives up after timeoutMs, so a stalled send fails while
// there's still time to put the sign-up back, well inside the function's timeout.
// The SDK's own retries are off: they'd also retry a send that may have gone
// (a dropped connection, a 5xx), sending it twice, uncounted. Such a send is put
// back and tried again by the service instead, which counts it. Only a throttled
// send (a 429, so surely not sent) is tried again here, up to 3 tries in all,
// within the same time limit.
export function sesMailer({ from = process.env.FROM_EMAIL, ses = new SESv2Client({ maxAttempts: 1 }), timeoutMs = 4000, throttledWaitMs = 250 } = {}) {
    return async ({ to, subject, text, html }) => {
        const abortSignal = AbortSignal.timeout(timeoutMs);
        for (let tries = 1; ; tries++) {
            try {
                await ses.send(new SendEmailCommand({
                    FromEmailAddress: from,
                    Destination: { ToAddresses: [to] },
                    Content: { Simple: { Subject: { Data: subject, Charset: "UTF-8" }, Body: { Text: { Data: text, Charset: "UTF-8" }, Html: { Data: html, Charset: "UTF-8" } } } }
                }), { abortSignal });
                return;
            } catch (error) {
                if (error?.$metadata?.httpStatusCode !== 429 || tries >= 3 || abortSignal.aborted) throw error;
                // Waits, but no longer than the time limit allows
                await new Promise((resolve) => {
                    const done = () => { clearTimeout(timer); abortSignal.removeEventListener("abort", done); resolve(); };
                    const timer = setTimeout(done, throttledWaitMs * tries);
                    abortSignal.addEventListener("abort", done, { once: true });
                });
                // Out of time while waiting: answer the throttling, which surely didn't send, not a timeout, which may have
                if (abortSignal.aborted) throw error;
            }
        }
    };
}
