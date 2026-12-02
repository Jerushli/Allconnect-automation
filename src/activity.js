'use strict';

function notifyActivity(callback, activity) {
  try {
    if (typeof callback === 'function') callback(activity);
  } catch {
    // Optional activity reporting must never interrupt automation.
  }
}

module.exports = { notifyActivity };
