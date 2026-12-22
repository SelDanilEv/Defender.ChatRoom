export const SELF_PARTICIPANT_ID = 'self';

// Bump together with SignalingService.MinimumClientProtocol to force stale tabs to reload.
export const SIGNALING_PROTOCOL_VERSION = 3;
export const CLIENT_OUTDATED_ERROR_CODE = 'client-outdated';
export const SESSION_REPLACED_CLOSE_CODE = 4001;

export type SignalingMessage = Record<string, unknown> & { type: string };

export interface ParticipantInfo {
  id: string;
  name: string;
  muted: boolean;
}
