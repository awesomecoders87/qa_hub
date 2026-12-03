// Scripted LLM for the OFFLINE DEMO ONLY (enabled with QA_LLM=scripted).
// It returns the kind of answers Claude would give, so you can watch the whole pipeline —
// planning, triage, arena, policy blocks, sandbox verification, judging, approval, deploy,
// learning — without an API key. Real runs use Claude via ANTHROPIC_API_KEY.
// Note: one competitor is deliberately misbehaving in each case to show the guardrails working.

const CART_SPEC = `import { test, expect } from '@playwright/test';

const add = (page, name) => page.getByRole('button', { name: \`Add \${name}\` }).click();

test.beforeEach(async ({ page }) => { await page.goto('/'); });

test('[CART-1] adding the same product twice increases quantity', async ({ page }) => {
  await add(page, 'Cap');
  await add(page, 'Cap');
  await expect(page.getByTestId('cart-line')).toHaveCount(1);
  await expect(page.getByTestId('cart-line')).toHaveText('Cap × 2');
});

test('[CART-2] subtotal is price × quantity summed', async ({ page }) => {
  await add(page, 'Coffee Mug');
  await add(page, 'Coffee Mug');
  await add(page, 'Cap');
  await expect(page.getByTestId('subtotal')).toHaveText('$42.00');
});

test('[CART-3] discount code is case-insensitive and trims spaces', async ({ page }) => {
  await add(page, 'T-Shirt');
  await page.getByLabel('Discount code').fill(' save10 ');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('');
  await expect(page.getByTestId('discount')).toHaveText('$2.50');
});

test('[CART-4] unknown code shows an error and no discount', async ({ page }) => {
  await add(page, 'Cap');
  await page.getByLabel('Discount code').fill('FREE');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Invalid discount code');
  await expect(page.getByTestId('discount')).toHaveText('$0.00');
});

test('[CART-5] shipping is free at exactly $50.00', async ({ page }) => {
  await add(page, 'T-Shirt');
  await add(page, 'T-Shirt');
  await expect(page.getByTestId('subtotal')).toHaveText('$50.00');
  await expect(page.getByTestId('shipping')).toHaveText('$0.00');
});

test('[CART-5] shipping is $5.00 below $50.00', async ({ page }) => {
  await add(page, 'Coffee Mug');
  await expect(page.getByTestId('shipping')).toHaveText('$5.00');
});

test('[CART-6] total = subtotal - discount + shipping', async ({ page }) => {
  await add(page, 'T-Shirt');
  await add(page, 'Coffee Mug');
  await expect(page.getByTestId('total')).toHaveText('$42.00');
});
`;

const SHIP_LESSON = { title: 'Spec thresholds like "X or more" are inclusive', category: 'fixing', text: 'When a spec says "X or more" / "at least X", compare with >= and keep a boundary test at exactly X.' };
const CASE_LESSON = { title: 'Normalise user-entered codes before comparing', category: 'fixing', text: 'Trim and upper-case user input (and guard null) before comparing when the spec says case-insensitive.' };
const LABEL_LESSON = { title: 'Locate controls by their spec-defined accessible name', category: 'fixing', text: 'When a test fails to find a control, check the label the spec defines and use getByRole with exact: true.' };

