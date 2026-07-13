# BOSS CLI runtime contract

This document records structured fields and failure reasons consumed across `scripts/boss-cli.js`, `BossCliRunner`, and loop services. They are API contracts rather than diagnostic-only strings.

## `attachment-state`

When an attachment entry is available, the command returns its origin in `source`:

- `message_card`: the attachment button came from a loaded historical message card (`.message-card-wrap .card-btn`). This remains the preferred source.
- `profile_attachment`: no actionable message-card entry was mounted, so the command selected the profile/header attachment entry (`.resume-btn-file`).

Both sources open the same attachment preview flow. Consumers must accept either value and must not assume that historical message cards are already mounted.

## `dismiss-overlays`

The command only clicks explicitly whitelisted non-business overlays. When it sees a visible dialog that is neither protected nor whitelisted, it does not click and fails with a sanitized structural fingerprint. An unknown blocker means the page is not safe for further automation, so `ok` is `false` and every loop that only checks `ok` stops instead of continuing blind:

```json
{
  "ok": false,
  "reason": "boss_blocking_overlay_unknown",
  "dismissedCount": 0,
  "unknownOverlay": {
    "reason": "unrecognized_visible_dialog",
    "root": {},
    "tree": {},
    "closeCandidates": [],
    "images": []
  }
}
```

The fingerprint contains bounded tag/id/class/role geometry, generic text markers, close-control candidates, and image URLs with query strings stripped and digit runs redacted. Non-structural attribute values are stored only as stable hashes. It never includes `innerHTML`, form values, raw visible text, phone numbers, or candidate names. The sourcing loop records it as `boss_overlay_unrecognized` and soft-stops before further browser actions; the followup and reconcile loops persist it in their overlay-stop events and fail the run.

Detection combines known dialog roots with visible top-right close-control geometry, so a new fixed-position wrapper can still be reported. The probe scans all visible candidates before returning a click target; any unknown dialog wins over simultaneously visible whitelisted overlays.

Known login, safety-verification, consent, quota, and other business dialogs are excluded from this unknown-overlay contract and remain owned by their dedicated probes. The one exception is the exact `hunter-recall-user-dialog` marketing shell: its copy routinely contains confirmed marketing words (开通/会员/牛人权益/账号权益), so the class match wins over those words and it stays dismissible. Hard risk and protected business text — login, verification codes, authorization, resume-attachment consent, quota, purchase, and recharge — always protects a dialog, even inside that shell.

A whitelisted dialog target also carries the same sanitized fingerprint internally. If a trusted click is dispatched but the dialog remains visible, the command returns it instead of losing the evidence in an exception:

```json
{
  "ok": false,
  "reason": "boss_dismiss_blocking_overlay_unverified",
  "overlayDiagnostic": {}
}
```

The sourcing loop persists `overlayDiagnostic` in its failure run event before soft-stopping.

## `recommend-close-popup`

A close target is actionable only when it is connected to the current document, inside the viewport, and hit by `elementFromPoint` at its click coordinate.

If the target still fails that hit-test after the command re-probes it, the command returns:

```json
{
  "closed": false,
  "reason": "boss_recommend_popup_close_target_unhittable"
}
```

The sourcing loop must not click that coordinate or keep sending ESC. After an already-confirmed greet, it navigates back to the bound job's recommendation page, rebuilds the run state, and continues in the same run. It soft-stops only if that recovery fails.

The close command always verifies whether the detail is already closed after a target probe, even when no click was dispatched. This prevents ESC from leaking onto the normal recommendation page when the popup disappears during an asynchronous redraw.
