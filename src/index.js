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

if (!process.argv.includes("--test")) {
  if (fs.existsSync(LOCK_FILE)) {
    console.error("Another instance appears to be running. Exiting.");
    process.exit(1);
  }

  fs.writeFileSync(LOCK_FILE, String(process.pid));
}

const PROFILE_PATH = "/home/mkso/.config/chromium-record";

let browserContext = null;

process.on("SIGINT", async () => {
  console.log("\nGraceful shutdown initiated...");

  if (browserContext) {
    await browserContext.close();
  }

  if (fs.existsSync(LOCK_FILE)) {
    fs.unlinkSync(LOCK_FILE);
  }

  process.exit(0);
});

let stopRequested = false;

process.on("SIGINT", () => {
  if (!stopRequested) {
    console.log("\nGraceful shutdown requested. Finishing current lecture...");
    stopRequested = true;
  }
});

async function main() {
  const args = process.argv.slice(2);

  const startUrl = args.find((arg) => arg.startsWith("http"));
  const isTestMode = args.includes("--test");

  if (!startUrl) {
    console.error("Error: Please provide starting lesson URL.");
    process.exit(1);
  }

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
      "--enable-features=UseOzonePlatform",
      "--ozone-platform=wayland",
      "--ozone-platform-hint=wayland",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-blink-features=AutomationControlled",
      "--disable-session-crashed-bubble",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble", // Hides the bubble in many cases
      "--hide-crash-restore-bubble", // Chrome 113+ specific flag
      "--noerrdialogs", // Suppresses error dialogs in general
      "--disable-infobars", // Hides top infobars/popups
    ],
    env: {
      ...process.env, // preserve all other env vars
      PULSE_SINK: "rec_sink", // ← this is what Chromium sees
    },
  });

  const obs = await playbackEngine.connectToOBS(); // Connect once

  const page = await browserContext.newPage();

  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);

  let virtualOutputName = null;
  try {
    const lastCompleted = progressManager.getLastCompleted();

    if (lastCompleted) {
      console.log(`Resuming from last completed: ${lastCompleted}`);
      await page.goto(lastCompleted, { waitUntil: "networkidle" });

      const hasNext = await goToNextLesson(page);

      if (!hasNext) {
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

    // Now ensure window is fullscreen (after login if needed)
    // await page.waitForSelector('body');
    // await page.bringToFront();
    //
    // execSync('hyprctl dispatch fullscreen active');

    // Find Chromium client address
    // let chromiumAddress = null;
    // try {
    //   const output = execSync('hyprctl clients -j', { encoding: 'utf8' });
    //   const clients = JSON.parse(output);
    //   const chromium = clients.find(c =>
    //     c.class === 'chromium' &&
    //     c.title.includes('i-GATE')
    //   );
    //   if (chromium?.address) {
    //     chromiumAddress = chromium.address;
    //   }
    // } catch (err) {
    //   console.warn('Could not find Chromium address for workspace move:', err.message);
    // }
    // if (chromiumAddress) {
    //   execSync(`hyprctl dispatch movetoworkspacesilent special,address:${chromiumAddress}`);
    //   console.log('Moved Chromium to special:lecture workspace for background capture');
    // }

    const dummyWorkspace = "special:recording"; // Unused high number
    let chromiumAddress = null;
    // Create headless virtual output and find its name reliably
    try {
      const monitorsRaw = execSync("hyprctl monitors -j", { encoding: "utf8" });
      const monitors = JSON.parse(monitorsRaw);
      const headlessExists = monitors.some((m) =>
        m.name.startsWith("HEADLESS-"),
      );
      if (!headlessExists) {
        execSync("hyprctl output create headless");
        console.log("Created new headless output");
      } else {
        console.log("Existing headless output detected");
      }

      await new Promise((r) => setTimeout(r, 800)); // Wait for registration

      const updatedMonitorsRaw = execSync("hyprctl monitors -j", {
        encoding: "utf8",
      });
      const updatedMonitors = JSON.parse(updatedMonitorsRaw);
      const headlessMonitors = updatedMonitors
        .filter((m) => m.name.startsWith("HEADLESS-"))
        .sort(
          (a, b) =>
            parseInt(b.name.split("-")[1]) - parseInt(a.name.split("-")[1]),
        );

      if (headlessMonitors.length > 0) {
        virtualOutputName = headlessMonitors[0].name;
      } else {
        throw new Error("No HEADLESS output found");
      }

      execSync(
        `hyprctl keyword monitor ${virtualOutputName},1920x1080@60,auto,1,bitdepth,8`,
      );
      console.log(`Configured ${virtualOutputName}`);

      // Start wayvnc EARLY — before workspace assign or move
      const vncProcess = spawn(
        "wayvnc",
        ["-o", virtualOutputName, "--no-auth"],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      vncProcess.unref();
      console.log(`wayvnc started EARLY on ${virtualOutputName}`);
      await new Promise((r) => setTimeout(r, 1200)); // Give wayvnc time to attach

      // Assign workspace after wayvnc is running (with retry)
      let bindingSuccess = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          execSync(`hyprctl dispatch workspace ${dummyWorkspace}`);
          await new Promise((r) => setTimeout(r, 600));

          execSync(
            `hyprctl keyword workspace ${dummyWorkspace},monitor:${virtualOutputName},default:true,persistent:true`,
          );
          await new Promise((r) => setTimeout(r, 400));

          console.log(
            `Assigned workspace ${dummyWorkspace} to ${virtualOutputName} (attempt ${attempt + 1})`,
          );
          bindingSuccess = true;
          break;
        } catch (bindErr) {
          console.warn(
            `Binding attempt ${attempt + 1} failed: ${bindErr.message}`,
          );
        }
      }
      if (!bindingSuccess)
        console.error("Workspace binding failed after retries");

      // Find address
      try {
        const output = execSync("hyprctl clients -j", { encoding: "utf8" });
        const clients = JSON.parse(output);
        const chromium = clients.find(
          (c) => c.class === "chromium" && c.title.includes("i-GATE"),
        );
        chromiumAddress = chromium?.address;
      } catch (err) {
        console.warn("No Chromium address:", err.message);
      }

      if (chromiumAddress) {
        // Move silently
        execSync(
          `hyprctl dispatch movetoworkspacesilent ${dummyWorkspace},address:${chromiumAddress}`,
        );
        await new Promise((r) => setTimeout(r, 1500));

        // Fallback direct move
        execSync(
          `hyprctl dispatch movewindow monitor ${virtualOutputName},address:${chromiumAddress}`,
        );
        await new Promise((r) => setTimeout(r, 800));

        console.log(
          `Moved Chromium to ${virtualOutputName} on workspace ${dummyWorkspace}`,
        );
      } else {
        console.warn("No Chromium address found — skipping move");
      }
    } catch (err) {
      console.error("Failed to create/configure headless:", err.message);
    }

    // Fullscreen AFTER move (optional, but try without if snap-back)
    if (chromiumAddress) {
      execSync(`hyprctl dispatch fullscreen 1,address:${chromiumAddress}`);
      await new Promise((r) => setTimeout(r, 500));
      console.log("Fullscreened Chromium on headless");
    }

    await page.waitForTimeout(500);

    if (isTestMode) {
      console.log("Running in TEST MODE. Batch disabled.");
      console.log("Browser will remain open for manual interaction.");

      return new Promise(() => {}); // Keep process alive
    }

    const courseIdMatch = startUrl.match(/courses\/(\d+)/);
    if (!courseIdMatch) {
      throw new Error("Invalid course URL.");
    }

    // const courseId = courseIdMatch[1];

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
    if (virtualOutputName) {
      execSync(`hyprctl output destroy ${virtualOutputName}`);
      console.log(`Destroyed ${virtualOutputName}`);
    }
    execSync("pkill wayvnc || true");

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
