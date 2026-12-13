#!/usr/bin/env bash
#
# Keeps the CDK bootstrap container-assets repository (cdk-hnb659fds-container-assets-<account>-<region>)
# from growing without bound. Since ADR-0042 no construct builds a container asset, so every image left in
# it is an orphan of the old container model, and the bootstrap's own lifecycle rule never fires: it expires
# only untagged images, and CDK tags every image with its content hash.
#
#   report              read-only. Lists the repository's images and every reference to them, from three
#                       sources: the ImageUri of each Lambda with PackageType Image, the template of every
#                       live CloudFormation stack (nested ones included), and the dockerImages of the
#                       *.assets.json in a local `cdk synth` output (infra/cdk.out). Prints the orphans.
#   delete --yes        runs the same report, refuses if any image is referenced, then deletes the orphans.
#   lifecycle [--yes]   previews ecr-assets-lifecycle.json (next to this script) against the repository;
#                       with --yes it also applies it, after the same report: it refuses while any image is
#                       referenced or any container asset exists (a Lambda packaged as an image, or
#                       dockerImages in the synth), because the keep-10 rule would expire images in use.
#
# Every command exits non-zero when it refuses or when AWS reports a failure.
#
# Run a full synth first (report, delete and lifecycle --yes fail without infra/cdk.out). Bundling is skipped, so it takes
# seconds; the two context flags add the stacks bin/app.ts builds only on request:
#   cd infra && CDK_DEFAULT_ACCOUNT=<account> CDK_DEFAULT_REGION=us-east-1 npx cdk synth --quiet \
#     --exclusively DuckStoreMonitoringStack -c deployProductImages=true -c deployManagement=true
# DuckStoreManagementStack also needs the Blazor publish output (dotnet publish ... -c Release).
#
# `cdk bootstrap` owns the repository. A bootstrap upgrade that changes it can put the old rule back, so run
# `lifecycle --yes` again after every `cdk bootstrap` (docs/one-time-account-setup.md §1).
#
# Environment: AWS_REGION (default us-east-1), CDK_OUT (default infra/cdk.out), ECR_REPOSITORY (default the
# bootstrap repository of the current account).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
POLICY_FILE="$REPO_ROOT/scripts/aws/ecr-assets-lifecycle.json"
REGION="${AWS_REGION:-us-east-1}"
CDK_OUT="${CDK_OUT:-$REPO_ROOT/infra/cdk.out}"

usage() {
  sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'
  exit "${1:-0}"
}

command -v aws >/dev/null || { echo "error: aws CLI not found" >&2; exit 1; }
command -v jq >/dev/null || { echo "error: jq not found" >&2; exit 1; }

ACTION="${1:-}"
CONFIRM="${2:-}"
case "$ACTION" in
  report | delete | lifecycle) ;;
  -h | --help) usage 0 ;;
  *) usage 1 ;;
esac

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
REPO="${ECR_REPOSITORY:-cdk-hnb659fds-container-assets-$ACCOUNT-$REGION}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "account $ACCOUNT · region $REGION · repository $REPO"

