/** A persistent local exclusion lock. A crash leaves it for operator review. */
'use strict';

const { mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const acquireRunLock = (root) => {
  const directory = path.join(root, 'tmp/issue-101/postgres-campaign.lock');
  const token = randomBytes(16).toString('hex');
  mkdirSync(path.dirname(directory), { recursive: true });
  try {
    mkdirSync(directory);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error(
        `Campaign lock exists at ${directory}; inspect any running Jest process and scratch state before manual removal.`
      );
    throw error;
  }
  try {
    writeFileSync(
      path.join(directory, 'owner.json'),
      JSON.stringify({ pid: process.pid, token }),
      { flag: 'wx' }
    );
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    release() {
      const owner = JSON.parse(
        readFileSync(path.join(directory, 'owner.json'), 'utf8')
      );
      if (owner.token !== token)
        throw Error('Campaign lock ownership changed.');
      rmSync(directory, { recursive: true });
    },
  };
};

module.exports = { acquireRunLock };
