const test = require('node:test');

const {
  checkPackageContract,
  checkBuilderContract,
  checkAssetContract,
  checkBootstrapContract,
  checkFirstLaunchServerContract,
  checkPackagedSmokeContract
} = require('../scripts/toc-delivery-preflight');

test('TOC delivery preflight validates packaging and first-launch contracts', async () => {
  checkPackageContract();
  checkBuilderContract();
  checkAssetContract();
  checkBootstrapContract();
  checkPackagedSmokeContract();
  await checkFirstLaunchServerContract();
});