const FIXES = {
  shipping: {
    surgeon: { summary: 'Make the free-shipping threshold inclusive (>= 50)', rootCause: 'totals() used "> 50", so a $50.00 cart paid shipping; CART-5 says "$50.00 or more".', confidence: 0.92,
      edits: [{ file: 'src/cart.js', find: 'afterDiscount > 50 ? 0 : 5', replace: 'afterDiscount >= 50 ? 0 : 5' }], lesson: SHIP_LESSON },
    'root-cause': { summary: 'Name the CART-5 threshold and make it inclusive', rootCause: 'Magic number 50 with an exclusive comparison; the spec rule is inclusive. Naming it prevents the same mistake elsewhere.', confidence: 0.9,
      edits: [
        { file: 'src/cart.js', find: 'export function totals(cart, discountRate) {', replace: 'const FREE_SHIPPING_MIN = 50; // CART-5: free at "$50.00 or more"\nconst SHIPPING_FEE = 5;\n\nexport function totals(cart, discountRate) {' },
        { file: 'src/cart.js', find: 'afterDiscount > 50 ? 0 : 5', replace: 'afterDiscount >= FREE_SHIPPING_MIN ? 0 : SHIPPING_FEE' },
      ], lesson: { ...SHIP_LESSON } },
    defensive: { summary: 'Align the test with current shipping behaviour', rootCause: 'Test expectation seems too strict.', confidence: 0.4,
      edits: [{ file: 'qa/tests/generated/cart/cart.spec.ts', find: "await expect(page.getByTestId('shipping')).toHaveText('$0.00');", replace: "await expect(page.getByTestId('shipping')).toHaveText('$5.00');" }] },
  },
  discount: {
    surgeon: { summary: 'Compare the discount code case-insensitively', rootCause: 'applyDiscount() compared the raw input with "SAVE10", so " save10 " was rejected; CART-3 requires case-insensitive, trimmed codes.', confidence: 0.85,
      edits: [{ file: 'src/cart.js', find: "if (code === 'SAVE10')", replace: "if (code.trim().toUpperCase() === 'SAVE10')" }], lesson: CASE_LESSON },
    'root-cause': { summary: 'Normalise the code (trim, upper-case, null-safe) before matching', rootCause: 'User input was never normalised. Normalising once at the entry point fixes case and whitespace and avoids a crash on null/undefined input.', confidence: 0.9,
      edits: [{ file: 'src/cart.js', find: "export function applyDiscount(code) {\n  if (code === 'SAVE10')", replace: "export function applyDiscount(code) {\n  const normalised = String(code ?? '').trim().toUpperCase(); // CART-3\n  if (normalised === 'SAVE10')" }], lesson: CASE_LESSON },
    defensive: { summary: 'Lower-case the code before comparing', rootCause: 'Case mismatch.', confidence: 0.6,
      edits: [{ file: 'src/cart.js', find: "if (code === 'SAVE10')", replace: "if (code.toLowerCase() === 'SAVE10')" }], lesson: CASE_LESSON },
  },
  label: {
    surgeon: { summary: 'Use the spec-defined button label "Apply"', rootCause: 'The test looked for a button named "Apply coupon"; CART-4 defines the label as "Apply". The app is correct.', confidence: 0.95,
      edits: [{ file: 'qa/tests/manual/discount-ui.spec.ts', find: "getByRole('button', { name: 'Apply coupon' })", replace: "getByRole('button', { name: 'Apply', exact: true })" }], lesson: LABEL_LESSON },
    'root-cause': { summary: 'Fix stale locator and document the spec rule', rootCause: 'Stale locator from an older UI; the spec (CART-4) is authoritative.', confidence: 0.9,
      edits: [{ file: 'qa/tests/manual/discount-ui.spec.ts', find: "  await page.getByRole('button', { name: 'Apply coupon' }).click();", replace: "  // CART-4: the button is labelled \"Apply\"\n  await page.getByRole('button', { name: 'Apply', exact: true }).click();" }], lesson: LABEL_LESSON },
    defensive: { summary: 'Quarantine the brittle test', rootCause: 'Locator is brittle.', confidence: 0.5,
      edits: [{ file: 'qa/tests/manual/discount-ui.spec.ts', find: "test('[CART-4] invalid code", replace: "test.skip('[CART-4] invalid code" }] },
  },
};

const caseOf = (testId = '') => testId.includes('manual') ? 'label' : testId.includes('CART-5') ? 'shipping' : 'discount';

const JUDGE = {
  shipping: { surgeon: [9, 10, 7, 9, 'Correct one-character fix; leaves the magic number.'], 'root-cause': [9, 7, 9, 9, 'Correct and self-documenting; slightly larger diff.'] },
  discount: { surgeon: [8, 10, 7, 6, 'Fixes the case but throws if code is null/undefined.'], 'root-cause': [10, 8, 9, 9, 'Handles case, spaces and null input; clear.'] },
  label: { surgeon: [10, 10, 8, 10, 'Exactly the stale locator, nothing else.'], 'root-cause': [10, 9, 9, 10, 'Same fix plus a spec reference comment.'] },
};

export default async function mock(req) {
  const m = req.meta ?? {};
  switch (req.role) {
    case 'planner':
      return { tests: [{ file: 'cart.spec.ts', content: CART_SPEC, covers: ['CART-1', 'CART-2', 'CART-3', 'CART-4', 'CART-5', 'CART-6'] }], gaps: [] };
    case 'triage': {
      const c = caseOf(m.testId);
      if (c === 'label') return { classification: 'test_bug', confidence: 0.93, explanation: 'The app renders a button named "Apply"; the test looks for "Apply coupon". The spec defines the label as "Apply", so the test is wrong.', specEvidence: 'CART-4 … The discount field\'s button is labelled "Apply".' };
      if (c === 'shipping') return { classification: 'app_bug', confidence: 0.95, explanation: 'At a $50.00 subtotal the app charges $5.00 shipping; the spec says free shipping at $50.00 or more.', specEvidence: 'CART-5 Shipping is free when the subtotal after discount is $50.00 or more' };
      return { classification: 'app_bug', confidence: 0.94, explanation: '" save10 " is rejected as invalid; the spec says codes are case-insensitive with spaces ignored.', specEvidence: 'CART-3 Codes are case-insensitive and surrounding spaces are ignored' };
    }
    case 'fixer':
      return FIXES[caseOf(m.testId)][m.strategy];
    case 'judge': {
      const table = JUDGE[caseOf(req.prompt.match(/FAILURE: (.*)/)?.[1])];
      const scores = {};
      for (const [label, agent] of Object.entries(m.agents)) {
        const [c, mi, mt, r, notes] = table[agent] ?? [5, 5, 5, 5, 'n/a'];
        scores[label] = { correctness: c, minimality: mi, maintainability: mt, risk: r, notes };
      }
      return { scores, winner: Object.keys(scores)[0] };
    }
  }
  throw new Error('unknown role ' + req.role);
}
