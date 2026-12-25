// Browser smokes: every page gets window.__proxionAppLockTestPassphrase from an
// init script, so a fresh profile completes the required App Lock setup (and a
// reload unlocks) with this fixed passphrase instead of stopping at the setup
// screen. The app honours the flag only on a loopback page (applock-ui.js).
//
// Import it once, before launching:  import './scripts/smoke-applock-hook.mjs';
// smoke_applock.mjs does not, since it drives the real setup and lock screens.
import puppeteer from 'puppeteer-core';

export const SMOKE_APPLOCK_PASSPHRASE = 'proxion-smoke-app-lock';

const hooked = new WeakSet();

async function hookPage(page) {
  if (!page || hooked.has(page)) return page;
  hooked.add(page);
  await page.evaluateOnNewDocument((pass) => { window.__proxionAppLockTestPassphrase = pass; }, SMOKE_APPLOCK_PASSPHRASE);
  return page;
}

function hookContext(context) {
  if (!context || hooked.has(context)) return context;
  hooked.add(context);
  const newPage = context.newPage.bind(context);
  context.newPage = async (...args) => hookPage(await newPage(...args));
  const pages = context.pages.bind(context);
  context.pages = async (...args) => { const list = await pages(...args); await Promise.all(list.map(hookPage)); return list; };
  return context;
}

export function hookBrowser(browser) {
  if (!browser || hooked.has(browser)) return browser;
  hooked.add(browser);
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => hookPage(await newPage(...args));
  const pages = browser.pages.bind(browser);
  browser.pages = async (...args) => { const list = await pages(...args); await Promise.all(list.map(hookPage)); return list; };
  for (const name of ['createBrowserContext', 'createIncognitoBrowserContext']) {
    if (typeof browser[name] !== 'function') continue;
    const create = browser[name].bind(browser);
    browser[name] = async (...args) => hookContext(await create(...args));
  }
  const defaultContext = browser.defaultBrowserContext.bind(browser);
  browser.defaultBrowserContext = () => hookContext(defaultContext());
  return browser;
}

if (!puppeteer.__proxionAppLockHooked) {
  puppeteer.__proxionAppLockHooked = true;
  for (const name of ['launch', 'connect']) {
    const original = puppeteer[name].bind(puppeteer);
    puppeteer[name] = async (...args) => hookBrowser(await original(...args));
  }
}
