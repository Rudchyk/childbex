export default {
  displayName: 'gui',
  preset: '../../jest.preset.js',
  transform: {
    // Either separator: Jest matches these keys against native paths (Windows).
    'node_modules[/\\\\]keycloak-js[/\\\\]lib[/\\\\]keycloak\\.js$': [
      '@swc/jest',
      { jsc: { target: 'es2022' }, module: { type: 'commonjs' } },
    ],
    '^(?!.*\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
    '^.+\\.[tj]sx?$': ['babel-jest', { presets: ['@nx/react/babel'] }],
  },
  transformIgnorePatterns: ['/node_modules/(?!keycloak-js/)'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
  coverageDirectory: 'test-output/jest/coverage',
};
