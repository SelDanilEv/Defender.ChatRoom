export function logMicEvent(event: string): void {
  console.info('[mic]', event, {
    visibilityState: document.visibilityState,
    at: new Date().toISOString()
  });
}
