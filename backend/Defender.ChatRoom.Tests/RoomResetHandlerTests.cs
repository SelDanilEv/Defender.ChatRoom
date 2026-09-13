using System.Net.WebSockets;
using System.Text;
using Defender.ChatRoom.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class RoomResetHandlerTests
{
    [Theory]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("123")]
    [InlineData("true")]
    [InlineData("{\"passphrase\":123}")]
    [InlineData("{\"passphrase\":true}")]
    [InlineData("{\"passphrase\":[]}")]
    [InlineData("{\"passphrase\":null}")]
    public async Task HandleAsync_RejectsWrongPassphraseJsonKindsWithoutReset(string body)
    {
        var context = CreateContext();
        context.RoomService.AddParticipant("target", "Alice", false);

        var result = await context.Handler.HandleAsync(CreateJsonContext(body));

        var response = Assert.IsAssignableFrom<IStatusCodeHttpResult>(result);
        Assert.Equal(StatusCodes.Status400BadRequest, response.StatusCode);
        Assert.Equal("Alice", context.RoomService.GetParticipant("target")?.Name);
        Assert.Empty(context.Target.SentTextMessages);
        Assert.Equal(WebSocketState.Open, context.Target.State);
    }

    [Fact]
    public async Task HandleAsync_DoesNotSendResetToTargetReplacedBetweenSnapshotAndSend()
    {
        var context = CreateContext();
        var replacement = new FakeWebSocket();
        var stale = new ReplacingStateWebSocket(
            () => context.ConnectionService.AddConnection("target", replacement));
        context.ConnectionService.AddConnection("target", stale);
        context.RoomService.AddParticipant("target", "Alice", false);

        var result = await context.Handler.HandleAsync(CreateJsonContext("{\"passphrase\":\"secret\"}"));

        Assert.IsAssignableFrom<IStatusCodeHttpResult>(result);
        Assert.Same(replacement, context.ConnectionService.GetConnection("target"));
        Assert.Empty(stale.SentTextMessages);
        Assert.Empty(replacement.SentTextMessages);
        Assert.Equal(WebSocketState.Open, replacement.State);
    }

    [Fact]
    public async Task HandleAsync_ReleasesTargetGateWhenResetCloseNeverCompletes()
    {
        var roomService = new RoomService();
        var connectionService = new WebSocketConnectionService(TimeSpan.FromMilliseconds(50));
        var messageService = new WebSocketMessageService(TimeSpan.FromMilliseconds(50));
        var handler = new RoomResetHandler(
            Options.Create(new RoomOptions { Passphrase = "secret" }),
            connectionService,
            roomService,
            messageService,
            new CryptographyService());
        var stale = new NeverCompletingWebSocket { ShouldBlockSend = _ => false };
        connectionService.AddConnection("target", stale);
        roomService.AddParticipant("target", "Alice", false);

        var resetTask = handler.HandleAsync(CreateJsonContext("{\"passphrase\":\"secret\"}"));
        await stale.CloseStarted.Task.WaitAsync(TimeSpan.FromSeconds(1));

        var replacement = new FakeWebSocket();
        var replacementTask = Task.Run(() => connectionService.AddConnection("target", replacement));
        var replacementCompleted = false;
        try
        {
            await replacementTask.WaitAsync(TimeSpan.FromMilliseconds(250));
            replacementCompleted = true;
        }
        finally
        {
            stale.ReleaseAll();
            await resetTask;
            await replacementTask;
        }

        Assert.True(replacementCompleted);
        Assert.Same(replacement, connectionService.GetConnection("target"));
        Assert.True(stale.CloseCanceled.Task.IsCompleted);
        Assert.Single(stale.SentTextMessages, message => message.Contains("\"type\":\"kicked\""));
    }

    private static DefaultHttpContext CreateJsonContext(string body)
    {
        var context = new DefaultHttpContext();
        context.Request.ContentType = "application/json";
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
        return context;
    }

    private static TestContext CreateContext()
    {
        var roomService = new RoomService();
        var connectionService = new WebSocketConnectionService();
        var messageService = new WebSocketMessageService();
        var handler = new RoomResetHandler(
            Options.Create(new RoomOptions { Passphrase = "secret" }),
            connectionService,
            roomService,
            messageService,
            new CryptographyService());
        var target = new FakeWebSocket();
        connectionService.AddConnection("target", target);
        return new TestContext(handler, target, roomService, connectionService);
    }

    private sealed record TestContext(
        RoomResetHandler Handler,
        FakeWebSocket Target,
        RoomService RoomService,
        WebSocketConnectionService ConnectionService);

    private sealed class ReplacingStateWebSocket : FakeWebSocket
    {
        private readonly Action replace;
        private int stateRead;

        public ReplacingStateWebSocket(Action replace)
        {
            this.replace = replace;
        }

        public override WebSocketState State
        {
            get
            {
                if (Interlocked.Exchange(ref stateRead, 1) == 0)
                {
                    replace();
                }

                return WebSocketState.Open;
            }
        }
    }
}
