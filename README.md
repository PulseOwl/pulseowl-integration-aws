# PulseOwl AWS Integration

[PulseOwl](https://pulseowl.dev) automates software maintenance and security across your tech stack, from runtimes and cloud infrastructure to third-party APIs and packages. It continuously monitors dependencies, uses AI agents to triage and remediate issues, and delivers actionable notifications to teams in Slack. All maintenance and tech stack data is also available via MCP for your own agents and automations.

> **Note:** PulseOwl is currently in early access. You can apply for access on our [website](https://pulseowl.dev).

This repository contains the open-source AWS CloudFormation template and push-based Lambda collector deployed into your AWS account when connecting AWS to PulseOwl. It is published openly so your security and infrastructure teams can inspect every resource, IAM permission, and line of code before installation.

---

## How It Works

The integration is installed from PulseOwl via an AWS CloudFormation Quick-Create link and runs entirely inside your own AWS account:

1. **Deployment**: The CloudFormation template (`cf-templates/pulseowl-cf-collector-integration-v1.yaml`) provisions the collector Lambda function, a 15-minute EventBridge Scheduler rule, scoped IAM roles, CloudWatch log groups, and an SSM `SecureString` parameter for the per-installation HMAC secret.
2. **Collection**: Every 15 minutes, the collector (`src/collectors/pulseowl-collector-v1.js`) scans metadata for supported AWS services in that region (currently **RDS/Aurora**, **ElastiCache** provisioned and serverless, and **Lambda**).
3. **Delivery**: Minimal metadata is batched, gzip-compressed, signed with `HMAC-SHA256`, and pushed over HTTPS to PulseOwl.
4. **Updates & Removal**: The stack follows a create/delete lifecycle. To upgrade to a newer template version, delete the existing stack and create a new one from PulseOwl (your PulseOwl data is preserved unless explicitly deleted in PulseOwl). Deleting the stack cleanly removes all deployed resources and notifies PulseOwl.

---

## Security Posture

- **Push-only — no cross-account IAM access**: PulseOwl never assumes an IAM role in your AWS account and cannot call AWS APIs against your infrastructure. All discovery executes inside your account.
- **Strictly read-only discovery permissions**: The collector role only grants read-only list/describe/tag actions for RDS, ElastiCache, and Lambda (plus reading the stack's own SSM secret). It has no write or delete permissions on your resources and no access to S3, EC2, IAM, or Secrets Manager.
- **Minimal metadata only**:
  - **No Lambda environment variables**: Although AWS's `lambda:ListFunctions` API includes `Environment.Variables` in its response, `collectLambda` in [`src/collectors/pulseowl-collector-v1.js`](src/collectors/pulseowl-collector-v1.js) explicitly allowlists non-sensitive metadata fields and never reads, logs, or transmits environment variables.
  - **No secrets, credentials, or data**: Database contents, master usernames, connection endpoints, VPC/security-group configs, and KMS keys are never collected.
  - **What is collected**: Service identifiers, ARNs, engine/runtime versions, maintenance windows, pending maintenance/update actions, resource tags (for service mapping), and collection error summaries (e.g. throttling or permission errors).
- **Signed payloads & secret storage**:
  - Each installation receives a unique HMAC secret stored in AWS SSM Parameter Store as a `SecureString` (never in plaintext Lambda environment variables). A small inline CloudFormation custom resource (`SSMParameterHelperLambda`) creates and cleans up this parameter because CloudFormation's native `AWS::SSM::Parameter` does not support `SecureString`.
  - Every payload is signed with `HMAC-SHA256` (`X-PulseOwl-Signature`) and sent over HTTPS using Node.js default TLS certificate verification.
- **Minimal runtime dependencies**: The collector only depends on official `@aws-sdk/*` clients (`client-rds`, `client-elasticache`, `client-lambda`, `client-ssm`) and Node.js built-in modules.

---

## Auditing & Self-Hosting the Collector Package

### Verify the collector package

Each template pins one collector ZIP. `PulseOwlCollector` loads `pulseowl-collector-v<version>.zip`, and `PulseOwlCollectorVersion` only publishes a Lambda version if Lambda's SHA-256 of that ZIP equals the `CollectorCodeSha256` parameter. If they differ, stack creation fails and rolls back before the schedule is created. The schedule only invokes that verified version.

1. On the CloudFormation review page, check that `CollectorCodeSha256` matches the **AWS Lambda CodeSha256** in the [release notes](https://github.com/PulseOwl/pulseowl-integration-aws/releases) for that collector version.
2. To check the ZIP yourself, download it from the regional bucket (in production, `LambdaArtifactsS3Bucket` is `pulseowl-integration-aws`) and compare it with the matching release and tag. Releases are immutable: the attached ZIP and the tag cannot be changed after publication, and GitHub signs an attestation for them.

   ```bash
   V=1.5.1      # collector version, from the template's S3Key
   R=us-east-1  # AWS region
   curl -fsSLO "https://pulseowl-integration-aws-$R.s3.$R.amazonaws.com/pulseowl-collector-v$V.zip"
   openssl dgst -sha256 -binary "pulseowl-collector-v$V.zip" | openssl base64   # equals CollectorCodeSha256
   gh release verify-asset "collector-v$V" "pulseowl-collector-v$V.zip" -R PulseOwl/pulseowl-integration-aws   # same as the release asset

   git checkout "collector-v$V"
   unzip -q "pulseowl-collector-v$V.zip" -d /tmp/pulseowl-audit
   diff -u src/collectors/pulseowl-collector-v1.js /tmp/pulseowl-audit/index.js
   diff -u package.json /tmp/pulseowl-audit/package.json
   diff -u pnpm-lock.yaml /tmp/pulseowl-audit/pnpm-lock.yaml
   ```

### Build and host in your own S3 bucket (optional)

If your security policy requires deploying Lambda code exclusively from your own S3 buckets, you can build the ZIP directly from this repository and point the CloudFormation template to your bucket:

1. Check out the release tag you want to deploy (for example `collector-v1.5.1`) and build the bundle (requires Node.js, `pnpm`, `zip`, and `openssl`):

   ```bash
   ./scripts/bundle-aws-integration.sh v1
   ```

   This installs the exact dependency versions from `pnpm-lock.yaml` (`--frozen-lockfile`), creates `dist/pulseowl-collector-v<version>.zip`, and prints its `CodeSha256`.

2. Upload the ZIP, keeping its file name as the object key, to an S3 bucket in the target AWS region named `<your-bucket-prefix>-<aws-region>` (for example, `acme-pulseowl-artifacts-us-east-1`).

3. When creating the CloudFormation stack:
   - Set `LambdaArtifactsS3Bucket` to `<your-bucket-prefix>` **without** the `-<aws-region>` suffix (the template appends `-${AWS::Region}` automatically).
   - Set `CollectorCodeSha256` to the `CodeSha256` printed by the build. Your build won't match PulseOwl's published hash, because ZIP files include build timestamps.

---

## Repository contents to audit

- [`cf-templates/pulseowl-cf-collector-integration-v1.yaml`](cf-templates/pulseowl-cf-collector-integration-v1.yaml) — CloudFormation stack template
- [`src/collectors/pulseowl-collector-v1.js`](src/collectors/pulseowl-collector-v1.js) — AWS Lambda collector source code
- [`package.json`](package.json) — Production AWS SDK dependencies

---

## Security & Support

To report a security concern see [SECURITY.md](.github/SECURITY.md), if you have questions about this integration or want general support please reach out to [support@pulseowl.dev](mailto:support@pulseowl.dev).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
