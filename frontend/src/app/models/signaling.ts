export const SELF_PARTICIPANT_ID = 'self';

// Bump together with SignalingService.MinimumClientProtocol to force stale tabs to reload.
export const SIGNALING_PROTOCOL_VERSION = 4;
export const CLIENT_OUTDATED_ERROR_CODE = 'client-outdated';
export const SESSION_REPLACED_CLOSE_CODE = 4001;
// Any code other than 1000/1001 keeps the participant in the room for the server's grace period.
export const ABANDONED_SOCKET_CLOSE_CODE = 4000;

export type SignalingMessage = Record<string, unknown> & { type: string };

export interface ParticipantInfo {
  id: string;
  name: string;
  muted: boolean;
}
