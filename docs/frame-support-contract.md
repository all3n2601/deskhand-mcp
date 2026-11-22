# Scoped frame support contract

Phase 3 design, November 11, 2026. Implement only after the form inspection/fill contract is settled. Existing top-level operations remain the default. This document does not make frame support available.

## Initial supported scope

Inspect same-origin iframe documents explicitly; do not silently traverse every frame or include unrelated embedded fields. List frame handles bound to the parent document generation, the actual frame element and child document identity. Include accessible frame title, origin/path, supported status and reason. Cross-origin, closed-shadow, detached, loading or opaque-origin documents are explicit unsupported states until a tested protocol route is added. Never use coordinates to bypass these limits.

Pass an observed frame handle into form snapshot/fill. Revalidate exact parent URL/generation, unique frame element, child document object and child URL before inspection and every mutation. Apply session/tab ownership and committed site policy to the parent and child. Refuse pending navigation, source replacement, child document navigation or changed origin before mutation. Return partial/uncertain outcomes after any delivered field change; do not replay the whole batch.

A frame-scoped form snapshot must return a frame-bound snapshot identity. A top-level token cannot address a child frame, and one frame's references cannot address its sibling. Secure values remain omitted. File upload remains explicitly unsupported in frames until the same captured-node/metadata guarantees are implemented there; form support alone does not enable attachment.

## Acceptance

- Parent and same-origin child have identical labels; only the selected document changes.
- Two same-origin siblings have identical fields; references cannot cross siblings.
- Replace iframe element or navigate child after snapshot: fill is refused before changes.
- Cross-origin/opaque frame: explicit unsupported, no coordinate action or leaked values.
- Parent or child policy denial: no read/mutation of denied content.
- Wrong session/tab, stale parent generation or top-level snapshot token: refused.
- Frame password/code/file/submit controls are refused by ordinary fill.
- Parent fields and submit count remain unchanged after child fill.

Protocol-backed cross-origin/OOPIF support is a later expansion requiring debugger target/session binding, context lifecycle and origin-policy tests. Do not advertise it based on same-origin fixture success.
