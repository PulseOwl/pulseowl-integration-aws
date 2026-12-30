# Changelog for PulseOwl AWS Integration Components

This file documents changes to the independently versioned components of the PulseOwl AWS Integration.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## CloudFormation Template (`pulseowl-cf-collector-integration-v*.yaml`)

All notable changes to the AWS CloudFormation template will be documented here.

### [Unreleased]

### [1.6.1] - 2026-12-30

- **Changed**: Tightened `AllowedPattern` on `CollectorDataApiEndpoint` and `InstallationReportEndpoint` to PulseOwl integrations hosts (`integrations.pulseowl.dev` and `integrations-<env>.pulseowl.dev`). Lookalike hosts such as `integrations.pulseowl.dev.evil.com` are rejected at stack creation.

### [1.6.0] - 2026-12-29

- **Added**: `CollectorCodeSha256` parameter and `PulseOwlCollectorVersion` (`AWS::Lambda::Version`). Lambda only publishes the version if its SHA-256 of the collector ZIP matches `CollectorCodeSha256`; otherwise stack creation fails and rolls back before the schedule is created. The default is the `CodeSha256` published in the GitHub release notes for the pinned collector version.
- **Changed**: `PulseOwlCollector` now loads an immutable, versioned ZIP (`pulseowl-collector-v1.5.1.zip`) instead of the floating `pulseowl-collector-v1.x.x.zip`.
- **Changed**: `PulseOwlCollectorScheduler` now invokes the verified `PulseOwlCollectorVersion` instead of `$LATEST`, and `PulseOwlSchedulerRole` can only invoke that version.

### [1.5.1] - 2026-12-28

