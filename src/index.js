/*
  index.js

  Entry point for course batch recorder.

  Usage:
    node index.js "https://igate.testpress.in/courses/5/contents/2508/?content_detail_v2=true"
*/

const { chromium } = require('playwright');
const { runBatch } = require('./batchController');
const playbackEngine = require('./playbackEngine');
const progressManager = require('./progressManager');
const fs = require('fs');
const path = require('path');

const LOCK_FILE = path.join(__dirname, 'batch.lock');

if (!process.argv.includes('--test')) {

  if (fs.existsSync(LOCK_FILE)) {
    console.error('Another instance appears to be running. Exiting.');
    process.exit(1);
  }

  fs.writeFileSync(LOCK_FILE, String(process.pid));
}

const PROFILE_PATH = '/home/mkso/.config/chromium-record';

let browserContext = null;

process.on('SIGINT', async () => {
  console.log('\nGraceful shutdown initiated...');

  if (browserContext) {
    await browserContext.close();
  }

  if (fs.existsSync(LOCK_FILE)) {
    fs.unlinkSync(LOCK_FILE);
  }

  process.exit(0);
});

let stopRequested = false;

process.on('SIGINT', () => {
  if (!stopRequested) {
    console.log('\nGraceful shutdown requested. Finishing current lecture...');
    stopRequested = true;
  }
});

async function main() {

  const args = process.argv.slice(2);

  const startUrl = args.find(arg => arg.startsWith('http'));
  const isTestMode = args.includes('--test');

  if (!startUrl) {
    console.error('Error: Please provide starting lesson URL.');
    process.exit(1);
  }

  console.log(`Starting batch from: ${startUrl}`);

  browserContext = await chromium.launchPersistentContext(
    PROFILE_PATH,
    {
      executablePath: '/usr/bin/chromium',
      headless: false,
      ignoreDefaultArgs: ['--enable-automation'],
      viewport: null,
      args: [
        '--enable-features=UseOzonePlatform',
        '--ozone-platform=wayland',
        '--ozone-platform-hint=wayland',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-blink-features=AutomationControlled',
        '--disable-session-crashed-bubble',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    }
  );

  const page = await browserContext.newPage();

  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);

  try {

    const lastCompleted = progressManager.getLastCompleted();

    if (lastCompleted) {
      console.log(`Resuming from last completed: ${lastCompleted}`);
      await page.goto(lastCompleted, { waitUntil: 'networkidle' });

      const { goToNextLesson } = require('./navigation');
      const hasNext = await goToNextLesson(page);

      if (!hasNext) {
        console.log("Last lecture already completed. Nothing to resume.");
        process.exit(0);
      }
    } else {
      await page.goto(startUrl, { waitUntil: 'networkidle' });
    }

    // Wait until either video OR login form appears
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      const loginInput = document.querySelector('input[type="password"]');
      return video || loginInput;
    }, { timeout: 0 });

    const isLoggedOut = await page.evaluate(() => {
      return !!document.querySelector('input[type="password"]');
    });

    if (isLoggedOut) {
      console.log('\nLogin required. Please log in manually...');

      // Wait until login completes and video appears
      await page.waitForSelector('video', { timeout: 0 });

      console.log('Login detected. Continuing batch...');
    }

    // Now ensure window is fullscreen (after login if needed)
    await page.waitForSelector('body');
    await page.bringToFront();

    const { execSync } = require('child_process');
    execSync('hyprctl dispatch fullscreen active');

    await page.waitForTimeout(500);

    if (isTestMode) {
      console.log('Running in TEST MODE. Batch disabled.');
      console.log('Browser will remain open for manual interaction.');

      return new Promise(() => { }); // Keep process alive
    }

    const courseIdMatch = startUrl.match(/courses\/(\d+)/);
    if (!courseIdMatch) {
      throw new Error("Invalid course URL.");
    }

    // const courseId = courseIdMatch[1];

    await runBatch(page, progressManager, playbackEngine, () => stopRequested);

  } catch (err) {
    console.error('Fatal error:', err);
  } finally {
    if (!isTestMode) {
      await browserContext.close();
    }
    if (!isTestMode && fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
    }

  }
}

main();

