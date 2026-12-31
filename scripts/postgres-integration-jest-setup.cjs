/** Jest setup entry: install the canonical guard before loading suite code. */
'use strict';

require('./postgres-integration-jest-guard.cjs').installCanonicalJestGuard();
