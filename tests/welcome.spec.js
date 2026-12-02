import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';

const MAIN_FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSdDSkF4Kzr6SUWyGs7TEgDoIV_HkhxyrIzkMfmYfQjC1qyKsw/viewform';
const UPLOAD_FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSe0O-Rez1ZRr4o8SYriZJFqwP7FmRitGjURSz8tb5L4VQhZFw/viewform';
const E = { reference: 'entry.991851856', device: 'entry.1052076762', source: 'entry.566921339' };
const UPLOAD_REF = 'entry.370601510';
const REF = /^FB-[2-9A-HJKMNP-Z]{6}$/;
// The feedback page's address once it has added its reference: <path>?from=…&ref=FB-XXXXXX
const withRef = path => new RegExp('^' + (path.startsWith('http') ? '' : 'http://localhost:\\d+') + path.replace(/[.?*+^$()[\]{}|\\/]/g, '\\$&') + '[?&]ref=FB-[2-9A-HJKMNP-Z]{6}$');

// No test may reach a real Google Form, or anything else outside this machine. Every outside
// request is aborted and recorded, so the tests run offline and can check the page asks for none.
async function guard(context) {
  const outside = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('http://localhost:')) return route.continue();
    outside.push(url);
    return route.abort();
  });
  return { outside };
}

function trackErrors(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return errors;
}

