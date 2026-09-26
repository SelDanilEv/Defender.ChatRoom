export const SELF_PARTICIPANT_ID = 'self';

export type SignalingMessage = Record<string, unknown> & { type: string };

export interface ParticipantInfo {
  id: string;
  name: string;
  muted: boolean;
}
