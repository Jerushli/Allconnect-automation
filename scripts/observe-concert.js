'use strict';

// Evaluate visible simulator text in its own frame. Only named observations
// leave the browser. Customer text and form field values are never returned.
async function observeConcert(page, events) {
  await page.exposeFunction('recordConcertObservation', key => {
    if (Object.hasOwn(signals, key) || ['I2','P8','P15','T1','T2','T5','T6','K16','S3','K20'].includes(key)) events.add(key);
  });
  await page.addInitScript(patterns => {
    const checks = Object.entries(patterns).map(([key, pattern]) => [key, new RegExp(pattern, 'i')]);
    const seen = new Set();
    const began = new Map();
    const mark = key => {
      if (seen.has(key)) return;
      seen.add(key);
      window.recordConcertObservation(key).catch(() => {});
    };
    const check = () => {
      if (!document.body) return;
      const visible = document.body.innerText.replace(/\s+/g, ' ');
      const inCheckout = /\/allconnect-frame\/checkout\/?$/.test(location.pathname);
      if (inCheckout) {
        const loading = document.querySelector('.frame-msg[role="status"]');
        if (loading && !began.has('frame')) began.set('frame', Date.now());
        if (!loading && began.has('frame') && Date.now() - began.get('frame') >= 24000) mark('T1');
        const retry = document.querySelector('input[value="Retry"]');
        if (retry) began.set('retry', true);
        if (!retry && began.has('retry') && document.querySelector('input[value="Forward >"]')) mark('T2');
        if (document.querySelector('#custPhone') && document.querySelector('input[value="Continue >"]')) mark('T5');
        if (document.querySelectorAll('label.m-read input:checked').length >= 2 && document.querySelector('[name="labels"]')) mark('T6');
        const min = document.querySelector('input[type="date"][min]')?.min;
        const now = new Date();
        const day = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
        if (min && Date.parse(min) - day === 21 * 86400000) mark('I2');
        if (/300\s*Mbps/i.test(visible) && !/500\s*Mbps/i.test(visible) && document.querySelector('input[value="Forward >"]')) mark('P8');
        const missingName = document.querySelector('[aria-label="Card Holder Name"]');
        if (missingName && !missingName.value && /Required Field/.test(missingName.parentElement.innerText)) mark('K16');
      }
      const lines = [...document.querySelectorAll('#itemsBlock h4[id^="row_"] #monPrice')].map(el => Number(el.textContent.trim()));
      const total = document.querySelector('#totalPrice');
      if (total && lines.length && Math.abs(Number(total.value) - lines.reduce((sum,n) => sum+n,0) - 5) < 0.001) mark('P15');
      for (const [key, re] of checks) {
        if (!seen.has(key) && re.test(visible)) {
          seen.add(key);
          window.recordConcertObservation(key).catch(() => {});
        }
      }
    };
    document.addEventListener('DOMContentLoaded', () => {
      check();
      document.addEventListener('change', check);
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, attributes: true, characterData: true, subtree: true });
    }, { once: true });
  }, signals);
}

const signals = {
  T3: 'Your session has expired. Please sign in again',
  T4: 'New! ProviderXX Mobile.{0,45}Add a line for',
  A1: 'Address Not Matched.{0,80}Did you mean',
  P3: 'phone.{0,12}(?:not available|unavailable)',
  P4: '(?:television|TV).{0,12}(?:not available|unavailable)',
  P7: '(?:plan|offer).{0,50}(?:no longer available|removed|disappeared)',
  P9: 'Broadband Service Fee.{0,40}\\$10\\.00',
  P10: 'PRO_INSTALL.{0,30}\\$150\\.00',
  I1: "Self-install isn.t available at this address",
  I3: "Professional installation isn.t available at this address",
  C1: 'active ProviderXX account already exists at this address|already (?:has|have|a).{0,45}(?:service|customer).{0,35}(?:this|same) address',
  C3: '(?:existing|active|has|have).{0,50}service at (?:a different|another) address',
  C4: 'name entered doesn.t match our records|name.{0,40}(?:does not|doesn.t) match.{0,30}account',
  C5: 'account holder must be on the call|caller (?:is not|isn.t) the account holder',
  K6: 'under (?:the age of )?18|must be (?:at least )?18',
  K10: 'Enter a valid card number|card number.{0,40}(?:invalid|incorrect|not valid)|invalid card number',
  K11: 'security code.{0,40}(?:wrong|incorrect|invalid|does not match)|incorrect security code',
  K12: 'Enter a valid expiration date|expir(?:y|ation) date.{0,45}(?:wrong|incorrect|past|invalid)|card has expired',
  K13: 'Check the billing zip code|billing (?:zip|postal).{0,45}(?:does not match|mismatch|doesn.t match)',
  K14: 'billing (?:street|address).{0,45}(?:does not match|mismatch|doesn.t match)',
  K15: '(?:American Express|Amex).{0,45}(?:not accepted|not supported|isn.t accepted)',
  K16: '(?:name on card|card.?holder name).{0,30}(?:required|missing)',
  K17: '(?:card payment|card).{0,25}locked',
  K18: 'couldn.t process the card right now|payment service.{0,35}(?:error|unavailable|failed)',
  K21: 'insufficient funds',
  S1: '(?:place order|place the order|order placement).{0,45}(?:failed|unable)|unable to place (?:the |your )?order',
  S4: 'duplicate (?:order|submission)|already submitted'
};


