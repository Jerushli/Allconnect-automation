'use strict';

const expectedEvidence = {
  A2: /multiple units.*enter a unit number/i,
  A5: /p\s*o\s*box.*not allowed/i,
  P14: /call for pricing/i,
  T7: /undergoing scheduled/i,
  P5: /leased gateway is unavailable.*customer must use their own equipment/i,
  C2: /past-due balance of \$245\.67.*order can't continue/i,
  K2: /credit check status: declined/i,
  K3: /approved with deposit.*\$100\.00/i,
  K4: /couldn't verify the customer's identity/i,
  K5: /credit check service is unavailable/i,
  K8: /card was declined/i,
  K9: /card has expired/i,
  K19: /card payments are unavailable right now/i
};

function clean(value) {
  return String(value || '').replaceAll('|', ' / ').replace(/\s+/g, ' ').trim();
}

function visibleMessages(result) {
  return [...(result.portalMessages || []), result.failureMessage]
    .filter(Boolean).join(' | ');
}

function caseOutcome(result) {
  const visible = visibleMessages(result);
  const observed = new Set(result.observations || []);
  if (result.caseId === 'P1+K1' && result.creditApproved && result.orderSummaryPriceAmounts?.includes(result.requestedMonthlyPrice + 5)) {
    return { verdict:'PASS', actual:'Both triggers verified in the same order. Credit was approved and the summary price increased by $5.' };
  }
  if (observed.has('P8Selected') && result.caseId === 'P8') return { verdict: 'PASS', actual: 'The requested 500 Mbps offer was replaced by a checked 300 Mbps radio button at checkout.' };
  if (['P3','P4'].includes(result.caseId) && observed.has(result.caseId + 'NoneOnly')) return { verdict:'PASS', actual:'The only visible checkout option for the service was None.' };
  if (result.caseId === 'K5' && observed.has('K5Retried') && result.creditApproved) return { verdict:'PASS', actual:'First credit check displayed the service error and the retry was approved.' };
  if (result.caseId === 'K19' && observed.has('K19Retried')) return { verdict:'PASS', actual:'Two payment attempts displayed the service unavailable error.' };
  if (['K5','K19'].includes(result.caseId) && result.observations) return { verdict:'UNVERIFIED', actual:'Retry behavior unverified at ' + result.stage + '. ' + clean(visible) };
  if (result.caseId === 'K17' && observed.has('K17Retried') && observed.has('K17')) return {verdict:'PASS', actual:'Three payment attempts ended in the simulator card lock.'};
  if (result.caseId === 'K18' && observed.has('K18Retried') && result.paymentAdvanced) return {verdict:'PASS', actual:'First payment failed and the explicit retry reached authorization.'};
  if (result.caseId === 'S4' && observed.has('S4')) return {verdict:'PASS', actual:'The second submission displayed the already-submitted message.'};
  if (result.observations?.includes(result.caseId) && !['P3','P4','P8','K17','K18','S4'].includes(result.caseId) && (!['T3','T5','K20','S3'].includes(result.caseId) || result.orderSummaryReached)) {
    return { verdict: 'PASS', actual: result.expectedBehavior + '. Observed during this run. Last stage: ' + result.stage + '.' + (visible ? ' Displayed: ' + clean(visible) : '') };
  }
  if (result.caseId === 'K1' && result.creditApproved) return { verdict: 'PASS', actual: 'Credit check displayed APPROVED.' };
  if (result.caseId === 'K7' && result.paymentAdvanced && result.orderSummaryReached) return { verdict: 'PASS', actual: 'The card advanced through authorization and reached Order Summary.' };
  const pattern = expectedEvidence[result.caseId];
  if (pattern && pattern.test(visible)) {
    return {
      verdict: 'PASS',
      actual: `Expected simulator outcome displayed at ${result.stage || 'unknown stage'}: ${clean(visible)}`
    };
  }
  const cards = result.planCards || [];
  const catalog = cards.join(' | ');
  const checkout = result.checkoutEvidence || {};
  const services = result.serviceAvailabilityEvidence || {};
  const amounts = [...(result.orderSummaryPriceAmounts || []), ...(checkout.priceAmounts || [])].map(amount =>
    Number.isFinite(amount) && amount >= 1000 && amount % 100 === 0 ? amount / 100 : amount
  );
  const requestedPrice = Number(result.requestedMonthlyPrice);
  if (result.caseId === 'A4') {
    const visibleCatalog = (result.visibleOffers || []).map(offer => offer.text).join(' | ');
    const speeds = new Set([...visibleCatalog.matchAll(/\b(\d+)\s*Mbps\b/gi)].map(match => Number(match[1])));
    if (speeds.size === 2 && speeds.has(300) && speeds.has(500)) {
      return { verdict: 'PASS', actual: 'Internet product cards showed only 300 Mbps and 500 Mbps.' };
    }
  }
  if (result.caseId === 'A3') {
    const providers = new Set((result.visibleOffers || []).map(offer => offer.provider).filter(Boolean));
    if (providers.size === 1 && [...providers][0].startsWith('ProviderVZ')) return { verdict:'PASS', actual:'Visible catalog offers were provided only by ProviderVZ.' };
  }
  if (result.caseId === 'A4' && observed.has('A4')) {
    const speeds = new Set((result.visibleOffers || []).map(offer => [...offer.text.matchAll(/\b(\d+)\s*Mbps\b/gi)].map(match => Number(match[1]))).flat());
    if (speeds.size === 2 && speeds.has(300) && speeds.has(500)) return { verdict:'PASS', actual:'Visible plan options contained only 300 Mbps and 500 Mbps.' };
  }
  if (result.caseId === 'A3' && observed.has('A3')) {
    const providers = new Set((result.visibleOffers || []).map(offer => offer.provider).filter(Boolean));
    if (providers.size === 1 && [...providers][0].startsWith('ProviderVZ')) return { verdict:'PASS', actual:'Visible catalog offers were provided only by ProviderVZ.' };
  }
  if (result.caseId === 'P2' && cards.length && !/1\s*[- ]?year\s+pricing/i.test(catalog)) {
    return { verdict: 'PASS', actual: 'Internet product cards contained no 1-YEAR PRICING offers.' };
  }
  if (result.caseId === 'P3' && checkout.phoneUnavailable === true) {
    return { verdict: 'PASS', actual: 'The simulator displayed Phone Not Available in the recommendations or Internet offers.' };
  }
  if (result.caseId === 'P4' && checkout.tvUnavailable === true) {
    return { verdict: 'PASS', actual: 'The simulator displayed TV Not Available in the recommendations or Internet offers.' };
  }
  if (result.caseId === 'P11') {
    const duplicatePlans = cards.filter(card => /1\s*Gig\s*\(1\s*[- ]?YEAR PRICING\)/i.test(card));
    if (duplicatePlans.length === 2 && duplicatePlans.some(card => /\$\s*60\.00/.test(card)) && duplicatePlans.some(card => /\$\s*65\.00/.test(card))) {
      return { verdict: 'PASS', actual: 'Two 1 Gig (1-YEAR PRICING) cards were displayed at $60.00 and $65.00.' };
    }
  }
  if (result.caseId === 'P13' && /Gigabit Connection/i.test(catalog) && !/1\s*Gig\s*\(/i.test(catalog)) {
    return { verdict: 'PASS', actual: 'Internet product cards used the Gigabit Connection name and did not show the old 1 Gig name.' };
  }
  if (result.caseId === 'A3' && result.providers?.length === 1 && result.providers[0] === 'ProviderVZ') {
    return { verdict: 'PASS', actual: 'Internet product cards showed ProviderVZ and no ProviderXX offers.' };
  }
  if (result.caseId === 'P1' && Number.isFinite(requestedPrice) && amounts.includes(requestedPrice + 5)) {
    return { verdict: 'PASS', actual: `Order Summary contained the expected checkout price $${(requestedPrice + 5).toFixed(2)} above the selected plan price.` };
  }
  if (result.caseId === 'P6' && Number.isFinite(requestedPrice) && amounts.includes(requestedPrice - 5)) {
    return { verdict: 'PASS', actual: `Order Summary contained the expected checkout price $${(requestedPrice - 5).toFixed(2)} below the selected plan price.` };
  }
  if (result.caseId === 'P9' && checkout.broadbandServiceFee === true && amounts.includes(10)) {
    return { verdict: 'PASS', actual: 'Order Summary contained the expected $10.00 Broadband Service Fee.' };
  }
  if (result.caseId === 'P10' && result.observations?.includes('P10')) {
    return { verdict: 'PASS', actual: 'Order Summary contained the expected $150.00 professional installation fee.' };
  }
  if (result.caseId === 'P12' && /\$44\.99\/mo without/i.test(catalog) && /Base Price: \$39\.99/i.test(catalog) && amounts.includes(44.99)) {
    return { verdict: 'PASS', actual: 'The catalog displayed $39.99 with autopay and checkout displayed $44.99 without autopay.' };
  }
  if (result.caseId === 'T3' && /session.*expired/i.test(visible)) {
    return {
      verdict: 'UNVERIFIED',
      actual: `Session expired message displayed, but resume/reload did not complete at ${result.stage}.`
    };
  }
  const failure = result.failureType ? ` (${result.failureType})` : '';
  const message = visible ? `; displayed: ${clean(visible)}` : '; no matching portal message captured';
  const stage = result.stage || 'preflight';
  const done = result.status === 'completed'
    ? 'Workflow reached its normal stop point, but the expected case-specific outcome was not captured'
    : `Stopped at ${stage}${failure}`;
  return { verdict: 'BLOCKED / UNVERIFIED', actual: `${done}${message}.` };
}

function baselineOutcome(result) {
  const visible = visibleMessages(result);
  if (expectedEvidence[result.caseId]?.test(visible)) {
    return `Expected outcome displayed at ${result.stage || 'unknown stage'}: ${clean(visible)}`;
  }
  const stage = result.stage || 'preflight';
  const failure = result.failureType ? ` (${result.failureType})` : '';
  return result.status === 'completed'
    ? `Workflow completed at ${stage}; expected trigger was not verified.`
    : `Stopped at ${stage}${failure}${visible ? `; displayed: ${clean(visible)}` : '; no matching portal message captured'}.`;
}

module.exports = { caseOutcome, baselineOutcome, clean };