- **Changed**: Redacted `ResponseURL` (CloudFormation's presigned callback URL) from incoming custom resource event logs in `SSMParameterHelperLambda`.
- **Changed**: Increased `PulseOwlInstallationNotifierLambda` timeout from 30s to 120s (matching `PulseOwlInstallationReporter` `ServiceTimeout`) so the function has headroom to signal CloudFormation if the 30s HTTPS request times out.

### [1.5.0] - 2026-12-28

- **Changed**: Upgraded all Lambda function runtimes (`PulseOwlCollector`, `SSMParameterHelperLambda`, and `PulseOwlInstallationNotifierLambda`) to `nodejs26.x`.
- **Changed**: Split `PulseOwlCollectorRole` into separate IAM roles for the collector Lambda (`PulseOwlCollectorRole`) and EventBridge Scheduler (`PulseOwlSchedulerRole`). `PulseOwlCollectorRole` now trusts only `lambda.amazonaws.com` and no longer grants `lambda:InvokeFunction`, while `PulseOwlSchedulerRole` trusts only `scheduler.amazonaws.com` with `aws:SourceAccount` and `aws:SourceArn` conditions scoped to `PulseOwlScheduleGroup`.
- **Changed**: Scoped CloudWatch Logs (`logs:CreateLogStream`, `logs:PutLogEvents`) permissions on all three Lambda IAM roles to their respective log group ARNs instead of `*`.
- **Changed**: Reduced CloudWatch log retention on `SSMParameterHelperLogGroup` and `PulseOwlInstallationNotifierLogGroup` from 3653 days to 30 days.
- **Changed**: Added `AllowedPattern` validation (`^https://.+`) on `CollectorDataApiEndpoint` and `InstallationReportEndpoint`, and removed `NoEcho` from the non-secret `InstallationId` parameter.
- **Changed**: Added `ServiceTimeout` (120s) to `PulseOwlInstallationReporter` and added an HTTPS request timeout (30s), response stream error handling, and URL port/query preservation to `PulseOwlInstallationNotifierLambda`.
- **Changed**: Updated the stack description to clarify the create/delete upgrade lifecycle and relicensed under Apache-2.0.
- **Removed**: Redundant KMS policy statements targeting `:alias/aws/ssm` from `SSMParameterHelperRole` and `PulseOwlCollectorRole` (Parameter Store uses the default AWS-managed `aws/ssm` key, whose key policy already allows same-account access via SSM).

### [1.4.0] - 2026-11-18

- **Removed**: Unused read-only discovery permissions from `PulseOwlCollectorPolicy` (EC2, Health, OpenSearch, ECS, EKS, Elastic Beanstalk, Route 53, Route 53 Domains, and `lambda:GetFunction`). The collector currently only needs RDS, ElastiCache, Lambda list/tags, SSM, and KMS decrypt.

### [1.3.0] - 2026-11-07

- **Added**: `elasticache:DescribeServerlessCaches` permission on the collector role, required by collector 1.4.0 to report ElastiCache serverless caches.

### [1.2.2] - 2026-10-08

- **Changed**: Hardened CloudWatch logging in the SSM helper Lambda to explicitly redact parameter values from custom resource event and API request logs.

### [1.2.1] - 2025-12-16

- **Changed**: Change collector timeout to 10 mins.

### [1.2.0] - 2025-12-02

- **Added**: PulseOwl integration functions now have descriptions.
- **Changed**: Updated collector function to use ARM64 (Graviton2) which is generally 20% cheaper and faster for Node.js workloads.
- **Changed**: Increased `BATCH_SIZE` default to 50 (from 40) to improve throughput and compression ratios, enabled by the new concurrency and gzip optimizations.

### [1.1.0] - 2025-12-01

- **Changed**: Updated resource tagging strategy to use namespaced tags (e.g., `pulseowl:managed`, `pulseowl:component`) instead of generic tags (`Vendor`, `Service`).
- **Changed**: Adopted semantic versioning for the template version.

### [1.0.0] - 2025-09-17

- **Added**: Initial release of the CloudFormation template. Supports deployment of the v1 collector.

---

## AWS Collector (`pulseowl-collector-v*.js`)

All notable changes to the AWS Collector Lambda script will be documented here.

### [Unreleased]

- **Added**: Support for OpenSearch resources reporting.

### [1.5.1] - 2026-12-28

- **Changed**: Updated AWS SDK dependencies to the latest versions for security.

### [1.5.0] - 2026-12-28

- **Changed**: Relicensed under Apache-2.0.
- **Removed**: Stopped collecting `ImageConfigResponse` from AWS Lambda functions to further minimize collected metadata.
- **Removed**: Unused `@aws-sdk/client-ec2` and `@aws-sdk/client-sns` dependencies from `package.json` so they are no longer bundled in the Lambda deployment package.

### [1.4.0] - 2026-11-07

- **Added**: Support for ElastiCache serverless caches reporting (`aws:elasticache:serverless`), for every engine. They are collected before the provisioned ElastiCache resources, so a failure to fetch ElastiCache service updates does not affect them. Stacks on a template older than 1.3.0 lack the `elasticache:DescribeServerlessCaches` permission; on those, the collector records one collection error and continues with the rest of the run.

### [1.3.4] - 2026-10-08

- **Fixed**: `INSTALLATION_ID` is now validated at startup alongside the other required environment variables; without it the backend rejects every payload.
- **Fixed**: Handle `error` events on the HTTPS response stream. If the server closed the connection after response headers were received, the publish promise previously never settled and the invocation hung until the Lambda timeout.
- **Changed**: The HMAC secret is now resolved at the start of the run. If it cannot be retrieved from SSM, the collector exits immediately instead of scanning resources and dropping every batch at publish time.
- **Changed**: Publish retries are now limited to transient failures (network errors, timeouts, HTTP 408/429 and 5xx). Deterministic 4xx responses (e.g. invalid signature, disconnected integration) are no longer retried.
- **Fixed**: `BATCH_SIZE` and `PAGE_SIZE` environment variables are validated. Non-numeric values fall back to the defaults (50/40) and out-of-range values are clamped (`BATCH_SIZE` 10-200, `PAGE_SIZE` 20-100, matching the RDS/ElastiCache `MaxRecords` constraint). Previously a `NaN` batch size disabled incremental publishing and a `PAGE_SIZE` below 20 failed RDS and ElastiCache collection entirely.

### [1.3.3] - 2026-06-11

- **Changed**: Updated AWS dependencies to latest versions for security.

### [1.3.2] - 2026-03-31

- **Changed**: Updated AWS dependencies to latest versions for security reasons.

### [1.3.1] - 2025-12-16

- **Changed**: Updated error reporting to flush errors incrementally with each batch payload instead of aggregating them until the end of execution. This prevents error data loss in case of timeouts or crashes.

### [1.3.0] - 2025-12-16

- **Added**: Error telemetry reporting. Collection errors (permission failures, throttling, etc.) are now captured in `meta.errors` and sent to PulseOwl for remote debugging.

### [1.2.3] - 2025-12-16

- **Fixed**: Add delay to concurrency batch processing and adjust batch size for RDS and Elasticache to avoid hitting AWS API rate limits.

### [1.2.2] - 2025-12-14

- **Changed**: Validate the existence of COLLECTOR_DATA_ENDPOINT earlier during the run to avoid queue memory leaks.

### [1.2.1] - 2025-12-03

- **Changed**: Optimized collection order (Lambda before ElastiCache) to prevent Lambda resource payloads from carrying unnecessary ElastiCache service update metadata.

### [1.2.0] - 2025-12-02

- **Changed**: Payload compression with Gzip.
- **Changed**: Replaced plain text logs with structured JSON logging for better observability in CloudWatch.
- **Changed**: Implemented batched concurrency for resource collection to improve performance and resilience (batches of 5).
- **Changed**: Added strict "fail-safe" logic: if sub-resources (e.g., tags) fail to fetch, the parent resource is skipped to prevent data corruption.

### [1.1.0] - 2025-12-01

- **Added**: Support for Lambda resources reporting.

### [1.0.3] - 2025-11-24

- **Fixed**: Resolved an issue where multiple batches from the same collector run or retries would overwrite each other in the request log by assigning unique IDs to each request (batch and retry).
- **Changed**: Updated `BATCH_SIZE` and `PAGE_SIZE` defaults to 40 (from 100/50) to reduce memory pressure and keep request payloads smaller.

### [1.0.2] - 2025-11-20

- **Fixed**: Disabled connection reuse in the HTTP client to prevent erroneous retries caused by stale connections in lambda.

### [1.0.1] - 2025-11-17

- **Changed**: The collector now sends a heartbeat even when there are no resources to report. This allows PulseOwl to monitor the integration health.

### [1.0.0] - 2025-09-17

- **Added**: Initial release of the collector script with support for RDS and ElastiCache.