async function exerciseCase(id, stage, page, control, observations) {
  const frame = page.frameLocator('#checkoutContent');
  if (stage === 'overview' && ['P3','P4','P8'].includes(id)) {
    const group = id === 'P3' ? 'phone' : id === 'P4' ? 'video' : 'internet';
    const choices = frame.locator('input[name="' + group + '"]:visible');
    const labels = await choices.evaluateAll(nodes => nodes.map(node => ({
      text: node.closest('label')?.innerText.trim() || '', checked: node.checked
    })));
    if (id === 'P8') {
      if (labels.some(option => option.checked && /300\s*Mbps/i.test(option.text))) observations.add('P8Selected');
    } else if (labels.length === 1 && /^None$/i.test(labels[0].text)) {
      observations.add(id + 'NoneOnly');
    }
  }
  if (stage === 'credit' && id === 'K5') {
    const message = frame.getByText(/credit check service is unavailable/i).first();
    await message.waitFor();
    await frame.getByRole('button', { name: 'OK', exact: true }).click();
    await control.click();
    observations.add('K5Retried');
  }
  if (stage === 'submit' && id === 'S3') {
    const start = Date.now();
    await frame.getByText(/Submitting order/i).first().waitFor({ timeout: 4000 });
    await frame.locator('.summary').waitFor({ timeout: 105000 });
    if (Date.now() - start >= 89000) observations.add('S3');
  }
  if (stage === 'payment' && id === 'K20') {
    const start = Date.now();
    await frame.getByText(/Processing payment/i).first().waitFor({ timeout: 4000 });
    await frame.locator('#submitOrder').waitFor({ timeout: 75000 });
    if (Date.now() - start >= 59000) observations.add('K20');
  }
  if (stage === 'submit' && id === 'S4') {
    if (await control.isVisible() && await control.isEnabled()) {
      await control.click({ timeout: 3000 });
      await frame.getByText(/already been submitted/i).first().waitFor();
      observations.add('S4');
    }
  }
  if (stage === 'payment' && ['K17','K18','K19'].includes(id)) {
    const message = id === 'K17' ? /security code is incorrect/i : id === 'K18' ? /process the card right now/i : /payments are unavailable/i;
    const attempts = id === 'K17' ? 3 : 2;
    for (let n = 1; n < attempts; n++) {
      await frame.getByText(message).first().waitFor();
      await frame.getByRole('button', { name: 'OK', exact: true }).click();
      await control.click();
    }
    if (id === 'K17') await frame.getByText(/payment is locked/i).first().waitFor();
    if (id === 'K19') await frame.getByText(message).first().waitFor();
    observations.add(id + 'Retried');
  }
  if (stage === 'checkoutFinished' && ['S2','S5'].includes(id)) {
    const close = frame.locator('#CloseConvertedCall_Comcast_FS');
    await close.waitFor({ timeout: 10000 });
    const text = await close.innerText();
    if (id === 'S2' && text.trim() === 'Your order has been placed.') observations.add('S2');
    if (id === 'S5' && /300\s*Mbps/i.test(text) && !/500\s*Mbps/i.test(text)) observations.add('S5');
  }
}

module.exports = { observeConcert, exerciseCase };
