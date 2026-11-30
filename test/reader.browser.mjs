import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { startReader } from './start-reader.mjs';

test('read, look up, save and review an expression across devices', async t => {
  const url = await startReader(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  for (const page of [phone, desktop]) {
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
  }
  await desktop.goto(url);
  await desktop.getByRole('link', { name: /When a cached answer goes stale/ }).click();
  const paragraph = desktop.locator('#article p').filter({ hasText: 'while it sits there' });
  const point = await paragraph.evaluate(p => {
    const text = p.firstChild;
    const offset = text.textContent.indexOf('stale');
    const word = document.createRange();
    word.setStart(text, offset);
    word.setEnd(text, offset + 'stale'.length);
    const position = word.getBoundingClientRect();
    return { x: position.x + position.width / 2, y: position.y + position.height / 2 };
  });
  await desktop.mouse.click(point.x, point.y);
  await desktop.waitForFunction(() => document.getElementById('translation').textContent === 'out of date');
  const pushed = desktop.waitForResponse(response => response.url().endsWith('/api/reader-state') &&
    response.request().postDataJSON()?.records?.some(([key]) => key.startsWith('vocabulary:')));
  const marked = () => desktop.evaluate(() => CSS.highlights.get('saved-expression')?.size ?? 0);
  assert.equal(await marked(), 0);
  await desktop.getByRole('button', { name: 'Save expression' }).click();
  // The saved expression is marked in the text at once, without waiting for a reload or sync.
  assert.equal(await marked(), 1);
  await pushed;
  await phone.goto(url + '/vocabulary');
  await phone.locator('.vocabulary-expression', { hasText: 'stale' }).tap();
  // The opened card shows the sentence with the saved expression highlighted.
  assert.equal(await phone.locator('.vocabulary-answer blockquote mark').first().textContent(), 'stale');
  const add = phone.getByRole('button', { name: 'Add to review' });
  if (await add.isVisible()) await add.tap();
  await phone.getByRole('button', { name: 'Start review' }).tap();
  await phone.getByRole('heading', { name: 'stale', exact: true }).waitFor();
  await desktop.goto(url + '/vocabulary');
  await desktop.getByRole('button', { name: 'Continue review' }).click();
  await desktop.getByRole('button', { name: 'Show answer' }).click();
  const answer = desktop.locator('[data-review-translation]');
  await answer.waitFor();
  assert.equal(await answer.innerText(), 'out of date');
  await desktop.getByRole('button', { name: 'Remembered' }).click();
  await desktop.getByRole('heading', { name: 'Review complete' }).waitFor();
  assert.deepEqual(errors, []);
});

test('on a phone a looked-up phrase grows word by word without the system selection', async t => {
  const url = await startReader(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  phone.on('pageerror', error => errors.push(error.message));
  phone.setDefaultTimeout(8000);
  await phone.goto(url);
  await phone.getByRole('link', { name: /When a cached answer goes stale/ }).tap();
  const paragraph = phone.locator('#article p').filter({ hasText: 'while it sits there' });
  await paragraph.scrollIntoViewIfNeeded();
  const point = await paragraph.evaluate(p => {
    const text = p.firstChild;
    const offset = text.textContent.indexOf('stale');
    const word = document.createRange();
    word.setStart(text, offset);
    word.setEnd(text, offset + 'stale'.length);
    const position = word.getBoundingClientRect();
    return { x: position.x + position.width / 2, y: position.y + position.height / 2 };
  });
  await phone.touchscreen.tap(point.x, point.y);
  const expression = phone.locator('#expression');
  await phone.waitForFunction(() => document.getElementById('expression').textContent === 'stale');
  await phone.getByRole('button', { name: 'Add “while” to the phrase' }).tap();
  await phone.waitForFunction(() => document.getElementById('expression').textContent === 'stale while');
  await phone.getByRole('button', { name: 'Add “go” to the phrase' }).tap();
  await phone.waitForFunction(() => document.getElementById('expression').textContent === 'go stale while');
  assert.equal(await expression.textContent(), 'go stale while');
  assert.equal(await phone.evaluate(() => window.getSelection().isCollapsed), true);
  assert.equal(await phone.evaluate(() => CSS.highlights.get('lookup-selection')?.size), 1);
  const box = await phone.locator('#lookup').boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'the translation stays on screen');
  await phone.getByRole('button', { name: 'Close translation' }).tap();
  assert.equal(await phone.evaluate(() => CSS.highlights.has('lookup-selection')), false);
  assert.deepEqual(errors, []);
});

test('chapter quiz and both versions of a figure are usable on a narrow screen', async t => {
  const url = await startReader(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await page.goto(url + '/books/reading-a-latency-report/02-compare-like-with-like');
  await page.getByRole('button', { name: /Enlarge figure/ }).tap();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await dialog.locator('img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
  assert.equal(await dialog.locator('img').count(), 2);
  await dialog.getByRole('button', { name: 'Close figure' }).tap();
  await page.locator('#quiz > summary').tap();
  await page.getByLabel('Your answer').first().fill('The traffic mix changed.');
  await page.getByRole('button', { name: 'Check answer' }).first().tap();
  await page.getByRole('link', { name: /Go to the passage/ }).first().tap();
  assert.match(page.url(), /#[a-z-]+$/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('a second browser resumes at the saved passage', async t => {
  const url = await startReader(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const viewport = { width: 390, height: 844 };
  const first = await browser.newPage({ viewport });
  const second = await browser.newPage({ viewport });
  for (const page of [first, second]) page.setDefaultTimeout(8000);
  const articleUrl = url + '/read/cache-freshness';
  await first.goto(articleUrl);
  await first.evaluate(() => document.fonts.ready.then(() => undefined));
  const section = '#the-cost-of-being-wrong';
  const pushed = first.waitForResponse(response => response.url().endsWith('/api/reader-state') &&
    response.request().postDataJSON()?.records?.some(([key]) => key === 'reading:v3:cache-freshness'));
  await first.locator(section).evaluate(element => scrollTo(0, scrollY + element.getBoundingClientRect().top - 130));
  await pushed;
  await second.goto(articleUrl);
  await second.waitForFunction(selector =>
    Math.abs(document.querySelector(selector).getBoundingClientRect().top - 130) < 5, section);
});

test('the introduction counts toward a book’s progress, weighted by its length', async t => {
  const url = await startReader(t);
  const id = 'reading-a-latency-report';
  const position = { anchor: '', offset: 0, y: 400, hash: '', percent: 50 };
  const response = await fetch(url + '/api/reader-state', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ since: 0, records: [['reading:v3:' + id + '/introduction', Date.now(), position]] }),
  });
  assert.equal(response.status, 200);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(url);
  const shelf = page.locator('[data-book="' + id + '"]');
  const words = await shelf.locator('[data-book-page]').evaluateAll(pages =>
    pages.map(page => Number(page.getAttribute('data-page-words'))));
  assert.ok(words.every(count => count > 0));
  const expected = Math.floor(50 * words[0] / words.reduce((sum, count) => sum + count, 0) * 10) / 10;
  await page.waitForFunction(selector => Number(document.querySelector(selector)?.value) > 0, '[data-book="' + id + '"] progress');
  assert.equal(await shelf.locator('progress').evaluate(bar => bar.value), expected);
});
