// src/batchController.js

const fs = require("fs");
const path = require("path");

const { goToNextLesson } = require("./navigation");
const RECORDINGS_ROOT = path.join(process.cwd(), "recordings");

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

// function countExistingVideos(folder) {
//   if (!fs.existsSync(folder)) return 0;
//
//   return fs.readdirSync(folder).filter((f) => f.endsWith(".mp4")).length;
// }
function countExistingVideos(folder) {
  if (!fs.existsSync(folder)) return 0;

  const files = fs.readdirSync(folder);

  // Count files that start with a number followed by " - " and end with .mp4 or .mkv
  const videoFiles = files.filter((f) => {
    const lower = f.toLowerCase();
    return (
      /^\d{1,3}\s*-\s/.test(f) && // starts with "01 - ", "1 - ", "001 - ", etc.
      (lower.endsWith(".mp4") || lower.endsWith(".mkv"))
    );
  });

  // Optional: log them for debugging
  // console.log('Detected videos:', videoFiles);

  return videoFiles.length;
}

function pad(num) {
  return String(num).padStart(2, "0");
}

async function resolveBatchFolder(page, playbackEngine) {
  const meta = await playbackEngine.fetchLessonMetadata(page);

  const chapterInfo = await page.evaluate(async () => {
    const contentId =
      window.location.pathname.match(/\/contents\/(\d+)\//)?.[1];
    if (!contentId) return null;

    const csrf = document.cookie
      .split("; ")
      .find((r) => r.startsWith("csrftoken="))
      ?.split("=")[1];

    const res = await fetch(`/api/v2.3/contents/${contentId}/attempts/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRFToken": csrf,
      },
      credentials: "include",
    });

    if (!res.ok) return null;

    const data = await res.json();
    return data.chapter_content?.chapter_url || null;
  });

  if (!chapterInfo) {
    throw new Error("Failed to resolve batch folder.");
  }

  let chapterUrl = chapterInfo;
  let batch = null;

  while (chapterUrl) {
    const result = await page.evaluate(async (url) => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) return null;
      return await res.json();
    }, chapterUrl);

    if (!result) break;

    if (!result.parent_url) {
      batch = result;
      break;
    }

    chapterUrl = result.parent_url;
  }

  if (!batch?.name) {
    throw new Error("Could not determine batch name.");
  }

  const folderName = playbackEngine.sanitizeFilename(batch.name);
  const fullPath = path.join(RECORDINGS_ROOT, folderName);

  ensureDir(fullPath);

  return fullPath;
}

async function runBatch(page, progressManager, playbackEngine, obs) {
  const batchFolder = await resolveBatchFolder(page, playbackEngine);
  console.log(`\nBatch Folder: ${batchFolder}`);

  while (true) {
    try {
      const currentUrl = page.url();
      console.log(`\n=== Recording: ${currentUrl} ===`);

      const metadata = await playbackEngine.fetchLessonMetadata(page);

      const index = countExistingVideos(batchFolder) + 1;
      const padded = pad(index);

      const safeTitle = playbackEngine.sanitizeFilename(metadata.title);
      const filename = `${padded} - ${safeTitle}.mkv`;
      const outputPath = path.join(batchFolder, filename);

      // if (
      //   fs.existsSync(outputPath) &&
      //   playbackEngine.validateRecording(outputPath, metadata.duration)
      // ) {
      //   console.log(`Skipping valid existing file → ${filename}`);
      // } else {
      //   await playbackEngine.handleVideo(page, obs, {
      //     filename: outputPath,
      //     duration: metadata.duration,
      //   });
      // }

      await playbackEngine.handleVideo(page, obs, {
        filename: outputPath,
        duration: metadata.duration,
      });

      progressManager.markCompleted(currentUrl);

      const hasNext = await goToNextLesson(page);

      if (!hasNext) {
        console.log("\nNo next lesson found. Batch complete.");
        break;
      }
    } catch (err) {
      console.error("Video iteration failed:", err);

      // Try to move forward instead of dying
      const hasNext = await goToNextLesson(page).catch(() => false);

      if (!hasNext) {
        console.log("No next lesson after failure. Ending batch.");
        break;
      }
    }
  }
}

module.exports = {
  runBatch,
};