// How many Figtree faces the browser has loaded, once it's done loading fonts
const figtreeLoaded = page => page.evaluate(async () => {
  await document.fonts.ready;
  return [...document.fonts].filter(f => f.family.replace(/["']/g, '') === 'Figtree' && f.status === 'loaded').length;
});

test.describe('welcome page', () => {
  test('leaves out the review-only parts and stays out of search engines', async ({ page, context, request }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    await expect(page.locator('.review, #palette-btn, #clean-btn, .tbd, .ph, .ph-label')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-palette'))).toBe(false);
    expect(await (await request.get('/robots.txt')).text()).toContain('Disallow: /');
  });

  test('loads Figtree from this site and asks nothing of Google or anyone else', async ({ page, context }) => {
    const { outside } = await guard(context);
    const fonts = [];
    page.on('response', r => { if (r.url().endsWith('.woff2')) fonts.push([new URL(r.url()).pathname, r.status(), r.headers()['content-type']]); });
    await page.goto('/');
    await page.waitForLoadState('load');
    expect(await figtreeLoaded(page)).toBeGreaterThan(0);
    expect(fonts.length).toBeGreaterThan(0);
    for (const [path, status, type] of fonts) {
      expect(path).toMatch(/^\/fonts\/figtree-[a-z-]+\.woff2$/);
      expect(status).toBe(200);
      expect(type).toBe('font/woff2');
    }
    expect(outside).toEqual([]);
  });

  for (const width of [1280, 390, 320]) {
    test(`lays out at ${width}px with no sideways scroll, broken links or script errors`, async ({ page, context }) => {
      await guard(context);
      const errors = trackErrors(page);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      const missing = await page.evaluate(() => [...document.querySelectorAll('a[href^="#"]')]
        .map(a => a.getAttribute('href'))
        .filter(h => h.length > 1 && !document.getElementById(h.slice(1))));
      expect(missing).toEqual([]);
      const unloaded = await page.evaluate(() => [...document.images].filter(i => !i.complete || !i.naturalWidth).map(i => i.src));
      expect(unloaded).toEqual([]);
      expect(errors).toEqual([]);
    });
  }

  test('every placeholder on the page is in PLACEHOLDERS.md, and every listed one is on the page', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    const onPage = await page.evaluate(() => [...document.querySelectorAll('[data-ph]')].map(e => e.dataset.ph));
    const listed = [...(await readFile('PLACEHOLDERS.md', 'utf8')).matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map(m => m[1]);
    expect(new Set(onPage).size).toBe(onPage.length);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...onPage].sort()).toEqual([...listed].sort());
  });

  test('a #faq-<question> link opens that answer', async ({ page, context }) => {
    await guard(context);
    await page.goto('/#faq-passkey');
    await expect(page.locator('#faq-passkey')).toHaveAttribute('open', '');
    await expect(page.locator('#faq-passkey summary')).toBeFocused();
    await expect(page.locator('#faq-passkey summary')).toBeInViewport();
  });

  test('every FAQ answer has an id a #faq-<question> link can open', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    const ids = await page.locator('#faq details.qa').evaluateAll(ds => ds.map(d => d.id));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id, 'only letters after faq-, or the link handler ignores it').toMatch(/^faq-[a-z]+$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('How it works goes from its intro straight to the four ideas, with no app-shuts-down comparison', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('#ax, #ax-btn, .ax-card')).toHaveCount(0);
    await expect(page.locator('#idea .sec-body > p').first()).toHaveText("Learner Credential Wallet keeps your credentials in a Portable Web Space: storage that belongs to you. Your wallet opens that space. Think of email: a provider stores your mail, but the mail belongs to you. You can read your mail in any mail app, or move your mailbox to another provider. For the alpha, we keep your space on our servers. Choosing where it's kept comes next.");
    await expect(page.locator('#idea .sub-head h3')).toHaveText(['Four ideas guide the work']);   // the only part left after the intro
    expect(await page.evaluate(() => /shuts down/i.test(document.body.textContent))).toBe(false);
  });

  test('the How it works diagram still plays through once it is in view', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('.flow')).toHaveClass(/\bis-armed\b/);
    await page.locator('.flow').scrollIntoViewIfNeeded();
    await expect(page.locator('.flow [data-seq="6"]')).toHaveClass(/\bon\b/, { timeout: 8000 });
    await expect(page.locator('.flow .f-ok')).toHaveClass(/\bon\b/);
  });

  test('with reduced motion, the diagram shows its final state straight away', async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    await guard(context);
    const page = await context.newPage();
    const errors = trackErrors(page);
    await page.goto('/');
    await expect(page.locator('.flow')).not.toHaveClass(/\bis-armed\b/);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('says what prototype v112 says', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('.hero .tagline')).toHaveText('Open your credentials in your browser, and share only what you choose.');
    await expect(page.locator('.status')).toHaveText('Alpha: an early test version. Try it with our test badge, not your real credentials. When the alpha ends, your account and everything in it are deleted.');
    await expect(page.locator('#idea .sec-body > p.fine')).toHaveText('As of December 2026.');
    await expect(page.locator('#faq-alpha .qa-a p').first()).toHaveText("The alpha is an early test version of Learner Credential Wallet. Use it with the test badge we send you, to see how the wallet and your Portable Web Space work together. Don't use it for your real credentials: it may stop working, and when the alpha ends, your account and everything in it are deleted. We'll email you the date well in advance, so you can download a copy first. A version you can use for your real credentials is planned for early 2027.");
    await expect(page.locator('#faq-alpha [data-ph="real-credentials-date"]')).toHaveCount(1);
    await expect(page.locator('.tool.code > p').first()).toHaveText('The repositories behind the alpha, all public on GitHub and MIT licensed.');
    // "How to take part, to come." is a note to the team in the prototype, so testers don't see it
    // (their placeholders are empty markers where that sentence will go)
    await expect(page.locator('p:has(> [data-ph="vendors-how"])')).toHaveText('If you issue credentials or build the systems that do, we want to help you succeed. Vendor testing starts in spring.');
    await expect(page.locator('p:has(> [data-ph="partners-how"])')).toHaveText('Want to explain this to the learners you work with, or follow along as it grows?');
  });

  test('the Alpha badge is terracotta with white text (5.2:1), and smaller on phones', async ({ page, context }) => {
    await guard(context);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    const badge = page.locator('.site-header .alpha-badge');
    await expect(badge).toHaveCSS('background-color', 'rgb(171, 85, 42)');
    await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
    await expect(badge).toHaveCSS('font-size', '13px');
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(badge).toHaveCSS('font-size', '11px');   // smaller on a phone, so the name still fits
  });

  test('no line sends testers to a computer (#23)', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    // The only "computer" left is the FAQ saying the wallet runs on a phone or a computer: in text,
    // hidden text included, and in attributes a screen reader may read
    const computer = await page.evaluate(() => [...document.querySelectorAll('body, body *')].flatMap(e => [
      ...[...e.childNodes].filter(n => n.nodeType === Node.TEXT_NODE && /computer/i.test(n.textContent)).map(() => e.textContent.trim()),
      ...[...e.attributes].filter(a => /computer/i.test(a.value)).map(a => `${a.name}="${a.value}"`)]));
    expect(computer).toEqual(["The wallet runs in your web browser, on a phone or a computer, so there's nothing to install."]);
    await expect(page.locator('#faq-devices .qa-a p')).toHaveText(["The wallet runs in your web browser, on a phone or a computer, so there's nothing to install."]);
    await expect(page.locator('#access-done > p').first()).toHaveText(/ Open it to set up your wallet and space\.$/);
    // The same-browser tip is gone (lcw-front-end#223 is closed), so "Already invited?" is the only small print under the steps
    await expect(page.locator('#try ol.steps + .try-notes > p.fine')).toHaveText(["Already invited? Open the alpha wallet. It's only expected to work with the test badge. Found a problem? Share feedback."]);
    await expect(page.locator('[data-ph="tip-same-browser"]')).toHaveCount(0);
    // Nor what the feedback page shows (it's built from the same file, with the welcome page hidden)
    await page.goto('/feedback?from=wallet');
    await expect(page.locator('#fbp-fine')).toBeVisible();
    expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/computer/i);
  });

  test('the phone menu opens and closes on a link', async ({ page, context }) => {
    await guard(context);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto('/');
    await page.click('#menu-btn');
    await expect(page.locator('#mobile-menu')).toBeVisible();
    await page.click('#mobile-menu a[href="#faq"]');
    await expect(page.locator('#mobile-menu')).toBeHidden();
  });

  test('sign-up is a mock-up: it checks the fields, shows the done state and sends nothing', async ({ page, context }) => {
    const { outside } = await guard(context);
    await page.goto('/');
    const submit = page.locator('#access-form button[type=submit]');
    await submit.click();
    await expect(page.locator('#access-err')).toHaveText('Enter your name.');
    await expect(page.locator('#access-name')).toBeFocused();
    await page.fill('#access-name', 'Test Person');
    await page.fill('#access-email', 'not-an-email');
    await submit.click();
    await expect(page.locator('#access-err')).toContainText('Check your email address.');
    await page.fill('#access-email', 'test@example.org');
    await submit.click();
    await expect(page.locator('#access-done')).toBeVisible();
    await expect(page.locator('#access-to')).toHaveText('test@example.org');
    expect(outside).toEqual([]);
  });

  test('there is no in-page feedback form any more', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('dialog, form#fb-form, #fb')).toHaveCount(0);
    expect(await page.evaluate(() => /formResponse/.test(document.documentElement.innerHTML))).toBe(false);
  });
});

// Serves the page as if it were built with SIGNUP_API set, and answers the sign-up service's address with
// `answer` (a function of the request, returning { status } or 'abort'). Returns the requests it received.
const SIGNUP_API = 'https://signup.example.test/signup';
async function withSignupApi(page, answer) {
  const sent = [];
  await page.route(/^http:\/\/localhost:\d+\/(index\.html)?(\?.*)?$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('<meta name="lcw-signup-api" content="">', `<meta name="lcw-signup-api" content="${SIGNUP_API}">`);
    await route.fulfill({ response, body });
  });
  await page.route(SIGNUP_API, async route => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204 });
    sent.push({ method: req.method(), type: req.headers()['content-type'], body: JSON.parse(req.postData() || 'null') });
    const result = await answer(req);
    if (result === 'abort') return route.abort();
    return route.fulfill({ status: result.status, contentType: 'application/json', body: JSON.stringify(result.body ?? {}) });
  });
  return sent;
}
async function fillSignup(page, { name = 'Test Person', org = '', email = 'test@example.org' } = {}) {
  await page.fill('#access-name', name);
  await page.fill('#access-org', org);
  await page.fill('#access-email', email);
}

