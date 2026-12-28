# PulseOwl AWS Integration

[PulseOwl](https://pulseowl.dev) automates software maintenance and security across your tech stack, including runtimes, cloud infrastructure, third-party APIs, software packages, and more. It continuously monitors dependencies, uses AI agents to triage issues and automate remediation, while delivering actionable notifications directly to your teams in Slack.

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

### Verify the deployed S3 artifact

When you launch the stack from PulseOwl, the `LambdaArtifactsS3Bucket` parameter shows the public S3 bucket prefix used to load the Lambda ZIP (in production, `pulseowl-integration-aws`):

```text
https://<LambdaArtifactsS3Bucket>-<aws-region>.s3.<aws-region>.amazonaws.com/pulseowl-collector-v1.x.x.zip
```

You can download the exact ZIP that CloudFormation deploys and diff it directly against this repository. For example, using `us-east-1`:

```bash
curl -fsSLO "https://pulseowl-integration-aws-us-east-1.s3.us-east-1.amazonaws.com/pulseowl-collector-v1.x.x.zip"
unzip -q pulseowl-collector-v1.x.x.zip -d /tmp/pulseowl-audit

diff -u src/collectors/pulseowl-collector-v1.js /tmp/pulseowl-audit/index.js
diff -u package.json /tmp/pulseowl-audit/package.json
```

### Build and host in your own S3 bucket (optional)

If your security policy requires deploying Lambda code exclusively from your own S3 buckets, you can build the ZIP directly from this repository and point the CloudFormation template to your bucket:

1. Build the bundle (requires Node.js, `pnpm`, and `zip`):

   ```bash
   ./scripts/bundle-aws-integration.sh v1
   ```

   This creates `dist/pulseowl-collector-v1.x.x.zip`.

2. Upload `pulseowl-collector-v1.x.x.zip` to an S3 bucket in the target AWS region named `<your-bucket-prefix>-<aws-region>` (for example, `acme-pulseowl-artifacts-us-east-1` with object key `pulseowl-collector-v1.x.x.zip`).

3. When creating the CloudFormation stack, set the `LambdaArtifactsS3Bucket` parameter to `<your-bucket-prefix>` **without** the `-<aws-region>` suffix (the template appends `-${AWS::Region}` automatically).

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
