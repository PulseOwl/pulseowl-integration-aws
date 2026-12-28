// @ts-check

/*!
 * SPDX-License-Identifier: Apache-2.0
 *
 * Copyright 2026 Hamiware Pty Ltd
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  DescribeCacheClustersCommand,
  ElastiCacheClient,
  DescribeServiceUpdatesCommand as ElastiCacheDescribeServiceUpdatesCommand,
  DescribeUpdateActionsCommand as ElastiCacheDescribeUpdateActionsCommand,
  ListTagsForResourceCommand as ElastiCacheListTagsForResourceCommand,
  paginateDescribeCacheClusters,
  paginateDescribeReplicationGroups,
  paginateDescribeServerlessCaches,
} from '@aws-sdk/client-elasticache';
import {
  LambdaClient,
  ListTagsCommand as LambdaListTagsCommand,
  paginateListFunctions,
} from '@aws-sdk/client-lambda';
import {
  paginateDescribeDBClusters,
  paginateDescribeDBInstances,
  RDSClient,
  DescribePendingMaintenanceActionsCommand as RDSDescribePendingMaintenanceActionsCommand,
  ListTagsForResourceCommand as RDSListTagsForResourceCommand,
} from '@aws-sdk/client-rds';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import crypto from 'crypto';
import https from 'https';
import { URL } from 'url';
import zlib from 'zlib';

// Types
/**
 * @typedef {Object} CollectorError
 * @property {string} resource_type
 * @property {string|null} resource_id
 * @property {string} operation
 * @property {string} error_code
 * @property {string} error_message
 * @property {string} timestamp
 */

/**
 * @typedef {Object} ElastiCacheServiceUpdate
 * @property {string} [ServiceUpdateName]
 * @property {Date} [ServiceUpdateReleaseDate]
 * @property {Date} [ServiceUpdateEndDate]
 * @property {string} [ServiceUpdateSeverity]
 * @property {Date} [ServiceUpdateRecommendedApplyByDate]
 * @property {string} [ServiceUpdateStatus]
 * @property {string} [ServiceUpdateDescription]
 * @property {string} [ServiceUpdateType]
 * @property {string} [Engine]
 * @property {string} [EngineVersion]
 * @property {boolean} [AutoUpdateAfterRecommendedApplyByDate]
 * @property {string} [EstimatedUpdateTime]
 */

/**
 * @typedef {Object} CollectorMeta
 * @property {string} message_id
 * @property {string} collector_version
 * @property {string} cf_template_version
 * @property {string} workspace_id
 * @property {string} installation_id
 * @property {string} aws_account_id
 * @property {string} aws_region
 * @property {ElastiCacheServiceUpdate[]} aws_elasticache_service_updates
 * @property {CollectorError[]} errors
 * @property {boolean} errors_truncated
 * @property {string} timestamp
 */

// Constants
const COLLECTOR_VERSION = '1.5.1';
const ENVELOPE_FORMAT = 'pulseowl.msg.v1';
const LETTER_FORMAT = 'pulseowl.integration.aws_push_collector.v1';

// Configuration
const HTTPS_TIMEOUT_IN_SEC = 15;
const HTTPS_MAX_RETRIES = 2;
const MAX_COLLECTION_ERRORS = 50;
const DEFAULT_BATCH_SIZE = 50;
const MIN_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 200;
// RDS and ElastiCache Describe* APIs reject MaxRecords outside the 20-100 range
const DEFAULT_PAGE_SIZE = 40;
const MIN_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

// Environment variables
const CF_TEMPLATE_VERSION = process.env.CF_TEMPLATE_VERSION || '0-missing';
const WORKSPACE_ID = process.env.WORKSPACE_ID;
const INSTALLATION_ID = process.env.INSTALLATION_ID;
const SSM_PARAM_NAME_HMAC_SECRET = process.env.SSM_PARAM_NAME_HMAC_SECRET;
const COLLECTOR_DATA_ENDPOINT = process.env.COLLECTOR_DATA_ENDPOINT;

// Global reference to the current Lambda context for logging
/** @type {import("aws-lambda").Context} */
let currentContext;

// AWS Clients
/** @type {SSMClient} */
let ssmClient;
/** @type {RDSClient} */
let rdsClient;
/** @type {ElastiCacheClient} */
let elasticacheClient;
/** @type {LambdaClient} */
let lambdaClient;

// Cached values
/** @type {any[]} */
let queue = [];
/** @type {CollectorError[]} */
let collectionErrors = [];
/** @type {string | null} */
let hmacSecret = null;
/** @type {number} */
let batchSize; // Default batch size in handler method
/** @type {number} */
let pageSize; // Default page size set in handler method
/** @type {number} */
let batchCounter = 0;

/**
 * Outputs a structured JSON log entry.
 * @param {'INFO'|'WARN'|'ERROR'} level - The severity level.
 * @param {string} message - The log message.
 * @param {Object.<string, *>} [extra] - Additional structured data to include.
 */
