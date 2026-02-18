// src/navigation.js

/*
  Extract lesson metadata directly from page DOM.
  Assumes we are already on a video content page.
*/
async function getCurrentLessonMeta(page) {
  await page.waitForSelector('h1');

  const meta = await page.evaluate(() => {
    const titleElement = document.querySelector('h1');

    if (!titleElement) return null;

    const title = titleElement.textContent.trim();

    const video = document.querySelector('video');
    const duration = video?.duration || null;

    return {
      title,
      duration
    };
  });

  if (!meta || !meta.title) {
    throw new Error("Could not extract lesson metadata.");
  }

  return meta;
}


/*
  Checks if Next button exists.
*/
async function hasNextLesson(page) {
  return await page.evaluate(() => {
    const next = Array.from(document.querySelectorAll('a[href*="/contents/"]'))
      .find(a =>
        /next/i.test(a.textContent) &&
        a.querySelector('svg')
      );

    return !!next?.href;
  });
}


/*
  Navigates to next lesson if exists.
  Returns true if navigation happened.
  Returns false if no next lesson.
*/
async function goToNextLesson(page) {
  const nextHref = await page.evaluate(() => {
    const next = Array.from(document.querySelectorAll('a[href*="/contents/"]'))
      .find(a => /next/i.test(a.textContent));

    return next?.href || null;
  });

  if (!nextHref) {
    return false;
  }

  await page.goto(nextHref, { waitUntil: 'domcontentloaded' });

  // Wait until new video element exists
  await page.waitForSelector('video', { timeout: 30000 });

  return true;
}

module.exports = {
  getCurrentLessonMeta,
  hasNextLesson,
  goToNextLesson
};
