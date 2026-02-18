const { chromium } = require('playwright');

const USER_DATA_DIR = '/home/mkso/.config/chromium-record';

function extractCourseId(url) {
  const match = url.match(/\/courses\/(\d+)\//);
  return match ? match[1] : null;
}

async function fetchJSON(page, url) {
  return await page.evaluate(async (u) => {
    const res = await fetch(u, { credentials: 'include' });

    if (!res.ok) {
      return { error: true, status: res.status };
    }

    return await res.json();
  }, url);
}

async function findBatchRoot(page, chapterSlug) {
  let current = await fetchJSON(
    page,
    `https://igate.testpress.in/api/v2.3/chapters/${chapterSlug}/`
  );

  while (current.parent_slug) {
    current = await fetchJSON(
      page,
      `https://igate.testpress.in/api/v2.3/chapters/${current.parent_slug}/`
    );
  }

  return current;
}

async function testTraversal(startUrl) {
  const courseId = extractCourseId(startUrl);

  if (!courseId) {
    throw new Error('Could not extract course ID from URL.');
  }

  const browser = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: false
  });

  const page = await browser.newPage();

  console.log(`Opening: ${startUrl}`);
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });

  console.log("Waiting for login (if required)...");
  await page.waitForSelector('body');

  console.log(`Detected courseId: ${courseId}`);

  console.log("Detecting batch from current lesson...");

  // STEP 1 — Extract chapter_slug using attempts API
  const chapterSlug = await page.evaluate(async () => {
    const match = window.location.pathname.match(/\/contents\/(\d+)\//);
    if (!match) return null;

    const contentId = match[1];

    const csrf = document.cookie
      .split('; ')
      .find(r => r.startsWith('csrftoken='))
      ?.split('=')[1];

    const res = await fetch(`/api/v2.3/contents/${contentId}/attempts/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': csrf
      },
      credentials: 'include'
    });

    const data = await res.json();
    return data.chapter_content.chapter_slug;
  });

  if (!chapterSlug) {
    throw new Error("Could not determine chapter slug.");
  }

  // STEP 2 — Climb to batch root
  const batchRoot = await findBatchRoot(page, chapterSlug);

  console.log(`Batch detected: ${batchRoot.name}`);

  // STEP 3 — Fetch only children of this batch
  const childrenData = await fetchJSON(page, batchRoot.children_url);

  if (childrenData.error) {
    throw new Error("Failed to fetch batch children.");
  }

  const chapters = childrenData.results
    .filter(ch => ch.leaf && ch.video_content_count > 0)
    .sort((a, b) => a.order - b.order);

  if (!chapters.length) {
    throw new Error("No video leaf chapters found inside this batch.");
  }

  let globalIndex = 1;
  const traversal = [];

  for (const chapter of chapters) {
    console.log(`Fetching contents of chapter: ${chapter.name}`);

    const contentsData = await fetchJSON(page, chapter.content_url);

    if (contentsData.error) {
      console.error(`Failed fetching contents for ${chapter.name}`);
      continue;
    }

    const videos = contentsData.results
      .filter(item => item.video && !item.is_locked)
      .sort((a, b) => a.order - b.order);

    for (const video of videos) {
      traversal.push({
        index: globalIndex,
        chapter: chapter.name,
        title: video.name,
        contentId: video.id,
        duration: video.video?.duration || null,
        url: `https://igate.testpress.in/courses/${courseId}/contents/${video.id}/?content_detail_v2=true`
      });

      globalIndex++;
    }
  }

  console.log("\n=== FULL TRAVERSAL ===\n");

  traversal.forEach(v => {
    console.log(
      `${String(v.index).padStart(3, '0')} | ${v.chapter} | ${v.title}`
    );
  });

  console.log(`\nTotal videos detected: ${traversal.length}`);

  // keep browser open for inspection
}

async function main() {
  const startUrl = process.argv[2];

  if (!startUrl) {
    console.error('Usage: node testTraversal.js "<video_url>"');
    process.exit(1);
  }

  try {
    await testTraversal(startUrl);
  } catch (err) {
    console.error("Fatal error:", err.message);
    process.exit(1);
  }
}

main();
