import type { OpenNextConfig } from '@opennextjs/aws/types/open-next'

const config: OpenNextConfig = {
  // Enables Lambda response streaming (SST wires the Function URL to
  // invokeMode=RESPONSE_STREAM off this). Without it, OpenNext buffers the
  // whole SSR response server-side, so a route's loading.tsx Suspense
  // fallback (e.g. app/challenges/loading.tsx) can never flush early — the
  // browser sees nothing until the entire page, including all data fetches,
  // is done.
  default: {
    override: {
      wrapper: "aws-lambda-streaming",
    },
  },
  // The image optimizer runs sharp. OpenNext's DEFAULT install (sharp@0.32.6)
  // is broken for cross-builds from a Mac: 0.32.x uses prebuild-install, which
  // reads `npm_config_platform`, but OpenNext only passes `--os` — so it always
  // fetches the *host* (darwin) binary, which can't load on the Lambda and
  // makes Next silently serve the un-optimized source. sharp 0.33+ ships
  // `@img/sharp-*` optional packages that npm filters by `--os/--arch/--libc`,
  // so this pin actually produces a linux-arm64 binary. Platform must match
  // spa-lambdas.ts (NODEJS_22_X + ARM_64).
  //
  // `arch` must stay arm64 even on an x64 CI runner: since @opennextjs/aws 4.1
  // the installer turns it into npm's `--cpu` flag (4.0.x emitted `--arch`,
  // which npm ignores, and silently installed the host's binary — x64 on
  // GitHub Actions — into the arm64 Lambda). `nodeVersion` is no longer read.
  imageOptimization: {
    install: {
      packages: ['sharp@0.33.5'],
      arch: 'arm64',
      os: 'linux',
      libc: 'glibc',
    },
  },
}

export default config
