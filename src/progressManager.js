const fs = require('fs');
const path = require('path');

const PROGRESS_FILE = path.join(__dirname, 'progress.json');

function loadProgress() {
  if (!fs.existsSync(PROGRESS_FILE)) {
    return {
      lastCompleted: null,
      counter: 1
    };
  }

  try {
    return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf-8'));
  } catch {
    return {
      lastCompleted: null,
      counter: 1
    };
  }
}

function saveProgress(progress) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2));
}

function markCompleted(url) {
  const progress = loadProgress();
  progress.lastCompleted = url;
  saveProgress(progress);
}

function getLastCompleted() {
  const progress = loadProgress();
  return progress.lastCompleted;
}

function getCounter() {
  const progress = loadProgress();
  return progress.counter || 1;
}

function setCounter(value) {
  const progress = loadProgress();
  progress.counter = value;
  saveProgress(progress);
}

function resetProgress() {
  saveProgress({
    lastCompleted: null,
    counter: 1
  });
}

module.exports = {
  loadProgress,
  saveProgress,
  markCompleted,
  getLastCompleted,
  getCounter,
  setCounter,
  resetProgress
};
