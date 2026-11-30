'use strict';

const { test, expect } = require('@playwright/test');
const {
  advanceProviderCheckout,
  completeProviderCustomizations
} = require('../src/main');

test('provider checkout waits for the delayed Continue control and accepts the alternate label', async ({ page }) => {
  await page.setContent(`
    <iframe id="checkoutContent" srcdoc="<!doctype html><body>
      <script>
        setTimeout(() => {
          const button = document.createElement('input');
          button.type = 'button';
          button.className = 'cbtn';
          button.value = 'Continue >';
          button.onclick = () => {
            document.body.innerHTML = '<label>Customer did not request Broadband Fact labels<input type=radio name=labels value=no></label><label>Customer requested Broadband Fact Labels<input type=radio name=labels value=yes></label>';
          };
          document.body.append(button);
        }, 120);
      </script>
    </body>"></iframe>`);

  const result = await advanceProviderCheckout(page, {
    forwardTimeout: 3000,
    customizationTimeout: 3000
  });

  expect(result.customizationControlsVisible).toBe(true);
  await expect(page.frameLocator('#checkoutContent').locator('input[name="labels"]')).toHaveCount(2);
});

test('customization checks every visible Read acknowledgement when the simulator adds one', async ({ page }) => {
  await page.setContent(`
    <iframe id="checkoutContent" srcdoc="<!doctype html><body>
      <label>Customer did not request Broadband Fact labels<input type=radio name=labels value=no checked></label>
      <label>Customer requested Broadband Fact Labels<input type=radio name=labels value=yes></label>
      <label>Read<input type=checkbox name=read1></label>
      <label>MANDATORY extra disclosure — Read<input type=checkbox name=read2></label>
      <label>XI/XV Leased Gateway<input type=radio name=equipment value=leased></label>
      <label>INTERNET/VOICE EQUIPMENT OWN<input type=radio name=equipment value=own checked></label>
      <input class=cbtn type=button value='Forward >'>
      <select aria-label='Account holder'><option value=yes>Yes</option></select>
    </body>"></iframe>`);

  await completeProviderCustomizations(page, {
    checkout: {
      broadbandFactLabels: 'not_requested',
      broadbandFactLabelsRead: true,
      equipment: 'own_equipment',
      nowTv: false
    }
  });

  const checks = page.frameLocator('#checkoutContent').locator('input[type="checkbox"]');
  await expect(checks).toHaveCount(2);
  await expect(checks.nth(0)).toBeChecked();
  await expect(checks.nth(1)).toBeChecked();
});
