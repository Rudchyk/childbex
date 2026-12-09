# Issue #83 — bounded protected DICOM URL loading

## Evidence (sanitized)

On 4 December 2026, a 361-image series reproduced the intermittent partial
load. Origin access logs recorded 361 HTTP 200 responses (~231 MB), while the
browser using HTTP/2 reported 180 transport errors after receiving headers
with HTTP 200 and the expected content length. Failed responses delivered
only headers or part of the expected body; sampled failures ended at about
90 seconds. A separate Chrome profile with HTTP/2 and QUIC disabled loaded
the series successfully over HTTP/1.1 (~231 MB, ~54 seconds).

This supports a transport/concurrency hypothesis, not a confirmed Cloudflare
internal cause or timeout. The browser profile and test conditions differed.
The observed RUM ping returned 204; no causal connection has been established.
No Nginx rate-limit rejection or application exception was found in the
examined incident logs.

DWV 0.35.1's URL loader submits the entire URL list by default. Its native
`batchSize` starts a bounded number of XHRs, then submits the next on
loadend. Protected Series review now passes 8 in a single `loadURLs` call.
Authorization, URL ordering, volume identity, cleanup, local import, and the
existing completion guard are unchanged. This is a mitigation; there is no
automatic retry or infrastructure change.

## Repeatable local browser smoke

Requires Node 22+, Chrome, dependencies, and the application production build.
The harness uses the existing #80 local static/mock API server and generated
256×256 CT DICOM (361 unique instances, no patient data). It does not contact
production. The browser instrument counts submitted XHRs until loadend,
including those queued by the browser, so the bound is not merely an
HTTP/1.1 connection-pool effect.

From the repository root:

```sh
npm run gui:build
mkdir -p /tmp/childbex-83/dicom
node docs/issue-80/verify/serve.mjs dist/apps/gui 4383 /tmp/childbex-83/dicom
```

In another terminal:

```sh
CHROME=/path/to/chrome node docs/issue-83/verify/series-load.mjs \
  http://localhost:4383 /tmp/childbex-83
```

The smoke asserts that each run submits exactly 361 distinct requests,
never exceeds eight in flight, and settles all requests. Success enables
Complete review; a synthetic 503 leaves it disabled and shows an error;
a new load without the injected failure recovers. The server and browser
are entirely local, using fake authentication.

This is not the full #83 acceptance matrix: local HTTP/1.1, smaller synthetic
files, and a 503 are not the production HTTP/2 partial-body failure.
Repeated realistic cold/warm HTTP/2 validation, partial-body/connection fault
injection and separate RUM/privacy audit remain open. No real patient data,
URLs, tokens, or production changes are needed for the local smoke.

## Token lifetime follow-up

Owner measured the issued access-token lifetime in the authenticated application:
300 seconds (290 seconds remaining at inspection). The private series header
provider now asks the existing Keycloak refresh helper for 240 seconds of
remaining validity before creating the DWV URL loader. Other API calls and
uploads retain the 30-second default. No realm/client setting changes.

This is a best-effort reserve for the measured deployment, not a guarantee for
arbitrarily slow series, a shorter issued lifetime, or refresh failures. DWV
still captures one header per series; an expired or rejected token must leave
the load incomplete, not allow completion. The native loader is not patched.

The smoke also exercises an opt-in synthetic expiry check on file requests:
one real second represents ten token seconds, the initial token has 90
simulated seconds remaining, and the slow 361-file load outlasts that initial
token. A successful refresh issues a simulated 300-second token; all files
must load. A rejected refresh leaves the old token to expire mid-load; at least
one but not all files must fail and Complete review must stay disabled. This
does not contact Keycloak or production, and does not simulate real SSO
revocation or HTTP/2 transport. Keep the production acceptance gate open.

Local verification (2026-12-09, Node 24.22.3, Chromium 158):
361 unique requests in each scenario, max eight in flight, no pending
requests after settlement. Cold and recovery: 361/361; injected 503:
one failure and completion disabled. Accelerated expiry with refresh:
361/361; refresh unavailable: 102 rejected files and completion disabled.
GUI Jest: 1307/1307 (46 suites); lint (0 errors, 97 warnings),
typecheck and production build passed.
