---
tags:
  - status/accepted
  - domain/cross-cutting
---

# ADR-0053: Migrate Every .NET Project to .NET 11 Now, Not at .NET 12 LTS

## Status
**Accepted** — December 2026

Amends [ADR-0042](./0042-lambda-native-aot-zip-provided-al2023.md) §5 (the bundling container is now
`mcr.microsoft.com/dotnet/sdk:11.0`). Nothing else in ADR-0042 changes: the Lambdas stay Native AOT ZIPs
on `provided.al2023`, arm64.

---

## Context

Every project targeted `net10.0`, the LTS released in November 2025 and supported until November 2028.
.NET 11 shipped in November 2026 as an STS release; .NET 12, the next LTS, ships in November 2027. The
question came up in #222, which kept the dependency updates inside the current major, and is tracked by
#223.

The choice was between migrating now and waiting for .NET 12. The facts that decide it:

- **Support does not shrink.** STS releases have had 24 months of support since .NET 9, so .NET 11 ends in
  November 2028 — the same month as .NET 10. Migrating gives up no support window; it only adds a
  migration (11 → 12) that waiting would have folded into one (10 → 12).
- **AWS has no managed `dotnet11` Lambda runtime, and none is expected**: Lambda offers managed .NET
  runtimes only for LTS releases (`dotnet8`, and `dotnet10` since January 2026). DuckStore does not need
  one: since ADR-0042 every `*.Function` ships its runtime inside a self-contained Native AOT `bootstrap`
  on `provided.al2023`. The managed runtime list never enters the deploy path.
- **Package compatibility was unknown.** Native AOT is the fragile part: a library that reflects at run
  time builds cleanly and fails on invocation (ADR-0042, Negative / Costs). The packages at risk were
  `Amazon.Lambda.Annotations`/`RuntimeSupport`, `Mediator.SourceGenerator`, OpenTelemetry and Aspire.
- **The build already had warnings on `net10.0`**: 19 (NU1902/NU1903/NU1904 for Aspire 13.4.6, its
  transitive `MessagePack` and `Microsoft.Extensions.Validation` 10.0.3, plus one CS8604 in a test).

A spike settled the compatibility question before anything else moved: `Catalog.Function` alone on
`net11.0`, with its tests and a real AOT publish in the arm64 `sdk:11.0` container. It came out with zero
IL2xxx/IL3xxx warnings and green tests, which was the agreed condition for migrating everything.

---

## Decision

**Every .NET project targets `net11.0`.** The packages that track the runtime's major move with it; the
rest stay where Dependabot keeps them.

### 1. Target framework

All 43 `.csproj` files declare `<TargetFramework>net11.0</TargetFramework>`. There is still no
`Directory.Build.props`, so a new project MUST copy the value explicitly.

### 2. Packages that follow the major

| Package | Before | After |
|---|---|---|
| `Microsoft.Extensions.*` (Configuration, DependencyInjection, Hosting, Logging, Options) | 10.0.8–10.0.12 | 11.0.1 |
| `Microsoft.Extensions.Http.Resilience`, `Microsoft.Extensions.ServiceDiscovery` | 10.3.0 | 11.1.0 |
| `Microsoft.AspNetCore.*` (Blazor WebAssembly, Mvc.Testing, TestHost) | 10.0.3–10.0.12 | 11.0.1 |
| `Serilog.AspNetCore` | 10.0.0 | 11.0.1 |
| `Aspire.AppHost.Sdk`, `Aspire.Hosting.Testing` | 13.4.6 / 13.1.2 | 13.6.5 |

