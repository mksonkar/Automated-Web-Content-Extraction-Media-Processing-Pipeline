// src/playbackEngine.js

const { spawn, execSync } = require("child_process");
const { OBSWebSocket } = require("obs-websocket-js");
const fs = require("fs");
const path = require("path");

process.env.PULSE_SINK = "rec_sink";

/*
  Set to 2.0 for real recording.
  Keep 4.0 for fast testing.
*/
const PLAYBACK_RATE = 1.75; //dmbs
// const PLAYBACK_RATE = 2; //siddharth sir

/* ============================================================
   Utilities
============================================================ */

function sanitizeFilename(name) {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// function getChromiumWindowAddress() {
//   try {
//     const output = execSync('hyprctl clients -j', { encoding: 'utf8' });
//     const clients = JSON.parse(output);
//
//     const chromium = clients.find(c =>
//       c.class === 'chromium' &&
//       c.title.includes('i-GATE')
//     );
//
//     return chromium?.address || null;
//
//   } catch {
//     return null;
//   }
// }

// function startRecorder(outputFile) {
//   const windowAddress = getChromiumWindowAddress();
//
//   if (!windowAddress) {
//     throw new Error('Chromium window not found.');
//   }
//
//   return spawn('wf-recorder', [
//     '--audio=rec_sink.monitor',
//     '--window', windowAddress,
//     '--file', outputFile,
//     '--codec', 'libx264',
//     '--pixel-format', 'yuv420p',
//     '--framerate', '30',
//     '--codec-option', 'crf=26',
//     '--codec-option', 'preset=veryfast'
//   ], { stdio: 'inherit' });
// }

/* ============================================================
   Metadata (Attempts API – stable + required for duration)
============================================================ */

function extractContentId(url) {
  const match = url.match(/\/contents\/(\d+)\//);
  return match ? match[1] : null;
}

async function fetchLessonMetadata(page) {
  const url = page.url();
  const contentId = extractContentId(url);

  if (!contentId) {
    throw new Error("Failed to extract content ID from URL.");
  }

  const response = await page.evaluate(async (cid) => {
    const csrf = document.cookie
      .split("; ")
      .find((r) => r.startsWith("csrftoken="))
      ?.split("=")[1];

    const res = await fetch(`/api/v2.3/contents/${cid}/attempts/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRFToken": csrf,
      },
      credentials: "include",
    });

    return {
      status: res.status,
      data: await res.json(),
    };
  }, contentId);

  if (response.status !== 201) {
    throw new Error(`Attempts API failed (${response.status}).`);
  }

  const video = response.data.video?.video_content;

  if (!video) {
    throw new Error("Invalid attempts API structure.");
  }

  return {
    title: video.title,
    duration: video.duration,
  };
}

/* ============================================================
   Validation
============================================================ */

function validateRecording(filePath, expectedDuration) {
  if (!fs.existsSync(filePath)) {
    console.error(`Validation failed: File ${filePath} does not exist.`);
    return false;
  }

  try {
    const stats = fs.statSync(filePath);
    if (stats.size < 100 * 1024) {
      // Skip very small files (<100 KB)
      console.error(
        `Validation failed: File ${filePath} is too small (${stats.size} bytes).`,
      );
      return false;
    }

    const ffprobeCmd = `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${filePath}"`;
    const rawDuration = execSync(ffprobeCmd, { encoding: "utf8" }).trim();

    const actualDuration = parseFloat(rawDuration);
    if (isNaN(actualDuration)) {
      console.error(
        `Validation failed: Could not parse duration from ${filePath}.`,
      );
      return false;
    }

    // Tolerance: 10% variance + 10 seconds buffer for start/stop delays and playback rate
    const minDuration = expectedDuration * (1 / PLAYBACK_RATE) * 0.9 - 10;
    const maxDuration = expectedDuration * (1 / PLAYBACK_RATE) * 1.1 + 10;

    const isValid =
      actualDuration >= minDuration && actualDuration <= maxDuration;

    console.log(
      `Validation: Expected ~${Math.floor(expectedDuration / PLAYBACK_RATE)}s (adjusted for rate ${PLAYBACK_RATE}), Actual ${actualDuration}s. Valid: ${isValid}`,
    );

    return isValid;
  } catch (err) {
    console.error(`Validation error for ${filePath}: ${err.message}`);
    return false;
  }
}

/* ============================================================
   Core Recording Logic
============================================================ */

async function handleVideo(page, obs, { filename, duration }) {
  const tempFile = "/tmp/obs-recording.mkv"; // Fixed temp path; adjust if needed
  const outputFile = filename;

  console.log(`Recording → ${filename}`);

  let recoveredFromStall = false;

  try {
    // Ensure video exists
    await page.waitForSelector("video", { timeout: 30000 });

    // DRM gesture
    const playButton = await page.$(".vjs-big-play-button");
    if (playButton) {
      await playButton.click();
    }

    // Prepare video + lock quality
    await page.evaluate(async (rate) => {
      const v = document.querySelector("video");
      if (!v) return;

      // Wait for metadata
      if (v.readyState < 1) {
        await new Promise((resolve) =>
          v.addEventListener("loadedmetadata", resolve, { once: true }),
        );
      }

      // HARD RESET LOOP (defeats resume logic)
      const start = Date.now();
      while (Date.now() - start < 1500) {
        v.pause();
        v.currentTime = 0;
        await new Promise((r) => setTimeout(r, 100));
      }

      const lockQuality = () => {
        try {
          const player = window.videojs?.getPlayers
            ? Object.values(window.videojs.getPlayers())[0]
            : null;

          if (player?.qualityLevels) {
            const ql = player.qualityLevels();
            if (!ql || ql.length === 0) return;

            let max = 0;
            let best = -1;

            for (let i = 0; i < ql.length; i++) {
              if (ql[i].height > max) {
                max = ql[i].height;
                best = i;
              }
            }

            if (best >= 0) {
              for (let i = 0; i < ql.length; i++) {
                ql[i].enabled = i === best;
              }
            }
          }
        } catch {}
      };

      lockQuality();
      setInterval(lockQuality, 5000);

      v.playbackRate = rate;
      await v.play();
    }, PLAYBACK_RATE);

    // Video fullscreen (native + fallback to Video.js button)
    await page.evaluate(() => {
      const videoContainer =
        document.querySelector(".video-js") ||
        document.querySelector("video")?.parentElement;
      if (!videoContainer) return;

      // Try native fullscreen first (best)
      const fsMethod =
        videoContainer.requestFullscreen ||
        videoContainer.webkitRequestFullscreen ||
        videoContainer.mozRequestFullScreen ||
        videoContainer.msRequestFullscreen;

      if (fsMethod && !document.fullscreenElement) {
        fsMethod
          .call(videoContainer)
          .catch((err) => console.warn("Native fullscreen failed:", err));
        // Focus video after
        setTimeout(() => {
          const video = document.querySelector("video");
          if (video) video.focus();
        }, 100);
        return;
      }

      // Fallback: Video.js button
      const fsButton = document.querySelector(".vjs-fullscreen-control");
      if (fsButton) {
        fsButton.click();
      }
    });

    // Wait for fullscreen to activate
    await page
      .waitForFunction(() => document.fullscreenElement, { timeout: 5000 })
      .catch(() => {
        console.warn("Fullscreen activation timeout — continuing anyway");
      });
    await page.waitForTimeout(300); // Small grace period

    // Remove old file if exists
    if (fs.existsSync(outputFile)) {
      fs.unlinkSync(outputFile);
    }

    // Start OBS recording
    await startOBSRecording(obs, tempFile);

    // Wait for video completion with stall detection + unlimited auto recovery
    while (true) {
      const result = await page.evaluate(() => {
        return new Promise((resolve) => {
          const v = document.querySelector("video");
          if (!v) return resolve({ type: "error" });

          let lastTime = v.currentTime;
          let stalledFor = 0;

          const CHECK_INTERVAL = 2000;
          const MAX_STALL = 15000;

          const interval = setInterval(() => {
            if (v.ended || v.currentTime >= v.duration - 0.5) {
              clearInterval(interval);
              resolve({ type: "ended" });
              return;
            }

            if (v.currentTime === lastTime) {
              stalledFor += CHECK_INTERVAL;
            } else {
              stalledFor = 0;
              lastTime = v.currentTime;
            }

            if (stalledFor >= MAX_STALL) {
              clearInterval(interval);
              resolve({
                type: "stalled",
                currentTime: v.currentTime,
              });
            }
          }, CHECK_INTERVAL);
        });
      });

      if (result.type === "ended") {
        break; // video finished normally
      }

      if (result.type === "stalled") {
        console.log("Playback stalled. Pausing OBS, reloading and resuming...");
        recoveredFromStall = true;

        await pauseOBSRecording(obs);

        const resumeTime = result.currentTime || 0;

        let reloaded = false;
        while (!reloaded) {
          try {
            await page.reload({
              waitUntil: "domcontentloaded",
              timeout: 15000,
            });
            await page.waitForSelector("video", { timeout: 30000 });
            reloaded = true;
          } catch (err) {
            console.log("Reload failed. Waiting for network...");
            await new Promise((r) => setTimeout(r, 5000));
          }
        }

        // await page.evaluate(
        //   async ({ time, rate }) => {
        //     const v = document.querySelector("video");
        //     if (!v) return;
        //
        //     if (v.readyState < 1) {
        //       await new Promise((resolve) =>
        //         v.addEventListener("loadedmetadata", resolve, { once: true }),
        //       );
        //     }
        //
        //     v.currentTime = time;
        //     v.playbackRate = rate;
        //     await v.play();
        //   },
        //   { time: resumeTime, rate: PLAYBACK_RATE },
        // );

        await resumeOBSRecording(obs);

        console.log(`Resumed from ${resumeTime.toFixed(2)}s`);
        continue; // go back into monitoring loop
      }

      throw new Error("Video element lost during playback.");
    }
  } finally {
    // Stop OBS
    const finalPath = await stopOBSRecording(obs, tempFile);

    // Rename temp to final
    if (fs.existsSync(finalPath)) {
      fs.renameSync(finalPath, outputFile);
    }

    // if (!validateRecording(finalPath, recoveredFromStall ? null : duration)) {
    //   fs.renameSync(finalPath, filename.replace(".mkv", "-INVALID.mkv"));
    //   console.warn(
    //     `Recording validation failed, but kept as ${filename.replace(".mkv", "-INVALID.mkv")}`,
    //   );
    //   throw new Error("Recording validation failed — check file.");
    // }

    console.log(`Saved → ${outputFile}`);
  }
}

async function ensureOBSConnected(obs, maxRetries = 5) {
  let attempts = 0;
  while (attempts < maxRetries) {
    try {
      // Simple health check
      await obs.call("GetVersion");
      console.log("OBS connection healthy");
      return;
    } catch (err) {
      attempts++;
      console.log(
        `OBS connection check failed (attempt ${attempts}/${maxRetries}): ${err.message} (code: ${err.code})`,
      );

      if (
        err.code === 1006 ||
        err.code === "ECONNRESET" ||
        err.message.includes("Not connected")
      ) {
        try {
          console.log("Reconnecting to OBS...");
          await obs.connect("ws://127.0.0.1:4455", "secretpass", {
            rpcVersion: 1,
          });
          console.log("Reconnect successful");
          return;
        } catch (reconnectErr) {
          console.warn("Reconnect failed:", reconnectErr.message);
        }
      } else {
        throw err; // Non-recoverable error
      }

      await new Promise((r) => setTimeout(r, 1000)); // Backoff
    }
  }

  throw new Error(`Failed to reconnect to OBS after ${maxRetries} attempts`);
}

async function connectToOBS() {
  const obs = new OBSWebSocket();
  try {
    const { obsWebSocketVersion, negotiatedRpcVersion } = await obs.connect(
      "ws://127.0.0.1:4455",
      "123456",
      { rpcVersion: 1 },
    ); // Replace 'secretpass' with your OBS password
    console.log(
      `Connected to OBS v${obsWebSocketVersion} (RPC v${negotiatedRpcVersion})`,
    );
    // Keep-alive ping every 30 seconds
    keepAliveInterval = setInterval(async () => {
      try {
        await obs.call("GetVersion");
      } catch (err) {
        console.warn("Keep-alive failed → attempting reconnect");
        try {
          await obs.connect("ws://127.0.0.1:4455", "123456", { rpcVersion: 1 });
          console.log("Reconnected successfully");
        } catch (reErr) {
          console.error("Reconnect failed:", reErr.message);
        }
      }
    }, 30000);

    return obs;
  } catch (err) {
    console.error("OBS connection failed:", err);
    if (err.code === 1006) {
      console.error("→ OBS is not running, or WebSocket server is disabled.");
    } else if (err.code === 4009 || err.message.includes("authentication")) {
      console.error("→ Wrong password or auth disabled in OBS.");
    } else if (err.message.includes("rpcVersion")) {
      console.error(
        "→ Protocol mismatch. Ensure OBS WebSocket is v5+ and rpcVersion:1 is set.",
      );
    }
    throw err;
  }
}

async function startOBSRecording(obs, tempFile) {
  await ensureOBSConnected(obs);
  try {
    // Set temp output path (override OBS settings temporarily)
    await obs.call("SetProfileParameter", {
      parameterCategory: "Output",
      parameterName: "RecFilePath",
      parameterValue: path.dirname(tempFile),
    });
    await obs.call("SetProfileParameter", {
      parameterCategory: "Output",
      parameterName: "FilenameFormatting",
      parameterValue: path.basename(tempFile).replace(/\.(mp4|mkv)$/, ""),
    });

    // Ensure scene is set
    await obs.call("SetCurrentProgramScene", { sceneName: "LectureCapture" }); // Your scene name

    await obs.call("StartRecord");
    console.log(`OBS recording started → ${tempFile}`);
  } catch (err) {
    console.error("Start recording failed:", err);
    throw err;
  }
}

async function pauseOBSRecording(obs) {
  await ensureOBSConnected(obs);
  try {
    await obs.call("PauseRecord");
    console.log("OBS recording paused");
  } catch (err) {
    console.error("Pause failed:", err);
  }
}

async function resumeOBSRecording(obs) {
  await ensureOBSConnected(obs);
  try {
    await obs.call("ResumeRecord");
    console.log("OBS recording resumed");
  } catch (err) {
    console.error("Resume failed:", err);
  }
}

async function stopOBSRecording(obs, tempFile) {
  await ensureOBSConnected(obs);
  try {
    const response = await obs.call("StopRecord");
    console.log("OBS recording stopped");

    // Wait for file to finalize (OBS async write)
    await new Promise((resolve) => setTimeout(resolve, 5000));

    return response.outputPath || tempFile; // Fallback to expected path
  } catch (err) {
    console.error("Stop recording failed:", err);
    throw err;
  }
}

module.exports = {
  handleVideo: (page, obs, opts) => handleVideo(page, obs, opts), // Pass obs
  fetchLessonMetadata,
  sanitizeFilename,
  validateRecording,
  connectToOBS,
};
