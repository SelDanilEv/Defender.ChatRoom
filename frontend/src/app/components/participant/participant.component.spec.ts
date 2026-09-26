import { TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';

import { ParticipantComponent } from './participant.component';

describe('ParticipantComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ParticipantComponent, TranslateModule.forRoot()],
    }).compileComponents();
  });

  function createComponent(inputs: { name: string; muted: boolean; isSelf: boolean; speaking?: boolean }) {
    const fixture = TestBed.createComponent(ParticipantComponent);
    fixture.componentRef.setInput('name', inputs.name);
    fixture.componentRef.setInput('muted', inputs.muted);
    fixture.componentRef.setInput('isSelf', inputs.isSelf);
    if (inputs.speaking !== undefined) fixture.componentRef.setInput('speaking', inputs.speaking);
    fixture.detectChanges();
    return fixture;
  }

  it('adds participant-card-speaking class only when speaking is true', () => {
    const speakingFixture = createComponent({ name: 'Alice', muted: false, isSelf: false, speaking: true });
    const speakingCard = speakingFixture.nativeElement.querySelector('.participant-card');
    expect(speakingCard.classList.contains('participant-card-speaking')).toBeTrue();

    const silentFixture = createComponent({ name: 'Alice', muted: false, isSelf: false, speaking: false });
    const silentCard = silentFixture.nativeElement.querySelector('.participant-card');
    expect(silentCard.classList.contains('participant-card-speaking')).toBeFalse();
  });

  it('defaults speaking to false when the input is not provided', () => {
    const fixture = createComponent({ name: 'Alice', muted: false, isSelf: false });
    const card = fixture.nativeElement.querySelector('.participant-card');
    expect(card.classList.contains('participant-card-speaking')).toBeFalse();
  });

  it('shows the Speaking status label when unmuted and speaking', () => {
    const fixture = createComponent({ name: 'Alice', muted: false, isSelf: false, speaking: true });
    const status = fixture.nativeElement.querySelector('.participant-status');
    expect(status.textContent).toContain('room.speaking');
    expect(status.textContent).not.toContain('room.micOn');
  });

  it('shows the room.micOn status label when unmuted and not speaking', () => {
    const fixture = createComponent({ name: 'Alice', muted: false, isSelf: false, speaking: false });
    const status = fixture.nativeElement.querySelector('.participant-status');
    expect(status.textContent).toContain('room.micOn');
    expect(status.textContent).not.toContain('room.speaking');
  });

  it('shows the Muted status label regardless of speaking input', () => {
    const mutedSpeakingFixture = createComponent({ name: 'Alice', muted: true, isSelf: false, speaking: true });
    const mutedSpeakingStatus = mutedSpeakingFixture.nativeElement.querySelector('.participant-status');
    expect(mutedSpeakingStatus.textContent).toContain('room.muted');
    expect(mutedSpeakingStatus.textContent).not.toContain('room.speaking');
    expect(mutedSpeakingStatus.textContent).not.toContain('room.micOn');

    const mutedSilentFixture = createComponent({ name: 'Alice', muted: true, isSelf: false, speaking: false });
    const mutedSilentStatus = mutedSilentFixture.nativeElement.querySelector('.participant-status');
    expect(mutedSilentStatus.textContent).toContain('room.muted');
  });
});
