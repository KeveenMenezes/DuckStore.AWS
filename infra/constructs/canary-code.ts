import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';
import { buildSync } from 'esbuild';

/**
 * The Playwright runtime the canaries run on. aws-cdk-lib has no constant past
 * SYNTHETICS_NODEJS_PLAYWRIGHT_6_0 yet, so it is named here; switch to the constant once one exists.
 * `@aws/synthetics-playwright` in package.json follows it (dependabot ignores that package): bump
 * the two together. AWS has published the types only up to 7.0.0, behind this runtime; its release
 * notes from 6.0 to 9.0 change browsers and dependencies, not the API the canaries use.
 */
export const CANARY_RUNTIME = new synthetics.Runtime('syn-nodejs-playwright-9.1', synthetics.RuntimeFamily.NODEJS);

/** What the syn-nodejs-playwright runtime provides: bundling them would ship a second copy. */
const RUNTIME_MODULES = ['@aws/synthetics-playwright', 'playwright', 'playwright-core'];

/**
 * A TypeScript canary under `infra/canaries/<name>/`, bundled by esbuild into one ES module,
 * `index.mjs`, at the asset root (handler `index.handler`). Tests and types stay out of the bundle.
 *
 * The bundle is built here, at synth, and the asset is the built directory — not a CDK `bundling`
 * option. CDK skips asset bundling for every stack outside `cdk deploy -e <stack>`, and a skipped
 * asset keeps its absolute source path, which `aws-synthetics` then validates as
 * `cdk.out/<absolute path>` and fails with ENOENT: every per-service deploy workflow broke on
 * MonitoringStack's canary even though none of them deploys it. esbuild is an infra devDependency
 * and takes milliseconds, so building on every synth costs nothing. The asset hash is the bundle's
 * (the directory holds only `index.mjs`), so a change to a test file alone does not redeploy.
 */
export function canaryCode(name: string): synthetics.Code {
  const sourceDir = path.join(__dirname, '..', 'canaries', name);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `duckstore-canary-${name}-`));
  buildSync({
    entryPoints: [path.join(sourceDir, 'index.ts')],
    outfile: path.join(outDir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: RUNTIME_MODULES,
    logLevel: 'warning',
  });
  return synthetics.Code.fromAsset(outDir);
}