# Writes $WORK/images.tsv (digest, tags) and $WORK/refs.txt (every 64-hex string and sha256 digest found in a
# reference source), then $WORK/referenced.tsv and $WORK/orphans.txt. Sets N_FN (Lambdas packaged as an
# image) and N_DOCKER (container assets in the synth).
N_FN=0
N_DOCKER=0
collect() {
  aws ecr describe-images --region "$REGION" --repository-name "$REPO" --output json \
    | jq -r '.imageDetails[] | [.imageDigest, ((.imageTags // []) | join(","))] | @tsv' \
    | sort >"$WORK/images.tsv"
  : >"$WORK/refs.txt"

  # 1. Lambdas packaged as an image.
  local fn
  # shellcheck disable=SC2016 # JMESPath backticks, not shell expansion
  for fn in $(aws lambda list-functions --region "$REGION" \
      --query 'Functions[?PackageType==`Image`].FunctionName' --output text); do
    aws lambda get-function --region "$REGION" --function-name "$fn" \
      --query '[Code.ImageUri, Code.ResolvedImageUri]' --output text | tr '\t' '\n' >>"$WORK/refs.txt"
    N_FN=$((N_FN + 1))
  done
  echo "source 1 · Lambdas with PackageType Image: $N_FN"

  # 2. Every live stack's template. Matching on the hash, not the repository URI, also catches a reference
  # written with ${AWS::AccountId} or ${AWS::Region} substitutions.
  local stack n_stack=0
  # shellcheck disable=SC2016 # JMESPath backticks, not shell expansion
  for stack in $(aws cloudformation list-stacks --region "$REGION" --output text \
      --query 'StackSummaries[?StackStatus!=`DELETE_COMPLETE`].StackName'); do
    aws cloudformation get-template --region "$REGION" --stack-name "$stack" --template-stage Original \
      --query TemplateBody --output json >"$WORK/template.json"
    grep -oE '(sha256:)?[0-9a-f]{64}' "$WORK/template.json" >>"$WORK/refs.txt" || true
    n_stack=$((n_stack + 1))
  done
  echo "source 2 · live CloudFormation stack templates scanned: $n_stack"

  # 3. The local synth: container assets the current code would publish.
  local manifests
  manifests="$(find "$CDK_OUT" -maxdepth 2 -name '*.assets.json' 2>/dev/null || true)"
  [ -n "$manifests" ] || {
    echo "error: no *.assets.json under $CDK_OUT; run a full cdk synth first (see this script's header)" >&2
    exit 1
  }
  # shellcheck disable=SC2086 # one path per line, none with spaces (cdk.out file names)
  N_DOCKER="$(jq -s '[.[].dockerImages // {} | length] | add' $manifests)"
  # shellcheck disable=SC2086
  jq -r '.dockerImages // {} | .[].destinations[].imageTag' $manifests >>"$WORK/refs.txt"
  echo "source 3 · container assets in the cdk synth output: $N_DOCKER ($(echo "$manifests" | wc -l | tr -d ' ') manifests)"

  sort -u "$WORK/refs.txt" | sed 's/^.*://' | sed '/^$/d' >"$WORK/refs.sorted"
  # An image is referenced when its digest or any of its tags appears in a source.
  : >"$WORK/referenced.tsv"
  : >"$WORK/orphans.txt"
  local digest tags tag hit
  while IFS=$'\t' read -r digest tags; do
    hit=""
    grep -qxF "${digest#sha256:}" "$WORK/refs.sorted" && hit="digest"
    for tag in ${tags//,/ }; do
      grep -qxF "$tag" "$WORK/refs.sorted" && hit="${hit:+$hit,}tag $tag"
    done
    if [ -n "$hit" ]; then
      printf '%s\t%s\t%s\n' "$digest" "$tags" "$hit" >>"$WORK/referenced.tsv"
    else
      echo "$digest" >>"$WORK/orphans.txt"
    fi
  done <"$WORK/images.tsv"
}

summary() {
  local total referenced orphans
  total="$(wc -l <"$WORK/images.tsv" | tr -d ' ')"
  referenced="$(wc -l <"$WORK/referenced.tsv" | tr -d ' ')"
  orphans="$(wc -l <"$WORK/orphans.txt" | tr -d ' ')"
  echo "images: $total · referenced: $referenced · orphans: $orphans"
  if [ "$referenced" -gt 0 ]; then
    echo "referenced images (digest, tags, matched by):"
    cat "$WORK/referenced.tsv"
  fi
}

case "$ACTION" in
  report)
    collect
    summary
    if [ -s "$WORK/orphans.txt" ]; then
      echo "orphan digests:"
      cat "$WORK/orphans.txt"
    fi
    ;;

  delete)
    [ "$CONFIRM" = "--yes" ] || { echo "error: delete needs --yes" >&2; exit 1; }
    collect
    summary
    [ ! -s "$WORK/referenced.tsv" ] || { echo "refusing: some images are still referenced" >&2; exit 1; }
    [ -s "$WORK/orphans.txt" ] || { echo "nothing to delete"; exit 0; }
    # batch-delete-image takes at most 100 image ids per call.
    split -l 100 "$WORK/orphans.txt" "$WORK/batch."
    failures=0
    for batch in "$WORK"/batch.*; do
      jq -R '{imageDigest: .}' "$batch" | jq -s . >"$WORK/ids.json"
      aws ecr batch-delete-image --region "$REGION" --repository-name "$REPO" \
        --image-ids "file://$WORK/ids.json" --output json >"$WORK/result.json"
      jq -r '"deleted \(.imageIds | length) · failures \(.failures | length)", (.failures[] | "  \(.imageId.imageDigest) \(.failureCode) \(.failureReason)")' "$WORK/result.json"
      failures=$((failures + $(jq '.failures | length' "$WORK/result.json")))
    done
    # Counted with jq: the CLI applies --query to each page, so a length() there prints one per page.
    echo "images left: $(aws ecr describe-images --region "$REGION" --repository-name "$REPO" --output json \
      | jq '.imageDetails | length')"
    [ "$failures" -eq 0 ] || { echo "error: $failures images were not deleted" >&2; exit 1; }
    ;;

  lifecycle)
    jq -e . "$POLICY_FILE" >/dev/null
    if [ "$CONFIRM" = "--yes" ]; then
      # The keep-10 rule assumes nothing uses the repository (ADR-0042). Check that before applying it.
      collect
      summary
      [ ! -s "$WORK/referenced.tsv" ] || { echo "refusing: some images are still referenced" >&2; exit 1; }
      [ "$N_FN" -eq 0 ] && [ "$N_DOCKER" -eq 0 ] || {
        echo "refusing: container assets are back ($N_FN Lambdas packaged as an image, $N_DOCKER in the synth);" \
          "the keep-10 rule would expire images in use, so revisit ecr-assets-lifecycle.json first" >&2
        exit 1
      }
    fi
    aws ecr start-lifecycle-policy-preview --region "$REGION" --repository-name "$REPO" \
      --lifecycle-policy-text "file://$POLICY_FILE" --output text --query status >/dev/null
    status="IN_PROGRESS"
    for _ in $(seq 1 30); do
      status="$(aws ecr get-lifecycle-policy-preview --region "$REGION" --repository-name "$REPO" \
        --max-items 1 --output json | jq -r .status)"
      [ "$status" = "IN_PROGRESS" ] || break
      sleep 2
    done
    [ "$status" = "COMPLETE" ] || { echo "error: lifecycle preview ended $status" >&2; exit 1; }
    echo "preview: $(aws ecr get-lifecycle-policy-preview --region "$REGION" --repository-name "$REPO" \
      --output json | jq '.previewResults | length') images would expire"
    if [ "$CONFIRM" = "--yes" ]; then
      aws ecr put-lifecycle-policy --region "$REGION" --repository-name "$REPO" \
        --lifecycle-policy-text "file://$POLICY_FILE" --output text --query repositoryName >/dev/null
      live="$(aws ecr get-lifecycle-policy --region "$REGION" --repository-name "$REPO" \
        --query lifecyclePolicyText --output text | jq -S .)"
      if [ "$live" = "$(jq -S . "$POLICY_FILE")" ]; then
        echo "lifecycle policy applied and matches $POLICY_FILE"
      else
        echo "error: the live policy differs from $POLICY_FILE" >&2
        exit 1
      fi
    else
      echo "preview only; pass --yes to apply"
    fi
    ;;
esac
