/** Unit tests cover the platform-free core (src/core). */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/__tests__'],
  transformIgnorePatterns: ['/node_modules/(?!@noble)'],
  transform: { '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: { rootDir: '.', allowJs: true, esModuleInterop: true, module: 'commonjs', target: 'es2020', strict: true, isolatedModules: true } }] },
};
