# Security policy

## Reporting a vulnerability

**Do not open a public issue.** Report it privately through GitHub:
[Report a vulnerability](https://github.com/axium-lab/helix/security/advisories/new).

Please include the affected version, a description of the problem and, if you can,
the steps or code to reproduce it. We will acknowledge the report, keep you
informed while we work on a fix, and credit you in the advisory unless you would
rather stay anonymous.

## Supported versions

Only the latest released minor version receives security fixes.

| Version | Supported |
|---|---|
| 0.4.x | yes |
| < 0.4 | no |

## Scope

Helix handles provider credentials on behalf of its users, so the areas we care
most about are:

- credentials leaking into logs, errors, `metadata.raw` or forwarded requests;
- client credentials that a transport should strip being forwarded upstream;
- requests reaching a host other than the one configured.

Vulnerabilities in the providers' own APIs are out of scope; report those to the
provider.