Aspire is versioned apart from .NET, and 13.x supports `net11.0`. It moves only within 13.x, to the first
release that clears the advisories the old build reported against it
([GHSA-f7vh-h5g3-7jrh](https://github.com/advisories/GHSA-f7vh-h5g3-7jrh), high, on `Aspire.Hosting`;
[GHSA-4g86-54fm-h9h8](https://github.com/advisories/GHSA-4g86-54fm-h9h8), critical, on the dashboard SDK), and
with it the transitive `MessagePack` 2.5.302
([GHSA-qhrr-8q5h-9q3h](https://github.com/advisories/GHSA-qhrr-8q5h-9q3h)). Aspire 17 is a separate decision.
`Microsoft.Extensions.Validation` 10.0.3
([GHSA-rqwp-67g9-2w53](https://github.com/advisories/GHSA-rqwp-67g9-2w53)) goes away with the 11.0.x framework
packages.

Everything else — Amazon.Lambda.*, AWSSDK.*, Mediator, OpenTelemetry, xunit, Moq — is unchanged: it
already works on `net11.0`.

### 3. References the framework now provides are removed, not suppressed

On `net11.0` the SDK prunes `Microsoft.Extensions.Configuration.Abstractions`,
`DependencyInjection.Abstractions`, `Logging.Abstractions` and `Options` from the package graph and
reports **NU1510** for an explicit reference. Those references were removed from
`BuildingBlocks.Messaging` and `BuildingBlocks.UnitTests`. A new project MUST NOT add them back.

### 4. Build, CI and CDK move together

| Place | Value |
|---|---|
| `infra/constructs/dotnet-lambda-code.ts` `SDK_IMAGE` | `mcr.microsoft.com/dotnet/sdk:11.0` |
| `actions/setup-dotnet` in every workflow | `dotnet-version: '11.0.x'` |
| `infra/stacks/management-stack.ts` Blazor publish path | `bin/Release/net11.0/publish/wwwroot` |

The SDK image, the workflows and the TFM MUST change in the same commit. An `sdk:10.0` container cannot
build a `net11.0` project, and `cdk deploy` would fail at bundling.

### 5. Warnings the new toolchain adds

- **ASPIRE010** (Aspire 13.6): the AppHost runs without the Aspire CLI bundle, which is the SDK's own
  default. It keeps the DCP/dashboard packages it has always used, so the warning is suppressed in
  `AppHost.csproj` with that reason, not acted on.
- **BL0012** (.NET 11 Blazor analyzer): it flags the `StateHasChanged()` call inside the image-upload
  loop of `ProductForm.razor`. That flag is a false positive. An event handler re-renders only at its first
  `await` and when it finishes, so without the call the "Uploading N image(s)" counter would never move.
  The warning is suppressed on that line only.

`dotnet build DuckStore.slnx` reports **0 warnings** (from 19).

### 6. The generated `serverless.template` files are left alone

`Amazon.Lambda.Annotations` still writes `"Runtime": "dotnet10"` into each service's `serverless.template`.
Those files are not on the deploy path — the CDK constructs define every function — and no
`dotnet11` value would be valid. They are not edited by hand.

---

## Measurements

The same command as `dotnetLambdaCode` (`dotnet publish -c Release -r linux-arm64 -p:PublishAot=true`)
was run in the arm64 SDK container: SDK 10.0.405 on the `development` head for `net10.0`, SDK 11.0.101 on
this change for `net11.0`. Every publish exited 0.

| Package | IL warnings net10 → net11 | `bootstrap` net10 → net11 | gzip net10 → net11 |
|---|---|---|---|
| `Basket.Function` | 0 → 0 | 15.24 → 15.64 MB | 6.41 → 6.67 MB |
| `Catalog.Function` | 0 → 0 | 14.98 → 15.31 MB | 6.30 → 6.56 MB |
| `CatalogView.Function` | 0 → 0 | 15.04 → 15.44 MB | 6.32 → 6.58 MB |
| `Challenges.Function` | 0 → 0 | 15.38 → 15.78 MB | 6.45 → 6.71 MB |
| `Inventory.Function` | 0 → 0 | 15.38 → 15.78 MB | 6.45 → 6.71 MB |
| `Ordering.Function` | 0 → 0 | 15.11 → 15.44 MB | 6.35 → 6.61 MB |
| `Payment.Function` | 0 → 0 | 15.31 → 15.71 MB | 6.41 → 6.68 MB |
| `PaymentGateway.Function` | 0 → 0 | 14.44 → 14.78 MB | 6.09 → 6.35 MB |
| `Pricing.Function` | 0 → 0 | 15.78 → 16.11 MB | 6.60 → 6.85 MB |
| `Review.Function` | 0 → 0 | 14.84 → 15.18 MB | 6.25 → 6.51 MB |

Every artifact is still a single `bootstrap` file. The net11 binary is 2.1–2.6% larger (3.9–4.2% when
compressed), 0.33–0.40 MB per package. That is well inside the 50 MB direct-upload limit and
small next to the 248 MB images ADR-0042 replaced. Cold start (`Init Duration`) on AWS dev is measured
after the deploy and recorded in the pull request.

---

## Consequences

### Positive

- The services run on the current runtime, JIT/AOT code generator and BCL, with no loss of support date.
- The build is clean: 19 warnings (four of them security advisories) down to 0.
- Moving to .NET 12 in November 2027 is a one-major step from a codebase that has already absorbed one
  major migration under Native AOT.

### Negative / Costs

- One more migration than waiting: .NET 12 will need the same TFM, package and image bump in about a year.
- Packages are slightly larger (see the table above).
- STS dependencies: a library that supports only LTS targets could lag. None did this time.

### Mitigation Strategies

- The migration surface is listed in §4 and is mechanical, so the 11 → 12 move is the same diff with a
  different number.
- ADR-0042 §8's rule still holds and is what caught nothing here: a change of runtime major MUST be
  validated by a real AOT publish with zero IL2xxx/IL3xxx warnings, not by `dotnet build`.

### Future Constraints

- When .NET 12 LTS ships (November 2027), migrate to it before .NET 11 support ends (November 2028).
- A new project MUST target `net11.0` and MUST NOT reference the framework-provided packages in §3.

---

## Applies To

- Every project under `src/` and `tests/` (43 `.csproj`)
- `Directory.Packages.props`
- `infra/constructs/dotnet-lambda-code.ts`, `infra/stacks/management-stack.ts`
- `.github/workflows/*.yml`

---

## References

- [ADR-0042: .NET Lambdas Ship as Native AOT ZIPs on `provided.al2023`](./0042-lambda-native-aot-zip-provided-al2023.md)
- [ADR-0022: Lambda Production Observability](./0022-lambda-production-observability.md)
- #222 (dependency updates within the major), #223 (this evaluation)
- [.NET support policy](https://dotnet.microsoft.com/platform/support/policy/dotnet-core)
- [AWS Lambda adds support for .NET 10](https://aws.amazon.com/about-aws/whats-new/2026/01/aws-lambda-dot-net-10/) (January 2026)
