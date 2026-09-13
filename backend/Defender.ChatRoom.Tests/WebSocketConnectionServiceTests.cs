using System.Net.WebSockets;
using Defender.ChatRoom.Services;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class WebSocketConnectionServiceTests
{
    [Fact]
    public void RemoveConnection_WithExpectedSocket_RemovesAndReturnsTrue()
    {
        var sut = new WebSocketConnectionService();
        var ws = new FakeWebSocket();
        sut.AddConnection("conn1", ws);

        var removed = sut.RemoveConnection("conn1", ws);

        Assert.True(removed);
        Assert.Null(sut.GetConnection("conn1"));
    }

    [Fact]
    public void RemoveConnection_WithStaleSocket_DoesNotRemoveNewerConnection()
    {
        var sut = new WebSocketConnectionService();
        var staleWs = new FakeWebSocket();
        var newWs = new FakeWebSocket();
        sut.AddConnection("conn1", staleWs);
        sut.AddConnection("conn1", newWs);

        var removed = sut.RemoveConnection("conn1", staleWs);

        Assert.False(removed);
        Assert.Same(newWs, sut.GetConnection("conn1"));
    }

    [Fact]
    public void IsCurrentConnection_ReflectsRegisteredSocket()
    {
        var sut = new WebSocketConnectionService();
        var staleWs = new FakeWebSocket();
        var newWs = new FakeWebSocket();
        sut.AddConnection("conn1", staleWs);
        sut.AddConnection("conn1", newWs);

        Assert.False(sut.IsCurrentConnection("conn1", staleWs));
        Assert.True(sut.IsCurrentConnection("conn1", newWs));
    }

    [Fact]
    public async Task ConcurrentReplacement_ClosesMaplessSocketBeforeHandlerCanRemainOpen()
    {
        var sut = new WebSocketConnectionService();
        var original = new FakeWebSocket();
        var firstReplacement = new FakeWebSocket();
        var secondReplacement = new FakeWebSocket();
        using var replacementBarrier = new Barrier(2);

        sut.AddConnection("conn1", original);

        static async Task ReplaceFromRequestAsync(
            WebSocketConnectionService service,
            string connectionId,
            WebSocket replacement,
            Barrier barrier)
        {
            var existing = service.GetConnection(connectionId);
            barrier.SignalAndWait();
            if (existing != null)
            {
                await existing.CloseAsync(WebSocketCloseStatus.NormalClosure, "Replaced", CancellationToken.None);
                service.RemoveConnection(connectionId, existing);
            }

            service.AddConnection(connectionId, replacement);
        }

        await Task.WhenAll(
            Task.Run(() => ReplaceFromRequestAsync(sut, "conn1", firstReplacement, replacementBarrier)),
            Task.Run(() => ReplaceFromRequestAsync(sut, "conn1", secondReplacement, replacementBarrier)));

        var current = sut.GetConnection("conn1");
        Assert.NotNull(current);
        Assert.Equal(WebSocketState.Open, current.State);
        Assert.True(ReferenceEquals(current, firstReplacement) || ReferenceEquals(current, secondReplacement));
        var maplessReplacement = ReferenceEquals(current, firstReplacement) ? secondReplacement : firstReplacement;
        Assert.NotEqual(WebSocketState.Open, maplessReplacement.State);
    }

    [Fact]
    public async Task SendIfCurrentAsync_RejectsStaleSnapshotAfterReplacement()
    {
        var sut = new WebSocketConnectionService();
        var staleWs = new FakeWebSocket();
        var replacementWs = new FakeWebSocket();
        var sendInvoked = false;

        sut.AddConnection("conn1", staleWs);
        var snapshot = sut.GetConnection("conn1");
        Assert.Same(staleWs, snapshot);
        sut.AddConnection("conn1", replacementWs);

        var sent = await sut.SendIfCurrentAsync(
            "conn1",
            snapshot!,
            _ =>
            {
                sendInvoked = true;
                return Task.CompletedTask;
            });

        Assert.False(sent);
        Assert.False(sendInvoked);
    }

    [Fact]
    public async Task SendIfCurrentAsync_ReleasesIdentityGateWhenSocketSendNeverCompletes()
    {
        var sut = new WebSocketConnectionService(TimeSpan.FromMilliseconds(50));
        var messageService = new WebSocketMessageService(TimeSpan.FromMilliseconds(50));
        var staleWs = new NeverCompletingWebSocket();
        var replacementWs = new FakeWebSocket();
        sut.AddConnection("conn1", staleWs);

        var sendTask = sut.SendIfCurrentAsync(
            "conn1",
            staleWs,
            cancellationToken => messageService.SendMessageAsync(
                staleWs,
                new { type = "offer" },
                cancellationToken));
        await staleWs.SendStarted.Task.WaitAsync(TimeSpan.FromSeconds(1));

        var replacementTask = Task.Run(() => sut.AddConnection("conn1", replacementWs));
        var replacementCompleted = false;
        try
        {
            await replacementTask.WaitAsync(TimeSpan.FromMilliseconds(250));
            replacementCompleted = true;
        }
        finally
        {
            staleWs.ReleaseAll();
            await sendTask;
            await replacementTask;
        }

        Assert.True(replacementCompleted);
        Assert.Same(replacementWs, sut.GetConnection("conn1"));
        Assert.True(staleWs.SendCanceled.Task.IsCompleted);
    }
}
