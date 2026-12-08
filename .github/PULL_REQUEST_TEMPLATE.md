<!-- Thank you for contributing to Chainlake Console. -->

## What changed

-

## Verification

- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run lint:tokens` (counts did not grow)
- [ ] `npm run test:unit`
- [ ] `npx playwright test e2e/p0-core.spec.ts` (if user flows changed)

## Risk checklist

- [ ] No secrets, tokens, credentials, or real user data added
- [ ] User-visible copy exists in both `en` and `zh` locales
- [ ] No new hardcoded colors/spacing/font-sizes or UI libraries
- [ ] Destructive actions use `ConfirmDeleteDialog` (not `window.confirm`)
