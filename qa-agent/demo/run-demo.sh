#!/usr/bin/env bash
# End-to-end offline demo of the QA agent against a small shop app with 3 planted defects:
#   CART-3 discount code is case-sensitive (app bug)
#   CART-5 free shipping excludes exactly $50.00 (app bug)
#   a hand-written test uses a stale button label (test bug)
# Uses QA_LLM=scripted (canned agent answers) so it runs without an API key.
# Everything else — browser tests, sandboxes, policy, scoring, approvals, git, audit — is real.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
AGENT="$HERE/.."
WORK="${1:-/tmp/qa-demo-shop}"
QA="$AGENT/node_modules/.bin/tsx $AGENT/src/cli.ts"
export QA_LLM=scripted
export QA_DEBUG_PROMPTS="$WORK/.qa-agent/prompts"
command -v google-chrome >/dev/null && export QA_BROWSER_CHANNEL="${QA_BROWSER_CHANNEL:-chrome}"
h() { printf '\n\033[1m━━ %s\033[0m\n' "$*"; }

rm -rf "$WORK" && cp -r "$HERE/shop" "$WORK" && cd "$WORK"
git init -q && git config core.autocrlf false && printf '.qa-agent/\ntest-results/\nnode_modules\n' > .gitignore
git add -A && git -c user.name=dev -c user.email=dev@example.com commit -qm "demo shop"

h "1. Generate Playwright tests from the functionality spec";  $QA plan
git add qa/tests && git -c user.name=dev -c user.email=dev@example.com commit -qm "generated tests"
h "2. Run the suite";                                          $QA run || true
h "3. Agent vs agent: 3 competing fixers per failure";         $QA fix --arena
h "4. Proposals (nothing in the code has changed)";            $QA proposals
SHIP=$($QA proposals | grep 'CART-5' | awk '{print $1}')
DISC=$($QA proposals | grep 'CART-3' | awk '{print $1}')
LAB=$($QA proposals  | grep 'manual' | awk '{print $1}')

h "5. Guardrails: each of these must be refused"
$QA deploy  "$SHIP" --by alice                || true
$QA approve "$SHIP" --by qa-agent             || true
$QA approve "$SHIP" --by alice --candidate C  || true

h "6. Human decisions"
$QA approve "$SHIP" --by alice --comment "minimal and correct"
$QA approve "$DISC" --by alice
$QA reject  "$LAB"  --by bob --reason "when fixing a stale locator, reference the spec rule (e.g. CART-4) in a comment so reviewers can trace it"

h "7. Deploy approved fixes (branch → re-test → commit → deploy command)"
$QA deploy "$SHIP" --by alice
$QA deploy "$DISC" --by alice
git log --all --format='%h %s' | head -4

h "8. Simulate PR merges and re-run";  git merge -q --no-edit "qa-agent/fix-$SHIP" "qa-agent/fix-$DISC"; $QA run || true

h "9. Learning: retry the rejected test — strategy choice and guardrail come from memory"
$QA fix --test manual
grep -l "Reviewer feedback on a rejected fix: when fixing a stale locator" "$QA_DEBUG_PROMPTS"/fixer-* >/dev/null && echo "✔ reviewer guardrail was injected into the fixer prompt"
NEW=$($QA proposals | grep manual | grep pending | awk '{print $1}')
$QA approve "$NEW" --by bob && $QA deploy "$NEW" --by bob && git merge -q --no-edit "qa-agent/fix-$NEW"
$QA run || true

h "10. What the agent learned";  $QA skills
h "11. Audit trail";             $QA audit --verify
$QA report
echo; echo "Open $WORK/.qa-agent/report.html for the arena comparison dashboard."
