'use strict';

const { test, expect } = require('@playwright/test');
const { notifyActivity } = require('../src/activity');

test('activity callback exceptions are isolated from automation', () => {
  expect(() => notifyActivity(() => { throw new Error('monitor unavailable'); }, {
    stage: 'portal_login', activityId: 'portal_connecting',
    activityStatus: 'started', message: 'Connecting to portal'
  })).not.toThrow();
  expect(() => notifyActivity(undefined, {})).not.toThrow();
});
