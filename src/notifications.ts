import type { OpenAPI } from './openapi/api.generated.js';
import { ApiError, TransportError, type RequestOptions } from './openapi/client.js';

export interface CheckFeishuReadinessInput {
  recipientUserIds?: string[];
}

export interface FeishuRecipientReadiness {
  userId: string;
  ready: boolean;
}

export interface FeishuReadinessResult {
  featureAvailable: boolean;
  workspaceReady: boolean;
  reason: string;
  recipients: FeishuRecipientReadiness[];
}

const HOSTED_APP_KEY_ROUTE_FORBIDDEN = 'hosted_app_key_route_forbidden';

const isYes = (value: number | bigint | undefined): boolean => value === 1 || value === 1n;

function isFeishuReadinessUnsupportedError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err instanceof TransportError) return false;
  if (err.status === 404) return true;
  if (err.status === 403) {
    return (err.errorCode?.includes(HOSTED_APP_KEY_ROUTE_FORBIDDEN) ?? false) ||
      err.msg.includes(HOSTED_APP_KEY_ROUTE_FORBIDDEN) ||
      err.message.includes(HOSTED_APP_KEY_ROUTE_FORBIDDEN);
  }
  return false;
}

export function bindNotificationsClient(notifications: OpenAPI['notifications']) {
  return Object.freeze({
    ...notifications,
    async checkFeishuReadiness(
      input: CheckFeishuReadinessInput = {},
      options?: RequestOptions,
    ): Promise<FeishuReadinessResult> {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('Feishu readiness input must be an object');
      }
      try {
        const response = await notifications.feishu.readiness(input, options);
        return {
          featureAvailable: isYes(response.featureAvailable),
          workspaceReady: isYes(response.workspaceReady),
          reason: typeof response.reason === 'string' ? response.reason : '',
          recipients: Array.isArray(response.recipients)
            ? response.recipients.map(item => ({
                userId: item.userId,
                ready: isYes(item.ready),
              }))
            : [],
        };
      } catch (err) {
        if (isFeishuReadinessUnsupportedError(err)) {
          return {
            featureAvailable: false,
            workspaceReady: false,
            reason: 'not_supported',
            recipients: [],
          };
        }
        throw err;
      }
    },
  });
}
