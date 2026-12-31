/**
 * Issue #81 Phase 81.4a: loaded with `node -r` into the backend processes of
 * scripts/issue81-e2e-stack.js (the production bundles main.js and migrate.js,
 * unmodified). It only redirects and restricts connections:
 *
 * - the #81 connection guard: PostgreSQL only as childbex_81_tester in
 *   childbex_81_disposable on 127.0.0.1:5432, every other connection local;
 * - the sign-in host, which the GUI bundle fixes, is the stack's own Keycloak
 *   container on 127.0.0.1. The real host is never resolved or contacted;
 * - every database connection works in the stack's scratch schema only.
 *
 * Refuses to load outside the stack.
 */
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const guard = require('./issue81-postgres-guard');
const scratch = require('./issue81-scratch-target');

const {
  CHILDBEX_81_E2E_SCHEMA: schema,
  CHILDBEX_81_E2E_SIGN_IN_PORT: signInPort,
  CHILDBEX_81_E2E_PROCESS: suite,
} = process.env;
const problems = scratch.checkEnvironment(process.env);
if (!scratch.SCRATCH.test(schema ?? '')) problems.push('No scratch schema.');
if (!/^\d+$/.test(signInPort ?? '')) problems.push('No local sign-in port.');
if (problems.length) throw new Error(`Issue #81 e2e preload refused: ${problems.join(' ')}`);

const SIGN_IN_HOST = 'auth.childbex.com';

guard.installConnectionGuard({ pg: require('pg'), net, fs, log: process.env.CHILDBEX_81_GUARD_LOG, suite });

// Outside the guard, so the guard checks the rewritten (local) target.
const guarded = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === 'object' && first.host === SIGN_IN_HOST) {
    first.host = guard.HOST;
    first.port = Number(signInPort);
  }
  return guarded.apply(this, args);
};

require('sequelize').Sequelize.addHook('afterInit', (sequelize) => scratch.pin(sequelize, schema));
