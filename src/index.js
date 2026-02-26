/*
  index.js

  Entry point for course batch recorder.

  Usage:
    node index.js "https://igate.testpress.in/courses/5/contents/2508/?content_detail_v2=true"
*/

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const { spawn, execSync } = require("child_process");

const playbackEngine = require("./playbackEngine");
const progressManager = require("./progressManager");
const { goToNextLesson } = require("./navigation");
const { runBatch } = require("./batchController");

const LOCK_FILE = path.join(__dirname, "batch.lock");

const REAL_MONITOR = "eDP-1"; // ← CHANGE THIS to your real monitor name (run `hyprctl monitors` to find it)
const VIRTUAL_MONITOR = "HEADLESS-2";
const VIRTUAL_WORKSPACE = "name:rec"; // Unused high number
// const VIRTUAL_WORKSPACE = "special:recording"; // Unused high number

if (!process.argv.includes("--test")) {
  if (fs.existsSync(LOCK_FILE)) {
    console.error("Another instance appears to be running. Exiting.");
    process.exit(1);
  }

  fs.writeFileSync(LOCK_FILE, String(process.pid));
}

const PROFILE_PATH = "/home/mkso/.config/chromium-record";

let browserContext = null;
let shuttingDown = false;

async function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    if (browserContext) {
      await browserContext.close();
    }
  } catch (e) {
    console.error("Cleanup error:", e);
  }
}

let stopRequested = false;
process.on("SIGINT", async () => {
  if (!stopRequested) {
    console.log("\nGraceful shutdown requested. Finishing current lecture...");
    stopRequested = true;
    console.log("\nGraceful shutdown initiated...");
  }

  try {
    if (browserContext) {
      await browserContext.close();
    }
  } catch (err) {
    console.error("Browser close error:", err);
  }
  try {
    execSync("pkill -f chromium");
  } catch {}

  try {
    if (fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}

  process.exit(0);
});

async function routeChromiumToRecSink(maxWaitMs = 10000) {
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    try {
      // Find sink-input ID for chromium process
      const output = execSync(`
        pactl list sink-inputs |
        awk '
          /Sink Input/ { id=$3 }
          /application.process.binary = "chromium"/ { print id }
        '
      `)
        .toString()
        .trim();

      if (output) {
        const sinkInputId = output.split("\n")[0].trim();

        execSync(`pactl move-sink-input ${sinkInputId} rec_sink`);

        console.log(`Moved Chromium audio stream ${sinkInputId} → rec_sink`);

        return true;
      }
    } catch {}

    await new Promise((r) => setTimeout(r, 500));
  }

  console.warn("Chromium audio stream not detected within timeout");
  return false;
}