test.describe('sign-up, sending to the sign-up service', () => {
  test('the page as built has no address, so it stays a mock-up', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('meta[name="lcw-signup-api"]')).toHaveAttribute('content', '');
  });

  test('the build puts SIGNUP_API in both pages, and refuses an address that isn\'t https', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcw-build-'));
    await cp('src', join(dir, 'src'), { recursive: true });
    await cp('scripts', join(dir, 'scripts'), { recursive: true });
    const build = env => new Promise(resolve => {
      const child = spawn(process.execPath, ['scripts/build.mjs'], { cwd: dir, env: { ...process.env, ...env } });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { out += d; });
      child.on('close', code => resolve({ code, out }));
    });
    expect((await build({ SIGNUP_API: SIGNUP_API })).code).toBe(0);
    for (const file of ['dist/index.html', 'dist/feedback/index.html']) {
      expect(await readFile(join(dir, file), 'utf8')).toContain(`<meta name="lcw-signup-api" content="${SIGNUP_API}">`);
    }
    // --no-signup-api (what npm test uses) leaves the form a mock-up, whatever SIGNUP_API says
    const mock = await new Promise(resolve => {
      const child = spawn(process.execPath, ['scripts/build.mjs', '--no-signup-api'], { cwd: dir, env: { ...process.env, SIGNUP_API: SIGNUP_API } });
      child.on('close', resolve);
    });
    expect(mock).toBe(0);
    expect(await readFile(join(dir, 'dist/index.html'), 'utf8')).toContain('<meta name="lcw-signup-api" content="">');
    // A $ or & in the address comes through as written ($& would otherwise be read as a replacement pattern)
    expect((await build({ SIGNUP_API: 'https://x.example/signup?a=$&b=1' })).code).toBe(0);
    expect(await readFile(join(dir, 'dist/index.html'), 'utf8')).toContain('<meta name="lcw-signup-api" content="https://x.example/signup?a=$&amp;b=1">');
    for (const bad of ['http://signup.example.test/signup', 'https://x.example/"><script>', 'javascript:alert(1)']) {
      const result = await build({ SIGNUP_API: bad });
      expect(result.code).not.toBe(0);
      expect(result.out).toContain('SIGNUP_API must be an https:// address');
    }
    await rm(dir, { recursive: true, force: true });
  });

  test('sends the name, email, organization and honeypot, then shows the done state', async ({ page, context }) => {
    const { outside } = await guard(context);
    const errors = trackErrors(page);
    const sent = await withSignupApi(page, () => ({ status: 202, body: { ok: true } }));
    await page.goto('/');
    await fillSignup(page, { org: '  DCC  ', email: ' test@example.org ' });
    await page.click('#access-form button[type=submit]');
    await expect(page.locator('#access-done')).toBeVisible();
    await expect(page.locator('#access-to')).toHaveText('test@example.org');
    await expect(page.locator('#access-done-h')).toBeFocused();
    expect(sent).toEqual([{ method: 'POST', type: 'application/json', body: { name: 'Test Person', email: 'test@example.org', organization: 'DCC', website: '' } }]);
    expect(outside).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('limits the fields to the lengths the sign-up service accepts', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await expect(page.locator('#access-name')).toHaveAttribute('maxlength', '200');
    await expect(page.locator('#access-org')).toHaveAttribute('maxlength', '200');
    await expect(page.locator('#access-email')).toHaveAttribute('maxlength', '254');
    await page.fill('#access-name', 'x'.repeat(250));
    await expect(page.locator('#access-name')).toHaveValue('x'.repeat(200));
  });

  test('checks the fields before sending anything', async ({ page, context }) => {
    await guard(context);
    const sent = await withSignupApi(page, () => ({ status: 202 }));
    await page.goto('/');
    await page.click('#access-form button[type=submit]');
    await expect(page.locator('#access-err')).toHaveText('Enter your name.');
    // The same addresses the sign-up service refuses: no display names, no non-ASCII
    for (const email of ['not-an-email', 'x<victim@example.org>', 'a,b@example.org', 'josé@example.org', 'a@example', 'a..b@example.org', '.a@example.org', 'a@-example.org']) {
      await fillSignup(page, { email });
      await page.click('#access-form button[type=submit]');
      await expect(page.locator('#access-err')).toContainText('Check your email address.');
    }
    expect(sent).toEqual([]);
    await fillSignup(page, { email: "o'brien+wallet@mail.example.co.uk" });
    await page.click('#access-form button[type=submit]');
    await expect.poll(() => sent.length).toBe(1);
  });

  test('while it sends, the button is off, and pressing again sends nothing more', async ({ page, context }) => {
    await guard(context);
    let release;
    const held = new Promise(r => { release = r; });
    const sent = await withSignupApi(page, async () => { await held; return { status: 202 }; });
    await page.goto('/');
    await fillSignup(page);
    const submit = page.locator('#access-form button[type=submit]');
    await submit.click();
    await expect(submit).toBeDisabled();
    await expect(page.locator('#access-form')).toHaveAttribute('aria-busy', 'true');
    await page.locator('#access-email').press('Enter');
    await page.evaluate(() => document.getElementById('access-form').requestSubmit());   // a submit the disabled button can't stop
    release();
    await expect(page.locator('#access-done')).toBeVisible();
    expect(sent.length).toBe(1);
  });

  test('too many sign-ups from one network: says so, and keeps what was typed', async ({ page, context }) => {
    await guard(context);
    await withSignupApi(page, () => ({ status: 429, body: { error: 'Too many sign-ups from your network. Try again later.', reason: 'ip-hourly-limit' } }));
    await page.goto('/');
    await fillSignup(page, { org: 'DCC' });
    await page.click('#access-form button[type=submit]');
    const message = await page.locator('#access-msg-limit').textContent();
    await expect(page.locator('#access-err')).toHaveText(message);
    await expect(page.locator('#access-err')).toBeVisible();
    await expect(page.locator('#access-done')).toBeHidden();
    await expect(page.locator('#access-email')).toHaveValue('test@example.org');
    await expect(page.locator('#access-org')).toHaveValue('DCC');
    await expect(page.locator('#access-form button[type=submit]')).toBeEnabled();
    await expect(page.locator('#access-email')).not.toHaveAttribute('aria-invalid', 'true');
  });

  for (const [label, answer] of [['the service fails', () => ({ status: 500 })], ['the request is refused', () => ({ status: 400 })], ['there is no connection', () => 'abort'],
    ["API Gateway's whole-API throttle answers 429", () => ({ status: 429, body: { message: 'Too Many Requests' } })]]) {
    test(`when ${label}, it asks to try again, and trying again works`, async ({ page, context }) => {
      await guard(context);
      let first = true;
      const sent = await withSignupApi(page, () => { if (first) { first = false; return answer(); } return { status: 202 }; });
      await page.goto('/');
      await fillSignup(page);
      await page.click('#access-form button[type=submit]');
      await expect(page.locator('#access-err')).toHaveText(await page.locator('#access-msg-failed').textContent());
      await expect(page.locator('#access-done')).toBeHidden();
      await page.click('#access-form button[type=submit]');
      await expect(page.locator('#access-done')).toBeVisible();
      expect(sent.length).toBe(2);
    });
  }

  test('the honeypot is out of sight, out of the tab order and hidden from screen readers', async ({ page, context }) => {
    await guard(context);
    const sent = await withSignupApi(page, () => ({ status: 202 }));
    await page.goto('/');
    await expect(page.locator('.access-hp')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#access-hp-x')).toHaveAttribute('tabindex', '-1');
    // Named so autofill doesn't take it for a field it knows (a real person's sign-up would be thrown away)
    const hp = await page.locator('#access-hp-x').evaluate(el => [el.name, el.id, el.autocomplete, el.labels[0].textContent].join(' '));
    expect(hp).not.toMatch(/web|url|site|name|mail|phone|tel|fax|address|company|org/i);
    const box = await page.locator('#access-hp-x').boundingBox();
    expect(box === null || box.x + box.width <= 0).toBe(true);
    // Tabbing on from the email field never lands on it (WebKit, like Safari, also skips the button)
    await page.focus('#access-email');
    const reached = [];
    for (let i = 0; i < 3; i++) { await page.keyboard.press('Tab'); reached.push(await page.evaluate(() => document.activeElement.id)); }
    expect(reached).not.toContain('access-hp-x');
    // A bot that fills it in: the page sends it as it is, and the service ignores the sign-up
    await fillSignup(page);
    await page.evaluate(() => { document.getElementById('access-hp-x').value = 'http://spam.example'; });
    await page.click('#access-form button[type=submit]');
    await expect(page.locator('#access-done')).toBeVisible();
    expect(sent[0].body.website).toBe('http://spam.example');
  });
});

