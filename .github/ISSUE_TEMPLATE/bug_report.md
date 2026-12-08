---
name: Bug report
description: Report a reproducible problem
labels: [bug]
body:
  - type: input
    id: version
    attributes:
      label: Version / commit
      description: Commit SHA you tested against (and browser + OS).
      placeholder: "abc1234, Chrome 126 on macOS"
    validations:
      required: true
  - type: textarea
    id: repro
    attributes:
      label: Steps to reproduce
      description: Minimal steps, expected vs actual behavior.
    validations:
      required: true
  - type: textarea
    id: evidence
    attributes:
      label: Evidence
      description: Screenshots, console errors, or trace excerpts. Redact tokens, cookies, and personal data.
  - type: checkboxes
    id: checklist
    attributes:
      label: Checklist
      options:
        - label: I searched existing issues first
        - label: No secrets, tokens, or personal data are included above
