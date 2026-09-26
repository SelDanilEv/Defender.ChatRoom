import { AppReloadService } from './app-reload.service';

class TestableAppReloadService extends AppReloadService {
  loadCount = 0;

  protected override loadFreshApp(): void {
    this.loadCount++;
  }
}

describe('AppReloadService', () => {
  const markerKey = 'chatroom.reloadedForProtocol';

  beforeEach(() => sessionStorage.removeItem(markerKey));
  afterEach(() => sessionStorage.removeItem(markerKey));

  it('reloadOnceForLatestVersion_FirstCall_LoadsFreshApp', () => {
    const service = new TestableAppReloadService();

    expect(service.reloadOnceForLatestVersion()).toBeTrue();
    expect(service.loadCount).toBe(1);
  });

  it('reloadOnceForLatestVersion_AfterReloadForSameProtocol_DoesNotLoop', () => {
    const service = new TestableAppReloadService();
    service.reloadOnceForLatestVersion();

    expect(service.reloadOnceForLatestVersion()).toBeFalse();
    expect(service.loadCount).toBe(1);
  });
});