// Find Chromium address
function getChromiumWindowAddress() {
  try {
    const output = execSync("hyprctl clients -j", { encoding: "utf8" });
    const clients = JSON.parse(output);

    const chromium = clients.find((c) => {
      const classLower = (c.class || "").toLowerCase();
      const titleLower = (c.title || "").toLowerCase();

      // Broader matching for class/title variations
      return (
        (classLower.includes("chromium") ||
          classLower.includes("chrome") ||
          classLower.includes("google-chrome") ||
          classLower.includes("org.chromium")) &&
        (titleLower.includes("i-gate") ||
          titleLower.includes("igate") ||
          titleLower.includes("testpress") ||
          titleLower.includes("gate"))
      );
    });

    if (chromium) {
      console.log(
        `Found Chromium window: class=${chromium.class}, title=${chromium.title}, address=${chromium.address}`,
      );
      return chromium.address;
    } else {
      console.log("No matching Chromium window found. Clients dump:");
      console.log(
        JSON.stringify(
          clients.map((c) => ({ class: c.class, title: c.title })),
          null,
          2,
        ),
      );
      return null;
    }
  } catch (err) {
    console.error("Error detecting Chromium address:", err.message);
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);

  const startUrl = args.find((arg) => arg.startsWith("http"));
  const isTestMode = args.includes("--test");

  if (!startUrl) {
    console.error("Error: Please provide starting lesson URL.");
    process.exit(1);
  }

  const courseIdMatch = startUrl.match(/courses\/(\d+)/);
  if (!courseIdMatch) {
    throw new Error("Invalid course URL.");
  }

  // const courseId = courseIdMatch[1];

  console.log(`Starting batch from: ${startUrl}`);

  try {
    // Check if rec_sink already exists
    execSync("pactl list sinks short | grep rec_sink", { stdio: "ignore" });
    console.log("rec_sink already exists");
  } catch {
    // Create it
    execSync(
      "pactl load-module module-null-sink sink_name=rec_sink sink_properties=device.description=RecordingSink",
    );
    console.log("Created rec_sink null sink");
  }

  // Also create the monitor source (for recording from it)
  try {
    execSync("pactl list sources short | grep rec_sink.monitor", {
      stdio: "ignore",
    });
  } catch {
    console.log(
      "rec_sink.monitor should appear automatically after sink creation",
    );
  }

  browserContext = await chromium.launchPersistentContext(PROFILE_PATH, {
    executablePath: "/usr/bin/chromium",
    headless: false,
    ignoreDefaultArgs: ["--enable-automation"],
    viewport: null,
    args: [
      "--ozone-platform=wayland",
      "--enable-features=UseOzonePlatform",
      "--enable-features=WaylandLinuxDrmSyncobj",
      "--start-fullscreen",
      "--ignore-gpu-blocklist",
      "--enable-zero-copy",
      "--enable-features=AcceleratedVideoEncoder,AcceleratedVideoDecodeLinuxGL,VaapiOnNvidiaGPUs",
      // "--disable-features=UseChromeOSDirectVideoDecoder",
      // "--disable-gpu-driver-bug-workarounds",

      // UI suppression
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble",
      "--disable-infobars",
      "--hide-crash-restore-bubble", // Chrome 113+ specific flag
      "--noerrdialogs", // Suppresses error dialogs in general

      // automation hygiene
      "--autoplay-policy=no-user-gesture-required",
      "--disable-blink-features=AutomationControlled",
      // "--password-store=basic",
      "--use-mock-keychain",

      // reduce background noise
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",

      // "--ozone-platform=wayland",
      // "--ozone-platform-hint=wayland",
      // // "--ozone-platform=x11",
      // "--autoplay-policy=no-user-gesture-required",
      // "--disable-blink-features=AutomationControlled",
      // "--no-sandbox",
      // "--disable-gpu-sandbox", // Disable GPU process sandbox
      // "--no-first-run",
      // "--disable-session-crashed-bubble", // Hides the bubble in many cases
      // "--hide-crash-restore-bubble", // Chrome 113+ specific flag
      // "--noerrdialogs", // Suppresses error dialogs in general
      // "--disable-infobars", // Hides top infobars/popups
      // "--enable-zero-copy", // Better zero-copy decode
      // // "--use-gl=angle", // Keep for Vulkan/GL
      // // "--use-angle=gl",
      // "--enable-features=AcceleratedVideoEncoder,AcceleratedVideoDecodeLinuxGL,VaapiOnNvidiaGPUs",
      //
      // // "--enable-gpu-rasterization",
      // // "--canvas-oop-rasterization",
      // // "--enable-vaapi-video-encode", // VA-API encode
      // // "--enable-features=VaapiVideoEncoder,VaapiVideoDecoder,CanvasOopRasterization",
      // // "--enable-features=NvEncVideoEncode", // Force NVENC
      // "--disable-software-video-encoder", // Block software fallback
      // "--disable-software-video-decoder",
    ],
    env: {
      ...process.env, // preserve all other env vars
      PULSE_SINK: "rec_sink", // ← this is what Chromium sees
      // __NV_PRIME_RENDER_OFFLOAD: "1", // Offload to NVIDIA
      // __GLX_VENDOR_LIBRARY_NAME: "nvidia", // Use NVIDIA GLX
      // __VK_LAYER_NV_optimus: "NVIDIA_only",
      // GBM_BACKEND: "nvidia-drm", // GBM backend
      // LIBVA_DRIVER_NAME: "nvidia", // Force NVIDIA VA-API
      // NVD_BACKEND: "direct", // Direct NVIDIA backend
      // MOZ_DISABLE_RDD_SANDBOX: "1", // Bypass sandbox for VA-API
      // MOZ_X11_EGL: "1", // EGL on X11 for VA-API
      // MOZ_WEBRENDER: "1", // Force WebRender
      // __NV_PRIME_RENDER_OFFLOAD_PROVIDER: "NVIDIA Corporation",
      // __EGL_VENDOR_LIBRARY_FILENAMES:
      //   "/usr/share/glvnd/egl_vendor.d/10_nvidia.json",
    },
  });

  // setTimeout(() => {
  //   try {
  //     execSync(`
  //     pactl list sink-inputs short |
  //     grep chromium |
  //     awk '{print $1}' |
  //     xargs -I{} pactl move-sink-input {} rec_sink
  //   `);
  //   } catch {}
  // }, 3000);

  const obs = isTestMode ? null : await playbackEngine.connectToOBS(); // Connect once

  const page = await browserContext.newPage();
  await routeChromiumToRecSink();

  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);

  try {
    const lastCompleted = progressManager.getLastCompleted();

    if (lastCompleted) {
      console.log(`Resuming from last completed: ${lastCompleted}`);
      await page.goto(lastCompleted, { waitUntil: "networkidle" });

      const hasNext = await goToNextLesson(page);

      if (!hasNext && !isTestMode) {
        console.log("Last lecture already completed. Nothing to resume.");
        process.exit(0);
      }
    } else {
      await page.goto(startUrl, { waitUntil: "networkidle" });
    }

    // Wait until either video OR login form appears
    await page.waitForFunction(
      () => {
        const video = document.querySelector("video");
        const loginInput = document.querySelector('input[type="password"]');
        return video || loginInput;
      },
      { timeout: 0 },
    );

    const isLoggedOut = await page.evaluate(() => {
      return !!document.querySelector('input[type="password"]');
    });

    if (isLoggedOut) {
      console.log("\nLogin required. Please log in manually...");

      // Wait until login completes and video appears
      await page.waitForSelector("video", { timeout: 0 });

      console.log("Login detected. Continuing batch...");
    }

    if (isTestMode) {
      // in test mode
      await page.waitForTimeout(500);
      console.log("Running in TEST MODE. Batch disabled.");
      console.log("Browser will remain open for manual interaction.");

      return new Promise(() => {}); // Keep process alive
    } else {
      let chromiumAddress = null;

      // Create headless virtual output and find its name reliably
      try {
        const monitorsRaw = execSync("hyprctl monitors -j", {
          encoding: "utf8",
        });
        const monitors = JSON.parse(monitorsRaw);
        const headlessExists = monitors.some((m) => m.name === VIRTUAL_MONITOR);
        if (!headlessExists) {
          execSync(`hyprctl output create headless ${VIRTUAL_MONITOR}`);
          console.log(
            `HEADLESS monitor not active. Created new headless output ${VIRTUAL_MONITOR}`,
          );
        } else {
          console.log(`Existing headless output detected: ${VIRTUAL_MONITOR}`);
        }

        await new Promise((r) => setTimeout(r, 800)); // Wait for registration

        const updatedMonitorsRaw = execSync("hyprctl monitors -j", {
          encoding: "utf8",
        });
        const updatedMonitors = JSON.parse(updatedMonitorsRaw);
        const headlessMonitors = updatedMonitors.find(
          (m) => m.name === VIRTUAL_MONITOR,
        );

        if (!headlessMonitors) {
          throw new Error(`HEADLESS-2 not found after creation attempt`);
        }

        execSync(
          `hyprctl keyword monitor ${VIRTUAL_MONITOR},1280x720@30,auto,1,bitdepth,8`,
        );
        console.log(`Configured ${VIRTUAL_MONITOR} to 1280x720@30, bitdepth 8`);
        // execSync(
        //   `hyprctl keyword monitor ${VIRTUAL_MONITOR},1920x1080@30,auto,1,bitdepth,8`,
        // );
        // console.log(
        //   `Configured ${VIRTUAL_MONITOR} to 1920x1080@30, bitdepth 8`,
        // );

        let chromiumAddress = getChromiumWindowAddress();

        if (chromiumAddress) {
          // Move silently
          execSync(
            `hyprctl dispatch movetoworkspacesilent ${VIRTUAL_WORKSPACE},address:${chromiumAddress}`,
          );
          await new Promise((r) => setTimeout(r, 1500));

          console.log(`Moved Chromium to workspace ${VIRTUAL_WORKSPACE}`);
        } else {
          console.warn("No Chromium address found — skipping move");
        }
        // ----------------------------------------------------------------------------------

        // Optional: Make sure wayvnc is not already running from previous run
        // execSync("pkill -f wayvnc || true");

        // Start wayvnc EARLY — before workspace assign or move
        const vncProcess = spawn(
          "wayvnc",
          ["-o", VIRTUAL_MONITOR, "--no-auth"],
          {
            detached: true,
            stdio: "ignore",
          },
        );
        vncProcess.unref();
        console.log(`wayvnc started EARLY on ${VIRTUAL_MONITOR}`);

        await new Promise((r) => setTimeout(r, 1000)); // Give wayvnc time to attach
        // Move the entire workspace to the headless monitor (repo-style)
        execSync(
          `hyprctl dispatch moveworkspacetomonitor ${VIRTUAL_WORKSPACE} ${VIRTUAL_MONITOR}`,
        );
        await new Promise((r) => setTimeout(r, 500));

        // Activate the workspace briefly to commit the binding
        execSync(`hyprctl dispatch workspace ${VIRTUAL_WORKSPACE}`);
        await new Promise((r) => setTimeout(r, 300));
        // execSync(`hyprctl dispatch fullscreen 3`);
        // await new Promise((r) => setTimeout(r, 300));
        console.log(
          `Moved workspace ${VIRTUAL_WORKSPACE} to ${VIRTUAL_MONITOR}`,
        );

        // Return focus to your real monitor (prevents getting stuck)
        execSync(`hyprctl dispatch focusmonitor ${REAL_MONITOR}`);
        console.log(`Focus returned to ${REAL_MONITOR}`);
      } catch (err) {
        console.error("Headless setup failed:", err.message);
      }
    } // -------------------------------------------------------------------------------

    try {
      // Temporarily stop hypridle to prevent locking/DPMS off
      execSync("pkill -x hypridle || true");
      execSync(
        'notify-send "igate-recorder" "Idle lock/DPMS disabled during batch"',
      );
      console.log(
        "hypridle stopped (idle lock/DPMS inhibited during recording)",
      );
    } catch (err) {
      console.warn("Failed to stop hypridle:", err.message);
    }

    await runBatch(
      page,
      progressManager,
      playbackEngine,
      obs,
      () => stopRequested,
    );
  } catch (err) {
    console.error("Fatal error:", err);
  } finally {
    if (!isTestMode) {
      if (VIRTUAL_MONITOR) {
        execSync(`hyprctl output destroy ${VIRTUAL_MONITOR}`);
        console.log(`Destroyed ${VIRTUAL_MONITOR}`);
      }
      execSync("pkill wayvnc || true");
      try {
        // Restart hypridle
        execSync("uwsm-app -- hypridle >/dev/null 2>&1 &");
        console.log("hypridle restarted (idle lock/DPMS re-enabled)");
      } catch (err) {
        console.warn("Failed to restart hypridle:", err.message);
      }
    }

    if (!isTestMode) {
      await browserContext.close();
    }
    if (obs) {
      obs.disconnect();
    }
    if (!isTestMode && fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
    }
  }
}

main();
