// src/playbackEngine.js

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

process.env.PULSE_SINK = 'rec_sink';

/*
  Set to 2.0 for real recording.
  Keep 4.0 for fast testing.
*/
const PLAYBACK_RATE = 1.75;

/* ============================================================
   Utilities
============================================================ */

function sanitizeFilename(name) {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function startRecorder(outputFile) {
  return spawn('wf-recorder', [
    '--audio=rec_sink.monitor',
    '--file', outputFile,
    '--codec', 'libx264',
    '--pixel-format', 'yuv420p',
    '--framerate', '30',
    '--codec-option', 'crf=26',
    '--codec-option', 'preset=veryfast'
  ], { stdio: 'inherit' });
}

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
    throw new Error('Failed to extract content ID from URL.');
  }

  const response = await page.evaluate(async (cid) => {
    const csrf = document.cookie
      .split('; ')
      .find(r => r.startsWith('csrftoken='))
      ?.split('=')[1];

    const res = await fetch(`/api/v2.3/contents/${cid}/attempts/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': csrf
      },
      credentials: 'include'
    });

    return {
      status: res.status,
      data: await res.json()
    };
  }, contentId);

  if (response.status !== 201) {
    throw new Error(`Attempts API failed (${response.status}).`);
  }

  const video = response.data.video?.video_content;

  if (!video) {
    throw new Error('Invalid attempts API structure.');
  }

  return {
    title: video.title,
    duration: video.duration
  };
}

/* ============================================================
   Validation
============================================================ */

function validateRecording(filePath, expectedDuration) {

  if (!fs.existsSync(filePath)) return false;

  const stats = fs.statSync(filePath);
  if (stats.size < 1_000_000) return false;

  try {
    const output = execSync(
      `ffprobe -v error -print_format json -show_streams -show_format "${filePath}"`,
      { encoding: 'utf8' }
    );

    const data = JSON.parse(output);

    const duration = parseFloat(data.format.duration || 0);

    const hasVideo = data.streams.some(s => s.codec_type === 'video');
    const hasAudio = data.streams.some(s => s.codec_type === 'audio');

    if (!hasVideo || !hasAudio) return false;

    if (expectedDuration) {
      const tolerance = 0.95;
      const minExpected = (expectedDuration / PLAYBACK_RATE) * tolerance;
      if (duration < minExpected) return false;
    }

    return true;

  } catch {
    return false;
  }
}

/* ============================================================
   Core Recording Logic
============================================================ */

async function handleVideo(page, { filename, duration }) {
  const outputFile = filename;

  console.log(`Recording → ${filename}`);

  let recorder;
  let recoveredFromStall = false;

  try {
    // Ensure video exists
    await page.waitForSelector('video', { timeout: 30000 });

    // DRM gesture
    const playButton = await page.$('.vjs-big-play-button');
    if (playButton) {
      await playButton.click();
    }

    // Prepare video + lock quality
    await page.evaluate(async (rate) => {
      const v = document.querySelector('video');
      if (!v) return;

      // Wait for metadata
      if (v.readyState < 1) {
        await new Promise(resolve =>
          v.addEventListener('loadedmetadata', resolve, { once: true })
        );
      }

      // HARD RESET LOOP (defeats resume logic)
      const start = Date.now();
      while (Date.now() - start < 1500) {
        v.pause();
        v.currentTime = 0;
        await new Promise(r => setTimeout(r, 100));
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
        } catch { }
      };

      lockQuality();
      setInterval(lockQuality, 5000);


      v.playbackRate = rate;
      await v.play();

    }, PLAYBACK_RATE);

    // Video.js fullscreen
    const fsButton = await page.$('.vjs-fullscreen-control');
    if (fsButton) {
      await fsButton.click();
      await page.waitForTimeout(300);
    }

    // Remove old file if exists
    if (fs.existsSync(outputFile)) {
      fs.unlinkSync(outputFile);
    }

    // Start recording
    recorder = startRecorder(outputFile);


    // Wait for video completion with stall detection + unlimited auto recovery

    while (true) {

      const result = await page.evaluate(() => {
        return new Promise((resolve) => {

          const v = document.querySelector('video');
          if (!v) return resolve({ type: 'error' });

          let lastTime = v.currentTime;
          let stalledFor = 0;

          const CHECK_INTERVAL = 2000;
          const MAX_STALL = 15000;

          const interval = setInterval(() => {

            if (v.ended || v.currentTime >= v.duration - 0.5) {
              clearInterval(interval);
              resolve({ type: 'ended' });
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
                type: 'stalled',
                currentTime: v.currentTime
              });
            }

          }, CHECK_INTERVAL);

        });
      });

      if (result.type === 'ended') {
        break; // video finished normally
      }

      if (result.type === 'stalled') {

        console.log('Playback stalled. Reloading and resuming...');
        recoveredFromStall = true;

        const resumeTime = result.currentTime || 0;

        let reloaded = false;

        while (!reloaded) {
          try {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
            await page.waitForSelector('video', { timeout: 30000 });
            reloaded = true;
          } catch (err) {
            console.log('Reload failed. Waiting for network...');
            await new Promise(r => setTimeout(r, 5000));
          }
        }

        await page.evaluate(async ({ time, rate }) => {
          const v = document.querySelector('video');
          if (!v) return;

          if (v.readyState < 1) {
            await new Promise(resolve =>
              v.addEventListener('loadedmetadata', resolve, { once: true })
            );
          }

          v.currentTime = time;
          v.playbackRate = rate;
          await v.play();

        }, { time: resumeTime, rate: PLAYBACK_RATE });

        console.log(`Resumed from ${resumeTime.toFixed(2)}s`);

        continue; // go back into monitoring loop
      }

      throw new Error('Video element lost during playback.');

    }

  } finally {

    if (recorder) {
      recorder.kill('SIGINT');
      await new Promise(r => recorder.on('exit', r));
    }

    if (!validateRecording(outputFile, recoveredFromStall ? null : duration)) {
      if (fs.existsSync(outputFile)) fs.unlinkSync(outputFile);
      throw new Error('Recording validation failed.');
    }

    console.log(`Saved → ${outputFile}`);
  }
}

module.exports = {
  handleVideo,
  fetchLessonMetadata,
  sanitizeFilename,
  validateRecording
};
