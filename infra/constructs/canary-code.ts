import * as path from 'path';
import { AssetHashType, DockerImage } from 'aws-cdk-lib';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';
import { buildSync } from 'esbuild';

/**
 * The Playwright runtime the canaries run on. `@aws/synthetics-playwright` in package.json must
 * match it (dependabot ignores that package): bump the two together.
 */
export const CANARY_RUNTIME = synthetics.Runtime.SYNTHETICS_NODEJS_PLAYWRIGHT_6_0;

/** What the syn-nodejs-playwright runtime provides: bundling them would ship a second copy. */
const RUNTIME_MODULES = ['@aws/synthetics-playwright', 'playwright', 'playwright-core'];

/**
 * A TypeScript canary under `infra/canaries/<name>/`, bundled by esbuild into one ES module,
 * `index.mjs`, at the asset root (handler `index.handler`). Tests and types stay out of the bundle.
 *
 * esbuild is already an infra devDependency, so bundling is local and takes milliseconds; the
 * Docker image is only the required fallback and is never pulled. The hash is the bundle's, so a
 * change to a test file alone does not redeploy the canary.
 */
export function canaryCode(name: string): synthetics.Code {
  const sourceDir = path.join(__dirname, '..', 'canaries', name);
  return synthetics.Code.fromAsset(sourceDir, {
    assetHashType: AssetHashType.OUTPUT,
    bundling: {
      image: DockerImage.fromRegistry('public.ecr.aws/docker/library/node:22'),
      local: {
        tryBundle(outputDir: string): boolean {
          buildSync({
            entryPoints: [path.join(sourceDir, 'index.ts')],
            outfile: path.join(outputDir, 'index.mjs'),
            bundle: true,
            platform: 'node',
            target: 'node22',
            format: 'esm',
            external: RUNTIME_MODULES,
            logLevel: 'warning',
          });
          return true;
        },
      },
    },
  });
}
