## Summary
<!-- Briefly describe what changed and why. -->

## Changes
* ...

## Verification
- [ ] `npm run build`
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] Updated relevant docs / `.env.example` (if applicable)

## Security & Invariants Checklist
- [ ] Preserves deterministic Protocol Keeper rules (blind sealing, `brief_revision`, `Quorate` merge checks, spend caps)
- [ ] Preserves strict workspace isolation and zero silent paid spillover
- [ ] Contains no secrets, personal emails, or private production resource IDs