const log = (level, message, extra = {}) => {
  const entry = {
    level,
    message,
    service: 'pulseowl-collector',
    requestId: currentContext?.awsRequestId,
    timestamp: new Date().toISOString(),
    ...extra,
  };
  if (level === 'ERROR') {
    console.error(JSON.stringify(entry));
  } else if (level === 'WARN') {
    console.warn(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
};

/**
 * Parses an integer environment variable, falling back to a default when missing or
 * non-numeric, and clamping the result to the [min, max] range.
 * @param {string} name - The environment variable name.
 * @param {number} fallback - Value to use when the variable is missing or not a number.
 * @param {number} min - Minimum allowed value (inclusive).
 * @param {number} max - Maximum allowed value (inclusive).
 * @returns {number}
 */
const parseIntEnv = (name, fallback, min, max) => {
  const raw = process.env[name];
  const parsed = parseInt(raw ?? '', 10);

  if (Number.isNaN(parsed)) {
    if (raw !== undefined && raw !== '') {
      log('WARN', 'Invalid integer environment variable, using default', {
        name,
        value: raw,
        fallback,
      });
    }
    return fallback;
  }

  const clamped = Math.min(Math.max(parsed, min), max);
  if (clamped !== parsed) {
    log('WARN', 'Environment variable out of range, clamped', {
      name,
      value: parsed,
      min,
      max,
      clamped,
    });
  }
  return clamped;
};

/**
 * Error raised when publishing to the PulseOwl API fails. Carries whether the
 * failure is worth retrying (network errors, timeouts, 408/429, 5xx) or not (other 4xx).
 */
class PublishError extends Error {
  /**
   * @param {string} message
   * @param {boolean} retryable
   */
  constructor(message, retryable) {
    super(message);
    this.name = 'PublishError';
    this.retryable = retryable;
  }
}

/**
 * Processes an array of items in batches with a concurrency limit.
 * @template T
 * @param {T[]} items - The array of items to process.
 * @param {number} concurrency - The number of items to process in parallel.
 * @param {(item: T) => Promise<void>} iteratorFn - The async function to run for each item.
 * @param {number} delayMs - The number of milliseconds to wait before the next batch.
 * @returns {Promise<void>}
 */
const processInBatches = async (items, concurrency, iteratorFn, delayMs = 1000) => {
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    await Promise.all(batch.map((item) => iteratorFn(item)));

    // Always wait before the next batch to cool down API usage
    if (i + concurrency < items.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
};

/**
 * Records a collection error to be sent back to PulseOwl.
 * @param {string} resourceType - The type of resource (e.g., 'aws:lambda:function').
 * @param {string|null} resourceId - The identifier of the resource, or null if not applicable.
 * @param {string} operation - The operation that failed (e.g., 'list_tags').
 * @param {Error & { code?: string }} err - The error object.
 */
const recordError = (resourceType, resourceId, operation, err) => {
  if (collectionErrors.length < MAX_COLLECTION_ERRORS) {
    collectionErrors.push({
      resource_type: resourceType,
      resource_id: resourceId,
      operation,
      error_code: err.code || err.name || 'UnknownError',
      error_message: err.message,
      timestamp: new Date().toISOString(),
    });
  }
};

/**
 * Publishes a batch of items via HTTPS to the PulseOwl API.
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @returns {Promise<void>}
 * */
const publishBatch = async (meta) => {
  // Increment batch counter for this new batch
  batchCounter++;

  const batchToPublish = [...queue];
  const batchErrors = [...collectionErrors];
  const batchTruncated = collectionErrors.length >= MAX_COLLECTION_ERRORS;

  queue = [];
  collectionErrors = [];

  const secret = await getHmacSecret();
  if (!secret) {
    log('WARN', 'HMAC secret is not available. Cannot publish batch.');
    return;
  }

  const maxRetries = HTTPS_MAX_RETRIES;
  let attempt = 0;

  while (attempt <= maxRetries) {
    // Construct a unique message_id for this specific attempt
    // Format: <awsRequestId>.<batchNumber>.<attemptNumber>
    // e.g. "c804...291.1.0" (Batch 1, Attempt 0)
    const uniqueMessageId = `${meta.message_id}.${batchCounter}.${attempt}`;

    const payload = {
      envelope_format: ENVELOPE_FORMAT,
      letter_format: LETTER_FORMAT,
      data: batchToPublish,
      meta: {
        ...meta,
        message_id: uniqueMessageId,
        errors: batchErrors,
        errors_truncated: batchTruncated,
      },
    };

    const messageBody = JSON.stringify(payload);

    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(messageBody);
    const signature = hmac.digest('hex');

    const compressedBody = zlib.gzipSync(messageBody);

    try {
      if (batchToPublish.length > 0) {
        log('INFO', 'Publishing records', {
          attempt: attempt + 1,
          count: batchToPublish.length,
          batchCounter,
          endpoint: COLLECTOR_DATA_ENDPOINT,
          messageId: uniqueMessageId,
        });
      } else {
        log('INFO', 'Publishing heartbeat', {
          attempt: attempt + 1,
          endpoint: COLLECTOR_DATA_ENDPOINT,
          messageId: uniqueMessageId,
        });
      }

      const parsedUrl = new URL(/** @type {string} */ (COLLECTOR_DATA_ENDPOINT));
      /** @type {https.RequestOptions} */
      const options = {
        hostname: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Content-Length': compressedBody.length,
          'X-PulseOwl-Signature': signature,
          'User-Agent': `PulseOwlAwsCollector/${COLLECTOR_VERSION}`,
        },
        timeout: HTTPS_TIMEOUT_IN_SEC * 1000,
        agent: false, // Disable default agent to avoid lambda connection pooling issues
      };

      await /** @type {Promise<void>} */ (
        new Promise((resolve, reject) => {
          const req = https.request(options, (res) => {
            let responseBody = '';
            res.on('data', (chunk) => {
              responseBody += chunk;
            });
            // Node only emits 'error' on the response stream when a listener is attached;
            // without one, a connection closed mid-response leaves this promise pending.
            res.on('error', (e) => {
              reject(new PublishError(`API response error: ${e.message}`, true));
            });
            res.on('end', () => {
              const statusCode = res.statusCode ?? 0;
              log('INFO', 'API Response Status', { statusCode });
              if (responseBody) {
                log('INFO', 'API Response Body', { body: responseBody });
              }

              if (statusCode >= 200 && statusCode < 300) {
                resolve();
              } else {
                // Only transient server-side conditions are worth retrying. Other 4xx
                // (e.g. 403 bad signature, 404 integration disconnected) are deterministic.
                const retryable = statusCode === 408 || statusCode === 429 || statusCode >= 500;
                reject(
                  new PublishError(
                    `API request failed with status ${statusCode}: ${responseBody}`,
                    retryable,
                  ),
                );
              }
            });
          });

          req.on('error', (e) => {
            reject(new PublishError(`API request error: ${e.message}`, true));
          });

          req.on('timeout', () => {
            req.destroy();
            reject(new PublishError('API request timed out', true));
          });

          req.write(compressedBody);
          req.end();
        })
      );

      if (batchToPublish.length > 0) {
        log('INFO', 'Published records successfully', {
          count: batchToPublish.length,
          batchCounter,
          attempt: attempt + 1,
        });
      } else {
        log('INFO', 'Published heartbeat successfully', { attempt: attempt + 1 });
      }
      return;
    } catch (err) {
      const retryable = err instanceof PublishError ? err.retryable : true;

      if (batchToPublish.length > 0) {
        log('WARN', 'Failed to publish records', {
          attempt: attempt + 1,
          count: batchToPublish.length,
          batchCounter,
          retryable,
          error: err.message,
        });
      } else {
        log('WARN', 'Failed to publish heartbeat', {
          attempt: attempt + 1,
          retryable,
          error: err.message,
        });
      }

      if (!retryable) {
        log('WARN', 'Giving up on batch/heartbeat, error is not retryable', {
          attempts: attempt + 1,
        });
        return;
      }

      attempt++;
      if (attempt > maxRetries) {
        log('WARN', 'Giving up on batch/heartbeat after max retries', { attempts: maxRetries + 1 });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
};

/**
 * Pushes an item to the queue and publishes if the batch size is reached.
 * @param {Object} item - The item to push to the queue.
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @returns {Promise<void>}
 * */
const push = async (item, meta) => {
  queue.push(item);
  if (queue.length >= batchSize) {
    await publishBatch(meta);
  }
};

/**
 * Collects RDS/Aurora clusters and instances and pushes them to the queue.
 *
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @param {RDSClient} rds - The RDS client to use for collecting data.
 * @returns {Promise<void>}
 * */
const collectRDS = async (meta, rds) => {
  const region = meta.aws_region;
  log('INFO', 'Collecting RDS DB Clusters and Instances', { region });
  try {
    log('INFO', 'Starting collection of RDS DB Clusters', { region });
    const clusterPaginator = paginateDescribeDBClusters({ client: rds }, { MaxRecords: pageSize });

    for await (const clusterPage of clusterPaginator) {
      log('INFO', 'Processing RDS DB Cluster page', { count: clusterPage.DBClusters?.length ?? 0 });

      await processInBatches(clusterPage.DBClusters ?? [], 3, async (cluster) => {
        /** @type {any[]} */
        let clusterPendingMaintenanceActions = [];
        /** @type {any[]} */
        let clusterTags = [];

        if (cluster.DBClusterArn) {
          try {
            const tagsResponse = await rds.send(
              new RDSListTagsForResourceCommand({ ResourceName: cluster.DBClusterArn }),
            );
            if (tagsResponse.TagList) {
              clusterTags = tagsResponse.TagList.map((t) => ({ Key: t.Key, Value: t.Value }));
            }
          } catch (err) {
            log('WARN', 'Failed to get tags for RDS DB Cluster, skipping resource', {
              cluster: cluster.DBClusterIdentifier || cluster.DBClusterArn,
              error: err.message,
            });
            recordError('aws:rds:dbcluster', cluster.DBClusterArn, 'list_tags', err);
            return; // Skip processing this resource if tags fail
          }

          try {
            const maintenanceActionsCommand = new RDSDescribePendingMaintenanceActionsCommand({
              ResourceIdentifier: cluster.DBClusterArn,
            });
            const maintenanceActionsResponse = await rds.send(maintenanceActionsCommand);
            if (
              maintenanceActionsResponse.PendingMaintenanceActions &&
              maintenanceActionsResponse.PendingMaintenanceActions.length > 0 &&
              maintenanceActionsResponse.PendingMaintenanceActions[0]
                ?.PendingMaintenanceActionDetails
            ) {
              clusterPendingMaintenanceActions =
                maintenanceActionsResponse.PendingMaintenanceActions[0].PendingMaintenanceActionDetails.map(
                  (action) => ({
                    Action: action.Action,
                    AutoAppliedAfterDate: action.AutoAppliedAfterDate,
                    CurrentApplyDate: action.CurrentApplyDate,
                    ForcedApplyDate: action.ForcedApplyDate,
                    OptInStatus: action.OptInStatus,
                    Description: action.Description,
                  }),
                );
            }
          } catch (err) {
            log(
              'WARN',
              'Failed to get pending maintenance actions for RDS DB Cluster, skipping resource',
              {
                cluster: cluster.DBClusterIdentifier || cluster.DBClusterArn,
                error: err.message,
              },
            );
            recordError(
              'aws:rds:dbcluster',
              cluster.DBClusterArn,
              'describe_pending_maintenance_actions',
              err,
            );
            return; // Skip processing this resource if maintenance actions fail
          }
        }

        await push(
          {
            ResourceType: 'aws:rds:dbcluster',
            DBClusterIdentifier: cluster.DBClusterIdentifier,
            DBClusterArn: cluster.DBClusterArn,
            Engine: cluster.Engine,
            EngineVersion: cluster.EngineVersion,
            Status: cluster.Status,
            PreferredMaintenanceWindow: cluster.PreferredMaintenanceWindow,
            DBClusterMembers: cluster.DBClusterMembers?.map((member) => ({
              DBInstanceIdentifier: member.DBInstanceIdentifier,
              IsClusterWriter: member.IsClusterWriter,
            })),
            ReadReplicaIdentifiers: cluster.ReadReplicaIdentifiers,
            AvailabilityZones: cluster.AvailabilityZones,
            MultiAZ: cluster.MultiAZ,
            DbClusterResourceId: cluster.DbClusterResourceId,
            ClusterCreateTime: cluster.ClusterCreateTime,
            EngineMode: cluster.EngineMode,
            PendingMaintenanceActions: clusterPendingMaintenanceActions,
            AutoMinorVersionUpgrade: cluster.AutoMinorVersionUpgrade,
            Tags: clusterTags,
            CertificateDetails: cluster.CertificateDetails,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting RDS DB Clusters', { region });

    log('INFO', 'Starting collection of RDS DB Instances', { region });
    const instancePaginator = paginateDescribeDBInstances(
      { client: rds },
      { MaxRecords: pageSize },
    );

    for await (const page of instancePaginator) {
      log('INFO', 'Processing RDS DB Instance page', { count: page.DBInstances?.length ?? 0 });

      await processInBatches(page.DBInstances ?? [], 3, async (db) => {
        /** @type {any[]} */
        let instancePendingMaintenanceActions = [];
        /** @type {any[]} */
        let instanceTags = [];

        if (db.DBInstanceArn) {
          try {
            const tagsResponse = await rds.send(
              new RDSListTagsForResourceCommand({ ResourceName: db.DBInstanceArn }),
            );
            if (tagsResponse.TagList) {
              instanceTags = tagsResponse.TagList.map((t) => ({ Key: t.Key, Value: t.Value }));
            }
          } catch (err) {
            log('WARN', 'Failed to get tags for RDS instance, skipping resource', {
              instance: db.DBInstanceIdentifier,
              error: err.message,
            });
            recordError('aws:rds:dbinstance', db.DBInstanceArn, 'list_tags', err);
            return; // Skip processing this resource if tags fail
          }

          try {
            const maintenanceActionsCommand = new RDSDescribePendingMaintenanceActionsCommand({
              ResourceIdentifier: db.DBInstanceArn,
            });
            const maintenanceActionsResponse = await rds.send(maintenanceActionsCommand);
            if (
              maintenanceActionsResponse.PendingMaintenanceActions &&
              maintenanceActionsResponse.PendingMaintenanceActions.length > 0 &&
              maintenanceActionsResponse.PendingMaintenanceActions[0]
                ?.PendingMaintenanceActionDetails
            ) {
              instancePendingMaintenanceActions =
                maintenanceActionsResponse.PendingMaintenanceActions[0].PendingMaintenanceActionDetails.map(
                  (action) => ({
                    Action: action.Action,
                    AutoAppliedAfterDate: action.AutoAppliedAfterDate,
                    CurrentApplyDate: action.CurrentApplyDate,
                    ForcedApplyDate: action.ForcedApplyDate,
                    OptInStatus: action.OptInStatus,
                    Description: action.Description,
                  }),
                );
            }
          } catch (err) {
            log(
              'WARN',
              'Failed to get pending maintenance actions for RDS instance, skipping resource',
              {
                instance: db.DBInstanceIdentifier,
                error: err.message,
              },
            );
            recordError(
              'aws:rds:dbinstance',
              db.DBInstanceArn,
              'describe_pending_maintenance_actions',
              err,
            );
            return; // Skip processing this resource if maintenance actions fail
          }
        }

        await push(
          {
            ResourceType: 'aws:rds:dbinstance',
            DbiResourceId: db.DbiResourceId,
            DBInstanceIdentifier: db.DBInstanceIdentifier,
            DBClusterIdentifier: db.DBClusterIdentifier,
            DBInstanceArn: db.DBInstanceArn,
            Engine: db.Engine,
            EngineVersion: db.EngineVersion,
            DBInstanceClass: db.DBInstanceClass,
            AutoMinorVersionUpgrade: db.AutoMinorVersionUpgrade,
            AvailabilityZone: db.AvailabilityZone,
            PreferredMaintenanceWindow: db.PreferredMaintenanceWindow,
            InstanceCreateTime: db.InstanceCreateTime,
            StorageType: db.StorageType,
            AllocatedStorage: db.AllocatedStorage,
            LicenseModel: db.LicenseModel, // Necessary to identify some versions
            PendingMaintenanceActions: instancePendingMaintenanceActions,
            Tags: instanceTags,
            MultiAZ: db.MultiAZ,
            ReadReplicaSourceDBInstanceIdentifier: db.ReadReplicaSourceDBInstanceIdentifier,
            ReadReplicaDBInstanceIdentifiers: db.ReadReplicaDBInstanceIdentifiers,
            BackupRetentionPeriod: db.BackupRetentionPeriod,
            DBParameterGroups: db.DBParameterGroups?.map((pg) => ({
              DBParameterGroupName: pg.DBParameterGroupName,
              ParameterApplyStatus: pg.ParameterApplyStatus,
            })),
            CertificateDetails: db.CertificateDetails,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting RDS DB Instances', { region });
    log('INFO', 'Finished collecting all RDS DB Clusters and Instances', { region });
  } catch (err) {
    log('WARN', 'Failed to collect RDS DB Clusters and Instances', { error: err.message });
    recordError('aws:rds', null, 'collect', err);
  }
};

/**
 * Collects ElastiCache serverless caches and pushes them to the queue.
 *
 * Serverless caches are patched by AWS and have no update actions, so no maintenance
 * actions are collected for them.
 *
 *  Should run before collectElasticache so its batches don't carry the service updates in meta,
 *  and so a DescribeServiceUpdates failure doesn't prevent serverless collection.
 *
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @param {ElastiCacheClient} elcClient - The ElastiCache client to use for collecting data.
 * @returns {Promise<void>}
 */
const collectElasticacheServerless = async (meta, elcClient) => {
  const region = meta.aws_region;
  log('INFO', 'Collecting ElastiCache Serverless Caches', { region });
  try {
    // MaxResults is left at the API default (50). PAGE_SIZE is clamped to the MaxRecords
    // range of the other Describe* APIs, which is not documented for this one.
    const scPaginator = paginateDescribeServerlessCaches({ client: elcClient }, {});

    for await (const scPage of scPaginator) {
      log('INFO', 'Processing ElastiCache Serverless Cache page', {
        count: scPage.ServerlessCaches?.length ?? 0,
      });

      await processInBatches(scPage.ServerlessCaches ?? [], 2, async (cache) => {
        if (!cache.ARN || !cache.ServerlessCacheName) {
          log('WARN', 'Skipping ElastiCache serverless cache due to missing ARN/name', {
            name: cache.ServerlessCacheName,
            arn: cache.ARN,
          });
          return; // Skip processing this resource
        }

        /** @type {any[]} */
        let scTags = [];
        try {
          const tagsResponse = await elcClient.send(
            new ElastiCacheListTagsForResourceCommand({ ResourceName: cache.ARN }),
          );
          if (tagsResponse.TagList) {
            scTags = tagsResponse.TagList.map((t) => ({ Key: t.Key, Value: t.Value }));
          }
        } catch (err) {
          log('WARN', 'Failed to get tags for ElastiCache serverless cache, skipping resource', {
            name: cache.ServerlessCacheName,
            error: err.message,
          });
          recordError('aws:elasticache:serverless', cache.ARN, 'list_tags', err);
          return; // Skip processing this resource if tags fail
        }

        await push(
          {
            ResourceType: 'aws:elasticache:serverless',
            ServerlessCacheName: cache.ServerlessCacheName,
            ARN: cache.ARN,
            Description: cache.Description,
            Status: cache.Status,
            Engine: cache.Engine,
            MajorEngineVersion: cache.MajorEngineVersion,
            FullEngineVersion: cache.FullEngineVersion,
            CreateTime: cache.CreateTime,
            CacheUsageLimits: cache.CacheUsageLimits,
            SnapshotRetentionLimit: cache.SnapshotRetentionLimit,
            DailySnapshotTime: cache.DailySnapshotTime,
            StorageEncryptionType: cache.StorageEncryptionType,
            NetworkType: cache.NetworkType,
            Tags: scTags,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting ElastiCache Serverless Caches', { region });
  } catch (err) {
    log('WARN', 'Failed to collect ElastiCache Serverless Caches', { error: err.message });
    recordError('aws:elasticache:serverless', null, 'collect', err);
  }
};

/**
 * Collects ElastiCache clusters and replication groups and pushes them to the queue.
 *
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @param {ElastiCacheClient} elcClient - The ElastiCache client to use for collecting data.
 * @returns {Promise<void>}
 */
const collectElasticache = async (meta, elcClient) => {
  const region = meta.aws_region;
  log('INFO', 'Collecting ElastiCache resources', { region });

  meta.aws_elasticache_service_updates = [];

  try {
    let marker;
    log('INFO', 'Fetching available ElastiCache service updates', { region });
    do {
      /** @type {import('@aws-sdk/client-elasticache').DescribeServiceUpdatesCommandOutput} */
      const serviceUpdatesResponse = await elcClient.send(
        new ElastiCacheDescribeServiceUpdatesCommand({
          ServiceUpdateStatus: ['available'],
          Marker: marker,
        }),
      );
      if (
        serviceUpdatesResponse.ServiceUpdates &&
        serviceUpdatesResponse.ServiceUpdates.length > 0
      ) {
        meta.aws_elasticache_service_updates.push(
          ...serviceUpdatesResponse.ServiceUpdates.map((su) => ({
            ServiceUpdateName: su.ServiceUpdateName,
            ServiceUpdateReleaseDate: su.ServiceUpdateReleaseDate,
            ServiceUpdateEndDate: su.ServiceUpdateEndDate,
            ServiceUpdateSeverity: su.ServiceUpdateSeverity,
            ServiceUpdateRecommendedApplyByDate: su.ServiceUpdateRecommendedApplyByDate,
            ServiceUpdateStatus: su.ServiceUpdateStatus,
            ServiceUpdateDescription: su.ServiceUpdateDescription,
            ServiceUpdateType: su.ServiceUpdateType,
            Engine: su.Engine,
            EngineVersion: su.EngineVersion,
            AutoUpdateAfterRecommendedApplyByDate: su.AutoUpdateAfterRecommendedApplyByDate,
            EstimatedUpdateTime: su.EstimatedUpdateTime,
          })),
        );
      }
      marker = serviceUpdatesResponse.Marker;
    } while (marker);
    log('INFO', 'Fetched ElastiCache service updates', {
      count: meta.aws_elasticache_service_updates.length,
      region,
    });
  } catch (err) {
    log(
      'WARN',
      'Failed to get ElastiCache service updates. Aborting ElastiCache collection for this region.',
      { region, error: err.message },
    );
    recordError('aws:elasticache', null, 'describe_service_updates', err);
    return; // Abort ElastiCache collection if failed to get service updates
  }

  log('INFO', 'Collecting ElastiCache Replication Groups', { region });
  try {
    const rgPaginator = paginateDescribeReplicationGroups(
      { client: elcClient },
      { MaxRecords: pageSize },
    );

    for await (const rgPage of rgPaginator) {
      log('INFO', 'Processing ElastiCache Replication Group page', {
        count: rgPage.ReplicationGroups?.length ?? 0,
      });

      await processInBatches(rgPage.ReplicationGroups ?? [], 2, async (rg) => {
        if (!rg.ARN || !rg.ReplicationGroupId) {
          log('WARN', 'Skipping ElastiCache Replication Group due to missing ARN/ID', {
            id: rg.ReplicationGroupId,
            arn: rg.ARN,
          });
          return; // Skip processing this resource
        }

        /** @type {any[]} */
        let rgTags = [];
        try {
          const tagsResponse = await elcClient.send(
            new ElastiCacheListTagsForResourceCommand({ ResourceName: rg.ARN }),
          );
          if (tagsResponse.TagList) {
            rgTags = tagsResponse.TagList.map((t) => ({ Key: t.Key, Value: t.Value }));
          }
        } catch (err) {
          log('WARN', 'Failed to get tags for ElastiCache Replication Group, skipping resource', {
            id: rg.ReplicationGroupId,
            error: err.message,
          });
          recordError('aws:elasticache:replicationgroup', rg.ARN, 'list_tags', err);
          return; // Skip processing this resource if tags fail
        }

        /** @type {any[]} */
        let rgMaintenanceActions = [];
        try {
          const updateActionsCommand = new ElastiCacheDescribeUpdateActionsCommand({
            ReplicationGroupIds: [rg.ReplicationGroupId],
            ServiceUpdateStatus: ['available'],
          });
          const updateActionsResponse = await elcClient.send(updateActionsCommand);
          if (
            updateActionsResponse.UpdateActions &&
            updateActionsResponse.UpdateActions.length > 0
          ) {
            rgMaintenanceActions = updateActionsResponse.UpdateActions.map((action) => ({
              ReplicationGroupId: action.ReplicationGroupId,
              CacheClusterId: action.CacheClusterId,
              ServiceUpdateName: action.ServiceUpdateName,
              ServiceUpdateReleaseDate: action.ServiceUpdateReleaseDate,
              ServiceUpdateSeverity: action.ServiceUpdateSeverity,
              ServiceUpdateStatus: action.ServiceUpdateStatus,
              ServiceUpdateRecommendedApplyByDate: action.ServiceUpdateRecommendedApplyByDate,
              ServiceUpdateType: action.ServiceUpdateType,
              UpdateActionAvailableDate: action.UpdateActionAvailableDate,
              UpdateActionStatus: action.UpdateActionStatus,
              NodesUpdated: action.NodesUpdated,
              UpdateActionStatusModifiedDate: action.UpdateActionStatusModifiedDate,
              SlaMet: action.SlaMet,
              EstimatedUpdateTime: action.EstimatedUpdateTime,
              Engine: action.Engine,
            }));
          }
        } catch (err) {
          log(
            'WARN',
            'Failed to get pending update actions for ElastiCache Replication Group, skipping resource',
            {
              id: rg.ReplicationGroupId,
              error: err.message,
            },
          );
          recordError('aws:elasticache:replicationgroup', rg.ARN, 'describe_update_actions', err);
          return; // Skip processing this resource if maintenance actions fail
        }

        let memberClusterEngineVersion = null;
        let memberClusterPreferredMaintenanceWindow = null;

        const firstMemberClusterId =
          rg.MemberClusters?.[0] || rg.NodeGroups?.[0]?.NodeGroupMembers?.[0]?.CacheClusterId;

        if (firstMemberClusterId) {
          try {
            const clusterDetailsCommand = new DescribeCacheClustersCommand({
              CacheClusterId: firstMemberClusterId,
            });
            const clusterDetailsResponse = await elcClient.send(clusterDetailsCommand);
            if (
              clusterDetailsResponse.CacheClusters &&
              clusterDetailsResponse.CacheClusters.length > 0
            ) {
              const memberCluster = clusterDetailsResponse.CacheClusters[0];
              memberClusterEngineVersion = memberCluster.EngineVersion;
              memberClusterPreferredMaintenanceWindow = memberCluster.PreferredMaintenanceWindow;
            }
          } catch (err) {
            log('WARN', 'Failed to get member cluster details, skipping resource', {
              clusterId: firstMemberClusterId,
              replicationGroupId: rg.ReplicationGroupId,
              error: err.message,
            });
            recordError('aws:elasticache:replicationgroup', rg.ARN, 'describe_cache_clusters', err);
            return; // Skip processing this resource if member cluster details fail
          }
        }

        await push(
          {
            ResourceType: 'aws:elasticache:replicationgroup',
            ReplicationGroupId: rg.ReplicationGroupId,
            ARN: rg.ARN,
            Status: rg.Status,
            Description: rg.Description,
            Engine: rg.Engine,
            EngineVersion: memberClusterEngineVersion,
            CacheNodeType: rg.CacheNodeType,
            PreferredMaintenanceWindow: memberClusterPreferredMaintenanceWindow,
            SnapshotRetentionLimit: rg.SnapshotRetentionLimit,
            SnapshotWindow: rg.SnapshotWindow,
            AutoMinorVersionUpgrade: rg.AutoMinorVersionUpgrade,
            AutomaticFailover: rg.AutomaticFailover,
            MultiAZ: rg.MultiAZ,
            ClusterEnabled: rg.ClusterEnabled,
            PendingModifiedValues: rg.PendingModifiedValues,
            NodeGroups: rg.NodeGroups?.map((ng) => ({
              NodeGroupId: ng.NodeGroupId,
              Status: ng.Status,
              NodeGroupMembers: ng.NodeGroupMembers?.map((ngm) => ({
                CacheClusterId: ngm.CacheClusterId,
                CurrentRole: ngm.CurrentRole,
              })),
            })),
            Tags: rgTags,
            MaintenanceActions: rgMaintenanceActions,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting ElastiCache Replication Groups', { region });
  } catch (err) {
    log('WARN', 'Failed to collect ElastiCache Replication Groups', { error: err.message });
    recordError('aws:elasticache:replicationgroup', null, 'collect', err);
  }

  log('INFO', 'Collecting ElastiCache Standalone Clusters', { region });
  try {
    const ccPaginator = paginateDescribeCacheClusters(
      { client: elcClient },
      {
        ShowCacheClustersNotInReplicationGroups: true,
        ShowCacheNodeInfo: true,
        MaxRecords: pageSize,
      },
    );

    for await (const ccPage of ccPaginator) {
      log('INFO', 'Processing ElastiCache Standalone Cluster page', {
        count: ccPage.CacheClusters?.length ?? 0,
      });

      await processInBatches(ccPage.CacheClusters ?? [], 2, async (cluster) => {
        if (cluster.ReplicationGroupId) {
          log('INFO', 'Skipping CacheCluster (belongs to RG)', {
            clusterId: cluster.CacheClusterId,
            replicationGroupId: cluster.ReplicationGroupId,
          });
          return; // Skip processing this resource
        }

        if (!cluster.ARN || !cluster.CacheClusterId) {
          log('WARN', 'Skipping ElastiCache standalone cluster due to missing ARN/ID', {
            id: cluster.CacheClusterId,
            arn: cluster.ARN,
          });
          return; // Skip processing this resource
        }

        /** @type {any[]} */
        let ccTags = [];
        try {
          const tagsResponse = await elcClient.send(
            new ElastiCacheListTagsForResourceCommand({ ResourceName: cluster.ARN }),
          );
          if (tagsResponse.TagList) {
            ccTags = tagsResponse.TagList.map((t) => ({ Key: t.Key, Value: t.Value }));
          }
        } catch (err) {
          log('WARN', 'Failed to get tags for ElastiCache standalone cluster, skipping resource', {
            id: cluster.CacheClusterId,
            error: err.message,
          });
          recordError('aws:elasticache:cluster', cluster.ARN, 'list_tags', err);
          return; // Skip processing this resource if tags fail
        }

        /** @type {any[]} */
        let ccMaintenanceActions = [];
        try {
          const updateActionsCommand = new ElastiCacheDescribeUpdateActionsCommand({
            CacheClusterIds: [cluster.CacheClusterId],
            ServiceUpdateStatus: ['available'],
          });
          const updateActionsResponse = await elcClient.send(updateActionsCommand);
          if (
            updateActionsResponse.UpdateActions &&
            updateActionsResponse.UpdateActions.length > 0
          ) {
            ccMaintenanceActions = updateActionsResponse.UpdateActions.map((action) => ({
              ReplicationGroupId: action.ReplicationGroupId,
              CacheClusterId: action.CacheClusterId,
              ServiceUpdateName: action.ServiceUpdateName,
              ServiceUpdateReleaseDate: action.ServiceUpdateReleaseDate,
              ServiceUpdateSeverity: action.ServiceUpdateSeverity,
              ServiceUpdateStatus: action.ServiceUpdateStatus,
              ServiceUpdateRecommendedApplyByDate: action.ServiceUpdateRecommendedApplyByDate,
              ServiceUpdateType: action.ServiceUpdateType,
              UpdateActionAvailableDate: action.UpdateActionAvailableDate,
              UpdateActionStatus: action.UpdateActionStatus,
              NodesUpdated: action.NodesUpdated,
              UpdateActionStatusModifiedDate: action.UpdateActionStatusModifiedDate,
              SlaMet: action.SlaMet,
              EstimatedUpdateTime: action.EstimatedUpdateTime,
              Engine: action.Engine,
            }));
          }
        } catch (err) {
          log(
            'WARN',
            'Failed to get pending update actions for ElastiCache standalone cluster, skipping resource',
            {
              id: cluster.CacheClusterId,
              error: err.message,
            },
          );
          recordError('aws:elasticache:cluster', cluster.ARN, 'describe_update_actions', err);
          return; // Skip processing this resource if maintenance actions fail
        }

        await push(
          {
            ResourceType: 'aws:elasticache:cluster',
            CacheClusterId: cluster.CacheClusterId,
            CacheClusterStatus: cluster.CacheClusterStatus,
            ARN: cluster.ARN,
            Engine: cluster.Engine,
            EngineVersion: cluster.EngineVersion,
            CacheNodeType: cluster.CacheNodeType,
            NumCacheNodes: cluster.NumCacheNodes,
            PreferredMaintenanceWindow: cluster.PreferredMaintenanceWindow,
            CacheClusterCreateTime: cluster.CacheClusterCreateTime,
            ReplicationGroupId: cluster.ReplicationGroupId,
            PreferredAvailabilityZone: cluster.PreferredAvailabilityZone,
            AutoMinorVersionUpgrade: cluster.AutoMinorVersionUpgrade,
            PendingModifiedValues: cluster.PendingModifiedValues,
            CacheParameterGroupName: cluster.CacheParameterGroup?.CacheParameterGroupName,
            ParameterApplyStatus: cluster.CacheParameterGroup?.ParameterApplyStatus,
            SnapshotRetentionLimit: cluster.SnapshotRetentionLimit,
            SnapshotWindow: cluster.SnapshotWindow,
            Tags: ccTags,
            MaintenanceActions: ccMaintenanceActions,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting ElastiCache Standalone Clusters', { region });
  } catch (err) {
    log('WARN', 'Failed to collect ElastiCache Standalone Clusters', { error: err.message });
    recordError('aws:elasticache:cluster', null, 'collect', err);
  }
  log('INFO', 'Finished collecting all ElastiCache resources', { region });
};

/**
 * Collects Lambda functions and pushes them to the queue.
 *
 * @param {CollectorMeta} meta - Metadata to include in the message.
 * @param {LambdaClient} lambda - The Lambda client to use for collecting data.
 * @returns {Promise<void>}
 */
const collectLambda = async (meta, lambda) => {
  const region = meta.aws_region;
  log('INFO', 'Collecting Lambda Functions', { region });
  try {
    const paginator = paginateListFunctions({ client: lambda }, { MaxItems: pageSize });

    for await (const page of paginator) {
      log('INFO', 'Processing Lambda Function page', { count: page.Functions?.length ?? 0 });

      await processInBatches(page.Functions ?? [], 8, async (fn) => {
        /** @type {any[]} */
        let functionTags = [];

        if (fn.FunctionArn) {
          try {
            const tagsResponse = await lambda.send(
              new LambdaListTagsCommand({ Resource: fn.FunctionArn }),
            );
            if (tagsResponse.Tags) {
              functionTags = Object.entries(tagsResponse.Tags).map(([key, value]) => ({
                Key: key,
                Value: value,
              }));
            }
          } catch (err) {
            log('WARN', 'Failed to get tags for Lambda function, skipping resource', {
              functionName: fn.FunctionName,
              error: err.message,
            });
            recordError('aws:lambda:function', fn.FunctionArn, 'list_tags', err);
            return; // Skip processing this resource if tags fail
          }
        }

        await push(
          {
            ResourceType: 'aws:lambda:function',
            FunctionName: fn.FunctionName,
            FunctionArn: fn.FunctionArn,
            Runtime: fn.Runtime,
            Description: fn.Description,
            MemorySize: fn.MemorySize,
            LastModified: fn.LastModified,
            MasterArn: fn.MasterArn,
            Layers: fn.Layers,
            State: fn.State,
            StateReason: fn.StateReason,
            StateReasonCode: fn.StateReasonCode,
            LastUpdateStatus: fn.LastUpdateStatus,
            LastUpdateStatusReason: fn.LastUpdateStatusReason,
            LastUpdateStatusReasonCode: fn.LastUpdateStatusReasonCode,
            PackageType: fn.PackageType,
            Architectures: fn.Architectures,
            Tags: functionTags,
          },
          meta,
        );
      });
    }
    log('INFO', 'Finished collecting Lambda Functions', { region });
  } catch (err) {
    log('WARN', 'Failed to collect Lambda Functions', { error: err.message });
    recordError('aws:lambda:function', null, 'collect', err);
  }
};

/**
 * Initializes AWS clients for the specified region.
 * @param {string} region - The AWS region to initialize clients for.
 * */
const initializeClients = (region) => {
  if (!ssmClient) {
    log('INFO', 'Initializing SSMClient', { region });
    ssmClient = new SSMClient({ region });
  }
  if (!rdsClient) {
    log('INFO', 'Initializing RDSClient', { region });
    rdsClient = new RDSClient({ region });
  }
  if (!elasticacheClient) {
    log('INFO', 'Initializing ElastiCacheClient', { region });
    elasticacheClient = new ElastiCacheClient({ region });
  }
  if (!lambdaClient) {
    log('INFO', 'Initializing LambdaClient', { region });
    lambdaClient = new LambdaClient({ region });
  }
};

/**
 * Retrieves the HMAC secret from SSM Parameter Store.
 * @returns {Promise<string|null>} The HMAC secret, or null if retrieval fails.
 * */
async function getHmacSecret() {
  if (hmacSecret) {
    return hmacSecret;
  }

  if (!SSM_PARAM_NAME_HMAC_SECRET) {
    log('WARN', 'SSM_PARAM_NAME_HMAC_SECRET environment variable not set');
    return null;
  }

  try {
    const command = new GetParameterCommand({
      Name: SSM_PARAM_NAME_HMAC_SECRET,
      WithDecryption: true, // Required for SecureString
    });
    const response = await ssmClient.send(command);
    if (response.Parameter && response.Parameter.Value) {
      hmacSecret = response.Parameter.Value;
      return hmacSecret;
    } else {
      log('WARN', 'SSM Parameter not found or has no value', {
        paramName: SSM_PARAM_NAME_HMAC_SECRET,
      });
      return null;
    }
  } catch (err) {
    log('WARN', 'Failed to retrieve secret from SSM Parameter Store', {
      paramName: SSM_PARAM_NAME_HMAC_SECRET,
      error: err.message,
    });
    return null;
  }
}

/**
 * AWS Lambda handler function.
 * @param {import("aws-lambda").ScheduledEvent} _ - The EventBridge scheduled event (unused)
 * @param {import("aws-lambda").Context} context - The Lambda context object
 * @returns {Promise<void>}
 * */
export const handler = async (_, context) => {
  currentContext = context; // Reset context for this run

  log('INFO', 'Starting collector run', { awsRequestId: context.awsRequestId });

  // Check required environment variables
  if (!WORKSPACE_ID) {
    log('WARN', 'Missing required environment variable: WORKSPACE_ID. Collector will exit.');
    return;
  }

  if (!SSM_PARAM_NAME_HMAC_SECRET) {
    log(
      'WARN',
      'Missing required environment variable: SSM_PARAM_NAME_HMAC_SECRET. Collector will exit.',
    );
    return;
  }

  if (!COLLECTOR_DATA_ENDPOINT) {
    log(
      'WARN',
      'Missing required environment variable: COLLECTOR_DATA_ENDPOINT. Collector will exit.',
    );
    return;
  }

  if (!INSTALLATION_ID) {
    log('WARN', 'Missing required environment variable: INSTALLATION_ID. Collector will exit.');
    return;
  }

  // Extract region and account ID from the Lambda ARN
  const arnParts = context.invokedFunctionArn.split(':');
  const region = arnParts[3];
  const accountId = arnParts[4];

  initializeClients(region);

  // Resolve the HMAC secret before scanning anything. Without it no batch can be
  // published, so there is no point spending minutes collecting resources.
  const secret = await getHmacSecret();
  if (!secret) {
    log('WARN', 'HMAC secret is not available. Collector will exit.');
    return;
  }

  // Set latest BATCH_SIZE and PAGE_SIZE
  batchSize = parseIntEnv('BATCH_SIZE', DEFAULT_BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE);
  pageSize = parseIntEnv('PAGE_SIZE', DEFAULT_PAGE_SIZE, MIN_PAGE_SIZE, MAX_PAGE_SIZE);

  /** @type {CollectorMeta} */
  const meta = {
    message_id: context.awsRequestId,
    collector_version: COLLECTOR_VERSION,
    cf_template_version: CF_TEMPLATE_VERSION,
    workspace_id: WORKSPACE_ID,
    installation_id: INSTALLATION_ID,
    aws_account_id: accountId,
    aws_region: region,
    aws_elasticache_service_updates: [],
    errors: /** @type {CollectorError[]} */ ([]),
    errors_truncated: false,
    timestamp: new Date().toISOString(),
  };

  log('INFO', 'Run Configuration', { region, accountId, batchSize, pageSize });

  // Clear queue, errors, and reset batch counter at the start of each invocation (important!)
  queue = [];
  collectionErrors = [];
  batchCounter = 0;

  try {
    await collectRDS(meta, rdsClient);
    await collectLambda(meta, lambdaClient);
    await collectElasticacheServerless(meta, elasticacheClient);
    await collectElasticache(meta, elasticacheClient);

    // Final, unconditional publish call.
    // This sends any remaining items in the queue, OR an empty heartbeat if the queue is empty.
    log('INFO', 'Collector run finished. Publishing final payload/heartbeat', {
      queueLength: queue.length,
      errorsCount: collectionErrors.length,
    });

    await publishBatch(meta);

    log('INFO', 'Successfully finished collector run');
  } catch (error) {
    // This top-level catch ensures the Lambda function does not exit with a failure.
    // Errors are logged as warnings within the functions they occur in.
    // The PulseOwl backend will report any issues to the user.
    log('WARN', 'Collector run finished with a non-critical error', { error: error.message });
  }
};
