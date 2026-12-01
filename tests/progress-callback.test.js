'use strict';

const { test, expect } = require('@playwright/test');
const { notifyProgress } = require('../src/main');

test('progress monitoring callback failures do not escape automation instrumentation', () => {
  const received = [];
  expect(() => notifyProgress(step => received.push(step), 'Portal Login')).not.toThrow();
  expect(() => notifyProgress(() => { throw new Error('monitor disconnected'); }, 'Basic Information')).not.toThrow();
  expect(() => notifyProgress(undefined, 'Address Validation')).not.toThrow();
  expect(received).toEqual(['Portal Login']);
});