// What the feedback page's two links say, read from the page
async function links(page) {
  const main = new URL(await page.getAttribute('#fb-main', 'href'));
  const up = new URL(await page.getAttribute('#fb-up', 'href'));
  return { main, up, ref: await page.textContent('#fb-ref') };
}

test.describe('feedback page', () => {
  for (const width of [1280, 390]) {
    test(`/feedback?from=wallet links out to both Google Forms, filled in (${width}px)`, async ({ page, context }) => {
      const { outside } = await guard(context);
      const errors = trackErrors(page);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/feedback?from=wallet');
      await expect(page).toHaveURL(withRef('/feedback/?from=wallet'));
      await expect(page).toHaveTitle(/^Share feedback · /);
      await expect(page.locator('#feedback-page')).toBeVisible();
      for (const hidden of ['.hero', '#faq', '.site-nav', '#menu-btn']) await expect(page.locator(hidden)).toBeHidden();
      await expect(page.locator('#fbp-h + p')).toHaveText("Tell us what worked, what didn't, and what confused you.");
      await expect(page.locator('#fb-main')).toHaveAttribute('aria-describedby', 'fb-auto');
      await expect(page.locator('#fb-auto')).toBeVisible();
      await expect(page.locator('#fbp-ref')).toHaveCount(0);   // the reference shows only in the screenshots line now

      // One main button under the lead, then the screenshots block, then the fine print, then the wallet line
      const order = await page.evaluate(() => ['#fb-main', '#fbp-shots', '#fbp-fine', '#fbp-wallet']
        .map(s => document.querySelector(s).getBoundingClientRect().top));
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(new Set(order).size).toBe(order.length);
      await expect(page.locator('.fbp-card > .fbp-actions .btn')).toHaveCount(1);
      const shotsButton = page.locator('#fbp-shots').getByRole('link', { name: 'Add screenshots (opens Google Forms in a new tab)', exact: true });
      await expect(shotsButton).toHaveId('fb-up');
      await expect(shotsButton).toHaveClass(/\bbtn btn-secondary\b/);
      // Its hint, then the sentence in the fine print about what Google shares, so a screen reader hears both on the button
      await expect(shotsButton).toHaveAttribute('aria-describedby', 'fb-up-hint fb-up-share');
      await expect(shotsButton).toHaveAccessibleDescription(/^Optional\. Needs a Google sign-in\. It's matched to your feedback by reference FB-[2-9A-HJKMNP-Z]{6}\. Google shares the name and email of the account you add screenshots with\. Screenshots can show personal details; only the Digital Credentials Commons team sees them, and we delete them when the alpha ends\.$/);
      await expect(page.locator('#fbp-shots h2')).toHaveText('Got a screenshot? It helps us most.');
      if (width < 520) {   // on a phone, both buttons are as wide as the card
        const widths = await page.evaluate(() => ['#fb-main', '#fb-up'].map(s => {
          const b = document.querySelector(s), box = b.parentElement.getBoundingClientRect();
          return Math.round(b.getBoundingClientRect().width - box.width);
        }));
        expect(widths).toEqual([0, 0]);
      }
      await expect(page.getByRole('heading', { level: 1, name: 'Share feedback' })).toBeVisible();
      await expect(page.locator('#fbp-h')).toBeFocused();
      await expect(page.locator('#fbp-wallet')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

      const { main, up, ref } = await links(page);
      expect(ref).toMatch(REF);
      expect(main.origin + main.pathname).toBe(MAIN_FORM);
      expect(main.searchParams.get('usp')).toBe('pp_url');
      expect(main.searchParams.get(E.reference)).toBe(ref);
      expect(await page.locator('#fb-up-hint').innerText()).toBe(`Optional. Needs a Google sign-in. It's matched to your feedback by reference ${ref}.`);
      expect(main.searchParams.get(E.source)).toBe('The wallet');
      // Browser, major version and device type only: no browser string, no window size
      const device = main.searchParams.get(E.device);
      expect(device).toMatch(/^(Chrome|Safari|Firefox|Edge) \d+ on (a Mac|Windows|Linux|iPhone or iPad|Android)$/);
      expect(await page.textContent('#fb-device')).toBe(device);   // the page says exactly what the form gets
      expect(up.origin + up.pathname).toBe(UPLOAD_FORM);
      expect(up.searchParams.get('usp')).toBe('pp_url');
      expect(up.searchParams.get(UPLOAD_REF)).toBe(ref);
      expect([...up.searchParams.keys()].sort()).toEqual([UPLOAD_REF, 'usp'].sort());   // the upload form gets only the reference

      // Both open in a new tab, say so to screen readers, and the link the tab asks for is the one on the page
      for (const id of ['#fb-main', '#fb-up']) {
        await expect(page.locator(id)).toHaveAttribute('target', '_blank');
        await expect(page.locator(id)).toHaveAttribute('rel', 'noopener');
        await expect(page.locator(id)).toHaveAccessibleName(/\(opens Google Forms in a new tab\)$/);
      }
      expect(outside).toEqual([]);   // nothing goes to Google until the tester opens a form
      const [tab] = await Promise.all([context.waitForEvent('page'), page.click('#fb-main')]);
      await expect.poll(() => outside.length).toBe(1);
      expect(outside[0]).toBe(main.href);
      await tab.close();
      expect(errors).toEqual([]);
    });
  }

  test('the feedback page fits at 320px with no script errors', async ({ page, context }) => {
    await guard(context);
    const errors = trackErrors(page);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto('/feedback?from=wallet');
    await expect(page.locator('#fb-main')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });

  test('/feedback without ?from= records "Feedback page" and leaves out the wallet line', async ({ page, context }) => {
    await guard(context);
    await page.goto('/feedback');
    const { main } = await links(page);
    expect(main.searchParams.get(E.source)).toBe('Feedback page');
    await expect(page.locator('#fbp-wallet')).toBeHidden();
  });

  test('a reload keeps the reference, and a new visit gets a new one', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await page.goto('/feedback?from=wallet');
    const first = (await links(page)).ref;
    await expect(page).toHaveURL(new RegExp(`\\?from=wallet&ref=${first}$`));
    await page.reload();   // as a phone may do to a tab in the background
    const again = await links(page);
    expect(again.ref).toBe(first);
    expect(again.main.searchParams.get(E.reference)).toBe(first);
    expect(again.up.searchParams.get(UPLOAD_REF)).toBe(first);
    const saved = page.url();
    await page.goto('/');
    await page.goBack();   // Back to the tab: same reference
    await expect(page).toHaveURL(saved);
    expect((await links(page)).ref).toBe(first);
    await page.goForward(); await page.goBack();   // Forward and Back again
    expect((await links(page)).ref).toBe(first);
    await page.goto(saved);   // the same address typed, autocompleted or bookmarked: a new visit
    expect((await links(page)).ref).not.toBe(first);
    await page.goto('/feedback?from=wallet');   // a new visit
    const next = await links(page);
    expect(next.ref).toMatch(REF);
    expect(next.ref).not.toBe(first);
    expect(next.up.searchParams.get(UPLOAD_REF)).toBe(next.ref);
  });

  for (const bad of ['<b>hello</b>', 'FB-LLLLLL', 'fb-2345ab']) {
    test(`a reference in the address that is not one of ours is replaced (${bad})`, async ({ page, context }) => {
      await guard(context);
      await page.goto('/feedback?from=wallet&ref=' + encodeURIComponent(bad));
      const { ref, main } = await links(page);
      expect(ref).toMatch(REF);
      expect(ref).not.toBe(bad);
      expect(main.searchParams.get(E.reference)).toBe(ref);
      await expect(page).toHaveURL(new RegExp(`ref=${ref}$`));
    });
  }

  // What a browser says it is, and what the page records. Chrome, Firefox, Edge and Opera on an iPhone say CriOS,
  // FxiOS, EdgiOS and OPT; an iPad says it's a Mac, and only its touch screen tells them apart. An app's built-in
  // browser, or anything else without a known name, is "an unrecognized browser", not a guess.
  const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
  const DEVICES = [
    ['Chrome on an iPhone', IOS + ' CriOS/153.0.7120.10 Mobile/15E148 Safari/604.1', 0, 'Chrome 153 on iPhone or iPad'],
    ['Firefox on an iPhone', IOS + ' FxiOS/150.1 Mobile/15E148 Safari/605.1.15', 0, 'Firefox 150 on iPhone or iPad'],
    ['Edge on an iPhone', IOS + ' EdgiOS/151.0.3200.20 Version/26.0 Mobile/15E148 Safari/604.1', 0, 'Edge 151 on iPhone or iPad'],
    ['Safari on an iPhone', IOS + ' Version/26.1 Mobile/15E148 Safari/604.1', 5, 'Safari 26 on iPhone or iPad'],
    ['Safari on an iPad, which says it is a Mac', MAC, 5, 'Safari 26 on iPhone or iPad'],
    ['Safari on a Mac', MAC, 0, 'Safari 26 on a Mac'],
    ['Chrome on Android', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Mobile Safari/537.36', 5, 'Chrome 153 on Android'],
    ['Edge on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0', 0, 'Edge 153 on Windows'],
    ['Opera on an iPhone', IOS + ' Version/26.0 Mobile/15E148 Safari/604.1 OPT/6.1.0', 5, 'Opera 6 on iPhone or iPad'],
    // DuckDuckGo's number never changes, so it's left off
    ['DuckDuckGo on an iPhone', IOS + ' Version/26.1 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15', 5, 'DuckDuckGo on iPhone or iPad'],
    ['DuckDuckGo on a Mac', MAC + ' Ddg/17.6', 0, 'DuckDuckGo on a Mac'],
    ['DuckDuckGo on Android', 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/153.0.0.0 Mobile DuckDuckGo/5 Safari/537.36', 5, 'DuckDuckGo on Android'],
    ['the Google app on an iPhone', IOS + ' GSA/390.0.786543210 Mobile/15E148 Safari/604.1', 5, 'Google app 390 on iPhone or iPad'],
    ['the Google app on Android', 'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36 GSA/16.1.40', 5, 'Google app 16 on Android'],
    ['the Facebook app on Android', 'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/480.0.0.0;]', 5, 'an unrecognized browser on Android'],
    ['an iPhone app with no Safari/', IOS + ' Mobile/15E148 [FBAN/FBIOS;FBAV/480.0]', 5, 'an unrecognized browser on iPhone or iPad'],
    ['an iPhone app with Safari/ but no Version/', IOS + ' Mobile/15E148 Safari/604.1 SomeApp/2.0', 5, 'an unrecognized browser on iPhone or iPad'],
    ['an unknown string', 'SomeBrowser/1.0', 0, 'an unrecognized browser on an unrecognized device'],
  ];
  for (const [name, userAgent, touch, full] of DEVICES) {
    test(`records the browser and device: ${name}`, async ({ browser }) => {
      const context = await browser.newContext({ userAgent });
      await guard(context);
      await context.addInitScript(n => Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => n }), touch);
      const page = await context.newPage();
      await page.goto('/feedback?from=wallet');
      expect((await links(page)).main.searchParams.get(E.device)).toBe(full);
      await expect(page.locator('#fb-device')).toHaveText(full);   // the page says exactly what the form gets
      await context.close();
    });
  }

  for (const [from, label] of [
    ['wallet', 'The wallet'], ['try-it', 'Welcome page, Try it'], ['get-involved', 'Welcome page, Get involved'],
    ['link', 'A shared link'], ['', 'Feedback page'], ['newsletter', 'Link: newsletter'],
    ['invite-email', 'Link: invite-email'],   // the invite email's Share feedback link (#26)
    ['toString', 'Link: toString'],   // a name every object has is still just a value
    ['x'.repeat(60), 'Link: ' + 'x'.repeat(40)],   // a long one is cut short
    ['y'.repeat(39) + '😀🎉', 'Link: ' + 'y'.repeat(39) + '😀'],   // by characters, so a single-character emoji isn't split (flags and joined emoji still can be)
  ]) {
    test(`?from=${from.slice(0, 12)} is sent as "${label.slice(0, 30)}"`, async ({ page, context }) => {
      await guard(context);
      await page.goto('/feedback' + (from ? '?from=' + from : ''));
      expect((await links(page)).main.searchParams.get(E.source)).toBe(label);
    });
  }

  test('without JavaScript, /feedback still shows the page and links to both forms', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    await guard(context);
    const page = await context.newPage();
    await page.goto('/feedback?from=wallet');
    await expect(page.locator('#feedback-page')).toBeVisible();
    await expect(page.locator('.hero')).toBeHidden();
    expect(await page.getAttribute('#fb-main', 'href')).toBe(MAIN_FORM);
    expect(await page.getAttribute('#fb-up', 'href')).toBe(UPLOAD_FORM);
    await expect(page).toHaveTitle(/^Share feedback · /);
    await expect(page.locator('#fb-up-same')).toBeHidden();   // no reference, so it isn't shown
    await expect(page.locator('#fb-auto')).toBeHidden();   // nothing is filled in, so it doesn't say so
    await expect(page.locator('#fb-main')).not.toHaveAttribute('aria-describedby', /./);   // nor to screen readers
    expect(await page.locator('#fb-up-hint').innerText()).toBe('Optional. Needs a Google sign-in.');   // the text shown, not hidden text
    await page.click('.site-header .brand');
    await expect(page.locator('.hero')).toBeVisible();
    await context.close();
  });

  for (const missing of ['reference', 'device', 'source']) {
    test(`says what is filled in only when all of it is (no ${missing} entry)`, async ({ page, context }) => {
      await guard(context);
      await page.goto('/feedback?from=wallet');
      await expect(page.locator('#fb-auto')).toBeVisible();
      await page.route('**/feedback/**', async route => {
        const res = await route.fetch(), body = await res.text(), id = `${missing}:"${E[missing]}"`;
        if (!body.includes(id)) throw new Error(id + ' not found');
        await route.fulfill({ response: res, body: body.replace(id, `${missing}:""`) });
      });
      await page.reload();
      await expect(page.locator('#fb-auto')).toBeHidden();
      await expect(page.locator('#fbp-fine')).toBeVisible();   // the rest of the fine print stays
      await expect(page.locator('#fb-main')).not.toHaveAttribute('aria-describedby', /./);
      const { main } = await links(page);
      expect(main.searchParams.has(E[missing])).toBe(false);
      // The reference shows only when both forms get it
      expect(await page.locator('#fb-up-hint').innerText()).toBe(missing === 'reference'
        ? 'Optional. Needs a Google sign-in.'
        : `Optional. Needs a Google sign-in. It's matched to your feedback by reference ${(await links(page)).ref}.`);
    });
  }

  test('without an upload reference id, the page does not show the reference', async ({ page, context }) => {
    await guard(context);
    await page.route(/\/feedback\/\?/, async route => {
      const res = await route.fetch(), body = await res.text();
      if (!body.includes('reference: "entry.370601510"')) throw new Error('UPLOAD_FORM.reference not found');
      await route.fulfill({ response: res, body: body.replace('reference: "entry.370601510"', 'reference: ""') });
    });
    await page.goto('/feedback/?from=wallet');
    expect(await page.locator('#fb-up-hint').innerText()).toBe('Optional. Needs a Google sign-in.');
    await expect(page.locator('#fb-up-same')).toBeHidden();
    expect((await links(page)).main.searchParams.get(E.reference)).toMatch(REF);   // the feedback form still gets it
    await expect(page.locator('#fb-auto')).toBeVisible();
    expect([...(await links(page)).up.searchParams.keys()]).toEqual(['usp']);
  });

  test('an old #feedback link does not show the welcome page first', async ({ page, context }) => {
    await guard(context);
    // Records whether the welcome page's main content was ever built before the page moved on
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.getElementById('hero-h') && !document.documentElement.hasAttribute('data-feedback-page')) sessionStorage.setItem('heroParsed', '1');
      }).observe(document, { childList: true, subtree: true });
    });
    // A slow answer for the feedback page, so the welcome page keeps loading meanwhile
    await page.route(/\/feedback\/\?/, async route => { await new Promise(r => setTimeout(r, 500)); await route.continue(); });
    await page.goto('/?from=email#feedback');
    await expect(page).toHaveURL(withRef('/feedback/?from=email'));
    expect(await page.evaluate(() => sessionStorage.getItem('heroParsed'))).toBe(null);
  });

  test('Figtree loads on the feedback page too, one folder down', async ({ page, context }) => {
    const { outside } = await guard(context);
    await page.goto('/feedback?from=wallet');
    await page.waitForLoadState('load');
    expect(await figtreeLoaded(page)).toBeGreaterThan(0);
    expect(outside).toEqual([]);
  });

  const LABEL = { 'try-it': 'Welcome page, Try it', 'get-involved': 'Welcome page, Get involved' };
  for (const from of ['try-it', 'get-involved']) {
    test(`the welcome page's Share feedback link (${from}) opens the page and records where`, async ({ page, context }) => {
      await guard(context);
      await page.goto('/');
      await page.click(`a[href="feedback/?from=${from}"]`);
      await expect(page).toHaveURL(withRef(`/feedback/?from=${from}`));
      await expect(page.locator('#feedback-page')).toBeVisible();
      expect((await links(page)).main.searchParams.get(E.source)).toBe(LABEL[from]);
      await expect(page.locator('#fbp-wallet')).toBeHidden();
    });
  }

  for (const start of ['/', '/#faq-passkey']) test(`Back from the feedback page returns to where you were on the welcome page (opened at ${start})`, async ({ page, context }) => {
    await guard(context);
    await page.goto(start);
    await page.waitForLoadState('load');
    await page.waitForTimeout(100);   // let the start-at-top script finish
    await page.locator('a[href="feedback/?from=get-involved"]').scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => scrollY);
    expect(before).toBeGreaterThan(500);
    await page.click('a[href="feedback/?from=get-involved"]');
    await expect(page.locator('#feedback-page')).toBeVisible();
    await page.goBack();
    await expect(page.locator('.hero')).toBeAttached();
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(before - 200);
  });

  test('both Share feedback links on the welcome page go to the feedback page', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    const hrefs = await page.getByRole('link', { name: 'Share feedback' }).evaluateAll(as => as.map(a => a.getAttribute('href')));
    expect(hrefs.sort()).toEqual(['feedback/?from=get-involved', 'feedback/?from=try-it']);
  });

  test('an old #feedback link goes to the feedback page, keeping ?from=', async ({ page, context }) => {
    await guard(context);
    const errors = trackErrors(page);
    await page.goto('/?from=email#feedback');
    await expect(page).toHaveURL(withRef('/feedback/?from=email'));
    expect((await links(page)).main.searchParams.get(E.source)).toBe('Link: email');
    await page.goto('/#feedback');
    await expect(page).toHaveURL(withRef('/feedback/?from=link'));
    expect((await links(page)).main.searchParams.get(E.source)).toBe('A shared link');
    expect(errors).toEqual([]);
  });

  test('the #feedback redirect does not pass a reference through', async ({ page, context }) => {
    await guard(context);
    const asked = [];
    page.on('request', r => { if (r.url().includes('/feedback/')) asked.push(r.url()); });
    await page.goto('/?from=email&ref=FB-222222#feedback');
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]).not.toContain('ref=');
    await expect(page).toHaveURL(withRef('/feedback/?from=email'));
    expect((await links(page)).ref).not.toBe('FB-222222');
  });

  test('#feedback added while the welcome page is open goes to the feedback page, and Back shows the welcome page', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await page.evaluate(() => { location.hash = '#feedback'; });
    await expect(page).toHaveURL(withRef('/feedback/?from=link'));
    await page.goBack();
    await expect(page.locator('.hero')).toBeVisible();
    await page.goForward();
    await expect(page.locator('#feedback-page')).toBeVisible();
  });

  test('#feedback on the feedback page stays there', async ({ page, context }) => {
    await guard(context);
    const errors = trackErrors(page);
    await page.goto('/feedback?from=wallet#feedback');
    await expect(page.locator('#feedback-page')).toBeVisible();
    const ref = (await links(page)).ref;
    await page.evaluate(() => { window.notReloaded = true; location.hash = '#feedback'; });
    await expect(page).toHaveURL(withRef('/feedback/?from=wallet'));
    await expect(page).toHaveURL(new RegExp(`ref=${ref}$`));
    await expect(page.locator('#fbp-h')).toBeFocused();
    expect(await page.evaluate(() => window.notReloaded)).toBe(true);
    expect((await links(page)).ref).toBe(ref);
    expect(errors).toEqual([]);
  });

  test('the logo goes back to the welcome page', async ({ page, context }) => {
    await guard(context);
    await page.goto('/feedback?from=wallet');
    await page.click('.site-header .brand');
    await expect(page).toHaveURL('/');
    await expect(page.locator('#feedback-page')).toBeHidden();
    await expect(page.locator('.hero')).toBeVisible();
  });

  test('/feedback/index.html is the feedback page too, and other paths are not', async ({ page, context }) => {
    await guard(context);
    await page.goto('/feedback/index.html?from=wallet');
    await expect(page.locator('#feedback-page')).toBeVisible();
    await page.goto('/index.html');
    await expect(page.locator('#feedback-page')).toBeHidden();
    await expect(page.locator('.hero')).toBeVisible();
  });

  test('a malformed address gets an error, and the local server keeps running', async ({ request }) => {
    expect((await request.get('/%')).status()).toBe(400);
    // An address that can't be parsed at all, sent raw because browsers won't send it
    const raw = await new Promise((ok, fail) => {
      const port = Number(new URL(test.info().project.use.baseURL).port);
      const s = connect(port, 'localhost', () => s.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let out = ''; s.on('data', d => out += d); s.on('end', () => ok(out)); s.on('error', fail);
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400/);
    expect((await request.get('/')).status()).toBe(200);
  });

  test('Back and Forward move between the welcome page and the feedback page', async ({ page, context }) => {
    await guard(context);
    await page.goto('/');
    await page.goto('/feedback?from=wallet');
    await page.goBack();
    await expect(page.locator('.hero')).toBeVisible();
    await expect(page.locator('#feedback-page')).toBeHidden();
    await page.goForward();
    await expect(page.locator('#feedback-page')).toBeVisible();
    await expect(page.locator('#fb-main')).toBeVisible();
  });
});

