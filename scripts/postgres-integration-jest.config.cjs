/** Direct Jest entry for the guarded PostgreSQL gate when Nx cannot build its project graph. */
const { readFileSync } = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const swc = JSON.parse(
  readFileSync(path.join(rootDir, 'apps/be/.spec.swcrc'), 'utf8')
);
swc.swcrc = false;
// Jest executes CommonJS, and slug ships ESM only. Keep the backend's SWC
// parser, decorators and target while compiling that one dependency too.
swc.module = { type: 'commonjs' };

module.exports = {
  rootDir,
  testEnvironment: 'node',
  transform: { '^.+\\.[jt]sx?$': ['@swc/jest', swc] },
  transformIgnorePatterns: ['/node_modules/(?!slug/)'],
  moduleNameMapper: {
    '^@libs/helpers$': '<rootDir>/libs/helpers/src/index.ts',
    '^@libs/constants$': '<rootDir>/libs/constants/src/index.ts',
    '^@libs/schemas$': '<rootDir>/libs/schemas/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  testRegex: '.*\\.integration\\.spec\\.ts$',
};
