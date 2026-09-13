using Defender.ChatRoom.Services;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class WebSocketMessageServiceTests
{
    [Fact]
    public async Task ConcurrentSends_ToSameSocket_AreSerialized()
    {
        var sut = new WebSocketMessageService();
        var ws = new FakeWebSocket { SendDelay = TimeSpan.FromMilliseconds(50) };

        var tasks = Enumerable.Range(0, 10)
            .Select(i => sut.SendMessageAsync(ws, new { type = "ice", index = i }))
            .ToArray();

        await Task.WhenAll(tasks);

        Assert.Equal(1, ws.MaxObservedConcurrentSends);
        Assert.Equal(10, ws.CompletedSendCount);
    }

    [Fact]
    public async Task ConcurrentRawAndMessageSends_ToSameSocket_AreSerialized()
    {
        var sut = new WebSocketMessageService();
        var ws = new FakeWebSocket { SendDelay = TimeSpan.FromMilliseconds(30) };

        var pingTasks = Enumerable.Range(0, 5)
            .Select(_ => sut.SendRawAsync(ws, "ping", CancellationToken.None));
        var messageTasks = Enumerable.Range(0, 5)
            .Select(i => sut.SendMessageAsync(ws, new { type = "offer", index = i }));

        await Task.WhenAll(pingTasks.Concat(messageTasks));

        Assert.Equal(1, ws.MaxObservedConcurrentSends);
        Assert.Equal(10, ws.CompletedSendCount);
    }
}