// GitHub Pages serves this repo's site in a folder (/lcw-welcome/), not at the root of the host.
test.describe('served in a folder, as on GitHub Pages', () => {
  const BASE = '/lcw-welcome/';
  let server, ROOT;
  // PORT=0: the server takes any free port and prints its address, so parallel copies of these tests
  // (as with --repeat-each) each get their own server instead of colliding on one port.
  test.beforeAll(async () => {
    server = spawn(process.execPath, ['scripts/serve.mjs'], { env: { ...process.env, PORT: '0', BASE }, stdio: ['ignore', 'pipe', 'inherit'] });
    ROOT = await new Promise((ok, fail) => { server.stdout.once('data', d => ok(String(d).trim())); server.once('exit', fail); });
  });
  test.afterAll(() => server?.kill());

  const imagesLoaded = page => page.evaluate(() => [...document.images].every(i => i.complete && i.naturalWidth > 0));
  const iconLoads = page => page.evaluate(async () => (await fetch(document.querySelector('link[rel=icon]').href)).ok);

  test('the welcome page loads its images, icon and font', async ({ page, context }) => {
    const { outside } = await guard(context);
    const errors = trackErrors(page);
    await page.goto(ROOT + '/lcw-welcome');
    await expect(page).toHaveURL(ROOT + BASE);
    await expect(page.locator('.hero')).toBeVisible();
    await expect(page.locator('#feedback-page')).toBeHidden();
    await page.waitForLoadState('load');
    expect(await imagesLoaded(page)).toBe(true);
    expect(await iconLoads(page)).toBe(true);
    expect(await figtreeLoaded(page)).toBeGreaterThan(0);
    expect(outside).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('/feedback?from=wallet is the feedback page, with its font, and the logo goes back', async ({ page, context }) => {
    const { outside } = await guard(context);
    const errors = trackErrors(page);
    await page.goto(ROOT + BASE + 'feedback?from=wallet');
    await expect(page).toHaveURL(withRef(ROOT + BASE + 'feedback/?from=wallet'));
    await expect(page.locator('#feedback-page')).toBeVisible();
    await page.waitForLoadState('load');
    expect(await imagesLoaded(page)).toBe(true);
    expect(await iconLoads(page)).toBe(true);
    expect(await figtreeLoaded(page)).toBeGreaterThan(0);
    const { main, up, ref } = await links(page);
    expect(main.searchParams.get(E.source)).toBe('The wallet');
    expect(main.searchParams.get(E.reference)).toBe(ref);
    expect(up.searchParams.get(UPLOAD_REF)).toBe(ref);
    expect(outside).toEqual([]);
    await page.click('.site-header .brand');
    await expect(page).toHaveURL(ROOT + BASE);
    await expect(page.locator('.hero')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('the Share feedback links and #feedback stay in the folder', async ({ page, context }) => {
    await guard(context);
    await page.goto(ROOT + BASE);
    await page.click('a[href="feedback/?from=get-involved"]');
    await expect(page).toHaveURL(withRef(ROOT + BASE + 'feedback/?from=get-involved'));
    await page.goto(ROOT + BASE + '?from=email#feedback');
    await expect(page).toHaveURL(withRef(ROOT + BASE + 'feedback/?from=email'));
    await expect(page.locator('#feedback-page')).toBeVisible();
  });
});
