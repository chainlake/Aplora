# Security Policy

## Supported versions

Only the latest `main` branch is supported with security updates. There is no LTS release line yet.

## Reporting a vulnerability

**Do not open a public issue for security reports.** Use GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing/privately-reporting-a-security-vulnerability)
on this repository instead.

Please include:

- A description of the vulnerability and its impact
- Steps to reproduce (or a proof of concept)
- The commit SHA you tested against

We aim to acknowledge reports within 5 business days. Once a fix is ready,
we will coordinate disclosure with you before publishing details.

## Scope notes specific to this project

- This repository is a **static SPA**: it must never contain PATs, AI
  provider keys, database credentials, management tokens, or real user
  credentials — in code, fixtures, docs, or build variables. If you spot
  any, treat it as a security issue and report it as above.
- Production configuration is resolved at runtime (same-origin `/api`,
  `/api/public/auth-config`); nothing sensitive is compiled into the bundle.
- The Gateway backend that serves `/api` lives in a separate repository
  with its own disclosure process; reports about the hosted Chainlake
  service itself belong to the service operator, not this repo.
