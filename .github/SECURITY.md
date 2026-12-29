# Security Policy

## Report a vulnerability

Report it privately through [GitHub Security Advisories](https://github.com/PulseOwl/pulseowl-integration-aws/security/advisories/new). Please do not open a public issue, pull request, or discussion. Include:

- The component and version: the collector version (`COLLECTOR_VERSION`), the CloudFormation template version (`pulseowl:template-version` tag), or the commit SHA.
- Relevant AWS region, CloudFormation event/error, or redacted CloudWatch logs if applicable.
- The smallest reproducer that shows the problem, and its impact.

Redact AWS account IDs, ARNs, HMAC secrets, installation JWTs, and sensitive tags from logs before you share them. If you cannot use GitHub, email support@pulseowl.dev to request a private channel, without including vulnerability details.

We will acknowledge your report, work on a fix with you, and coordinate disclosure. We credit you in the advisory unless you prefer otherwise. Fixes ship in updated collector bundles and CloudFormation templates. Because the stack follows a create/delete lifecycle, applying a template fix requires deleting the existing stack and creating a new one from PulseOwl.

## What is in scope

- **Collector Lambda** (`src/collectors/pulseowl-collector-v1.js`): reading, logging, or sending data outside the allowlisted metadata fields (such as Lambda `Environment.Variables`, database endpoints/credentials, or the SSM HMAC secret), bypassing HMAC-SHA256 signing or TLS verification, or sending payloads anywhere other than the configured `COLLECTOR_DATA_ENDPOINT` (`integrations.pulseowl.dev` in production).
- **CloudFormation template and inline custom resources** (`cf-templates/pulseowl-cf-collector-integration-v1.yaml`): overly broad IAM permissions beyond read-only discovery and stack-scoped logging/SSM, IAM trust or confused-deputy issues, or leakage of `HmacSecretKey` or `InstallationJWT` into CloudWatch Logs, Lambda environment variables, or stack outputs.
- **Build and published S3 artifact** (`scripts/bundle-aws-integration.sh`, `package.json`, and `pulseowl-collector-v<version>.zip` in `pulseowl-integration-aws-<region>`): a published S3 ZIP whose `CodeSha256` does not match the release notes, whose `index.js`, `package.json`, or `pnpm-lock.yaml` does not match the `collector-v<version>` tag, or a malicious dependency bundled into the package.

## Out of scope

- Issues that require IAM or administrative write access to the AWS account running the stack (such as modifying the Lambda function, IAM roles, SSM parameter, or stack parameters). Those principals already control what runs in the account.
- Vulnerabilities in AWS services themselves (Lambda, CloudFormation, SSM, EventBridge Scheduler, IAM) or upstream Node.js/AWS SDK runtimes. Report those upstream.
- AWS-mandated `Resource: "*"` on read-only account-wide discovery actions (such as `rds:Describe*`, `elasticache:Describe*`, `lambda:ListFunctions`).

## Trust boundaries

- **Push-only inside your account:** PulseOwl never assumes an IAM role in your AWS account. The collector runs on a 15-minute EventBridge Scheduler inside your account and only makes outbound HTTPS `POST` requests to `COLLECTOR_DATA_ENDPOINT`.
- **What is sent:** Resource identifiers, ARNs, engine/runtime versions, maintenance windows, pending maintenance/update actions, AWS account ID and region, resource tags (`Key`/`Value`), and collection error summaries (`meta.errors`). Do not store secrets in AWS resource tags, as tags on RDS, ElastiCache, and Lambda resources are sent to PulseOwl for service mapping.
- **What is not sent:** Lambda `Environment.Variables` (explicitly omitted from `lambda:ListFunctions` results), database contents or credentials, connection endpoints, VPC/security-group configurations, and KMS keys.
- **Authentication and secrets:** Stack creation and deletion are authenticated with a short-lived signed `InstallationJWT` (60-minute window on creation). Ongoing collector payloads are signed with a per-installation `HMAC-SHA256` secret stored in SSM Parameter Store as a `SecureString` and fetched at runtime — never placed in plaintext Lambda environment variables.
- **Stack parameters and S3 artifacts:** Only launch stacks from a Quick-Create link generated in your PulseOwl account, and do not change `CollectorDataApiEndpoint` or `InstallationReportEndpoint` unless PulseOwl support asks you to. Before creating the stack, check that `CollectorCodeSha256` matches the release notes; the stack fails to create if the deployed ZIP does not match it. If your policy requires controlling Lambda code hosting, build the ZIP from this repository with `./scripts/bundle-aws-integration.sh v1` and pass your own bucket prefix in `LambdaArtifactsS3Bucket` and your build's hash in `CollectorCodeSha256`.
- **Stack lifecycle:** Stacks are create/delete only. Deleting the stack removes all deployed resources (Lambda functions, schedule, IAM roles, log groups, and the SSM secret parameter).
