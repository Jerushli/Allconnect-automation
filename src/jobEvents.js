'use strict';

const crypto = require('crypto');

const SAFE_STAGES = new Map([
  ['Portal Login', ['portal_login', 'Portal login completed']],
  ['Basic Information', ['basic_information', 'Basic information completed']],
  ['Address Validation', ['address_validation', 'Service address validated']],
  ['Customer Qualification', ['customer_qualification', 'Customer qualification completed']],
  ['Recommendations', ['recommendations', 'Available plans retrieved']],
  ['Plan Selection', ['plan_selection', 'Plan selected']],
  ['Checkout Inspection', ['checkout', 'Checkout opened']],
  ['Apply Customizations', ['product_customization', 'Product customization completed']],
  ['Account Holder Forward', ['account_holder_qualification', 'Account holder qualification completed']],
  ['Demo Credit Check, Installation and Payment', ['installation_payment', 'Installation and payment completed']]
]);
const ACTIVITY_STAGES = new Set([...SAFE_STAGES.values()].map(([stage]) => stage));
const EVENT_FIELDS = new Set([
  'event', 'status', 'step', 'totalSteps', 'progress', 'stage', 'message',
  'finalOrderSubmitted', 'failureCode', 'failureCategory', 'failedStage',
  'failedStep', 'lastCompletedStage', 'activityId', 'activityStatus', 'completedSteps'
]);

class JobEvents {
  constructor() {
    this.history = new Map();
    this.listeners = new Map();
    this.tickets = new Map();
  }

  issueTicket(jobId) {
    const ticket = crypto.randomBytes(32).toString('base64url');
    this.tickets.set(jobId, ticket);
    return ticket;
  }

  authorize(jobId, ticket) {
    const expected = this.tickets.get(jobId);
    if (typeof ticket !== 'string' || !expected) return false;
    const a = Buffer.from(ticket);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  emit(jobId, fields) {
    const events = this.history.get(jobId) || [];
    const safeFields = Object.fromEntries(Object.entries(fields).filter(([key]) => EVENT_FIELDS.has(key)));
    const event = Object.freeze({ jobId, sequence: events.length + 1, timestamp: new Date().toISOString(), ...safeFields });
    events.push(event);
    this.history.set(jobId, events);
    for (const listener of this.listeners.get(jobId) || []) {
      try { listener(event); } catch { /* Monitoring delivery must not interrupt automation. */ }
    }
    return event;
  }

  subscribe(jobId, listener) {
    const listeners = this.listeners.get(jobId) || new Set();
    listeners.add(listener);
    this.listeners.set(jobId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(jobId);
    };
  }

  replay(jobId) { return [...(this.history.get(jobId) || [])]; }

  progress(jobId, step) {
    const milestone = SAFE_STAGES.get(step);
    if (!milestone) return;
    const events = this.history.get(jobId) || [];
    const completed = events.filter(event => event.event === 'job.progress');
    if (completed.some(event => event.stage === milestone[0])) return;
    this.emit(jobId, {
      event: 'job.progress', status: 'running', step: completed.length + 1,
      totalSteps: 10, progress: Math.round((completed.length + 1) * 10),
      stage: milestone[0], message: milestone[1]
    });
  }

  activity(jobId, activity) {
    if (!activity || !ACTIVITY_STAGES.has(activity.stage) ||
      !/^[a-z][a-z0-9_]{2,63}$/.test(activity.activityId || '') ||
      !['started', 'completed', 'failed'].includes(activity.activityStatus) ||
      typeof activity.message !== 'string' || !activity.message.trim()) return null;
    const completedEvents = this.replay(jobId).filter(event => event.event === 'job.progress');
    const completedSteps = completedEvents.length;
    return this.emit(jobId, {
      event: 'job.activity',
      status: 'running',
      stage: activity.stage,
      activityId: activity.activityId,
      activityStatus: activity.activityStatus,
      completedSteps,
      totalSteps: 10,
      progress: completedSteps * 10,
      message: activity.message.slice(0, 300)
    });
  }
}

module.exports = { JobEvents };
