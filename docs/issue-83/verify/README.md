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
