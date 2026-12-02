// The settings in template.yaml that keep "invite the next N" to one run at
// a time, never retried. Losing one of them lets a run invite another N.
//   cd signup/src && npm test
import { readFile } from "node:fs/promises";
import { checker } from "./helpers.mjs";

const { check, done } = checker();
const template = await readFile(new URL("../../template.yaml", import.meta.url), "utf8");

// The InviteFunction resource: from its name to the next resource at the same indent
const start = template.indexOf("\n  InviteFunction:\n");
const end = template.slice(start + 1).search(/\n  [A-Za-z]+:\n/);
const invite = template.slice(start, end === -1 ? undefined : start + 1 + end);
const setting = (name) => invite.match(new RegExp(`^\\s+${name}:\\s*(\\S+)\\s*$`, "m"))?.[1];

check("the template has an InviteFunction resource", start !== -1 && invite.includes("Handler: invite.handler"));
check("ReservedConcurrentExecutions: 1 (one run at a time)", setting("ReservedConcurrentExecutions") === "1");
check("EventInvokeConfig is set on InviteFunction", /^      EventInvokeConfig:\s*$/m.test(invite));
check("MaximumRetryAttempts: 0 (a failed background run isn't retried)", setting("MaximumRetryAttempts") === "0");
check("MaximumEventAgeInSeconds: 60 (a held-back start is dropped after a minute, not kept 6 hours)", setting("MaximumEventAgeInSeconds") === "60");
check("Timeout: 900 (the run's lock is held up to 15 minutes and a minute more)", setting("Timeout") === "900");
check("the counters table's name is an output, for the admin console", /^  CountersTableName:\s*$/m.test(template) && template.includes("Value: !Ref CountersTable"));

// The welcome site's address, which the invite email links for feedback (#26). CloudFormation
// checks AllowedPattern as a Java regex; this pattern means the same in JavaScript.
const welcome = template.match(/^  WelcomeUrl:\n((?:    .*\n|      .*\n)+)/m)?.[1] ?? "";
const pattern = welcome.match(/^    AllowedPattern: (.+)$/m)?.[1];
const allows = (value) => new RegExp(pattern).test(value);
check("the template has a WelcomeUrl parameter, empty by default", /^    Default: ''$/m.test(welcome));
check("WelcomeUrl reaches the functions as WELCOME_URL", /^        WELCOME_URL: !Ref WelcomeUrl$/m.test(template));
check("WelcomeUrl allows empty and an https:// address", Boolean(pattern) && allows("") && allows("https://welcome.alpha.lcw.app") && allows("https://example.org/welcome"));
check("WelcomeUrl refuses http://, a trailing slash, a query, a fragment, a quotation mark, an apostrophe or a space",
    Boolean(pattern) && !["http://welcome.alpha.lcw.app", "https://welcome.alpha.lcw.app/", "https://a.example/?x=1", "https://a.example/#home", "https://a.example/'x", 'https://a.example/"x', "https://a.example/<x", "https://a .example", "https://"].some(allows));

done();
