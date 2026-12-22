using System.Net.WebSockets;
using System.Text;
using Defender.ChatRoom.Models;
using Defender.ChatRoom.Services;
using Microsoft.Extensions.Options;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class WebSocketHandlerServiceTests
{
    private sealed class BlockingKickWebSocket : FakeWebSocket
    {
        public TaskCompletionSource<bool> KickStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> KickFinished { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> ReleaseKick { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> AllowReceive { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async Task<WebSocketReceiveResult> ReceiveAsync(
            ArraySegment<byte> buffer,
            CancellationToken cancellationToken)
        {
            await AllowReceive.Task.WaitAsync(cancellationToken);
            return await base.ReceiveAsync(buffer, cancellationToken);
        }

        public override async Task SendAsync(
            ArraySegment<byte> buffer,
            WebSocketMessageType messageType,
            bool endOfMessage,
            CancellationToken cancellationToken)
        {
            var text = messageType == WebSocketMessageType.Text
                ? Encoding.UTF8.GetString(buffer.Array!, buffer.Offset, buffer.Count)
                : null;
            if (text?.Contains("\"type\":\"kicked\"", StringComparison.Ordinal) == true)
            {
                KickStarted.TrySetResult(true);
                try
                {
                    await ReleaseKick.Task.WaitAsync(cancellationToken);
                }
                finally
                {
                    KickFinished.TrySetResult(true);
                }
            }

            await base.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
        }
    }

    private static WebSocketHandlerService CreateSut(
        WebSocketConnectionService connectionService,
        RoomService roomService,
        out SignalingService signalingService,
        RoomOptions? options = null)
    {
        var roomOptions = Options.Create(options ?? new RoomOptions());
        var messageService = new WebSocketMessageService();
        var broadcastService = new BroadcastService(connectionService, roomService, messageService);
        signalingService = new SignalingService(
            roomService,
            connectionService,
            new ChallengeService(),
            new CryptographyService(),
            messageService,
            broadcastService,
            roomOptions);

        var disconnectGraceService = new DisconnectGraceService(roomService, broadcastService, roomOptions);

        return new WebSocketHandlerService(
            signalingService,
            roomService,
            connectionService,
            roomOptions,
            messageService,
            disconnectGraceService);
    }

    private static (WebSocketHandlerService Sut, RoomService RoomService, WebSocketConnectionService ConnectionService) CreateSutWithServices(
        RoomOptions? options = null)
    {
        var connectionService = new WebSocketConnectionService();
        var roomService = new RoomService();
        var sut = CreateSut(connectionService, roomService, out _, options);
        return (sut, roomService, connectionService);
    }

    private static string CreateJoinPayload(int byteLength)
    {
        const string prefix = "{\"type\":\"join\",\"name\":\"Alice\",\"muted\":false,\"protocol\":4,\"padding\":\"";
        const string suffix = "\"}";
        var paddingLength = byteLength - Encoding.UTF8.GetByteCount(prefix) - Encoding.UTF8.GetByteCount(suffix);
        Assert.True(paddingLength >= 0);
        var payload = prefix + new string('x', paddingLength) + suffix;
        Assert.Equal(byteLength, Encoding.UTF8.GetByteCount(payload));
        return payload;
    }

    [Fact]
    public async Task HandleWebSocketAsync_ReassemblesFragmentedText_AndDispatchesOnce()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueTextFrame("{\"type\":\"join\",\"name\":", endOfMessage: false);
        ws.EnqueueTextFrame("\"Alice\",\"muted\":false,\"protocol\":4}", endOfMessage: true);
        ws.EnqueueCloseFrame();

        await sut.HandleWebSocketAsync("conn1", ws);

        Assert.Single(ws.SentTextMessages, message => message.Contains("\"type\":\"joined\""));
        Assert.Equal("Alice", roomService.GetParticipant("conn1")?.Name);
    }

    [Fact]
    public async Task HandleWebSocketAsync_AcceptsPayloadAtMaxMessageBytes()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueTextFrame(CreateJoinPayload(64 * 1024));
        ws.EnqueueCloseFrame();

        await sut.HandleWebSocketAsync("conn1", ws);

        Assert.Single(ws.SentTextMessages, message => message.Contains("\"type\":\"joined\""));
        Assert.Equal("Alice", roomService.GetParticipant("conn1")?.Name);
    }

    [Fact]
    public async Task HandleWebSocketAsync_ClosesWithMessageTooBigBeforeDispatch()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueTextFrame(CreateJoinPayload(64 * 1024 + 1));

        await sut.HandleWebSocketAsync("conn1", ws);

        Assert.DoesNotContain(ws.SentTextMessages, message => message.Contains("\"type\":\"joined\""));
        Assert.Null(roomService.GetParticipant("conn1"));
        Assert.Equal(WebSocketCloseStatus.MessageTooBig, ws.CapturedCloseStatus);
    }

    [Fact]
    public async Task HandleWebSocketAsync_RejectsBinaryWithoutJsonParsing()
    {
        var (sut, _, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueBinaryFrame(Encoding.UTF8.GetBytes("not json"));
        ws.EnqueueCloseFrame();

        await sut.HandleWebSocketAsync("conn1", ws);

        var errors = ws.SentTextMessages.Where(message => message.Contains("\"type\":\"error\""));
        Assert.Single(errors);
        Assert.DoesNotContain("Invalid JSON", errors.Single());
    }

    [Fact]
    public async Task HandleWebSocketAsync_StopsOnCloseFrame()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueCloseFrame();

        await sut.HandleWebSocketAsync("conn1", ws);

        Assert.Empty(ws.SentTextMessages);
        Assert.Null(roomService.GetParticipant("conn1"));
    }

    [Fact]
    public async Task HandleWebSocketAsync_AwaitsInactivityKickBeforeReturning()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices(new RoomOptions
        {
            HeartbeatSeconds = 0,
            InactivityMinutes = 0
        });
        var ws = new BlockingKickWebSocket();
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);
        roomService.GetParticipant("conn1")!.LastSeen = DateTime.UtcNow.AddMinutes(-1);
        ws.EnqueueCloseFrame();

        var handlerTask = sut.HandleWebSocketAsync("conn1", ws);
        await ws.KickStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        var completedTask = await Task.WhenAny(handlerTask, Task.Delay(TimeSpan.FromMilliseconds(100)));
        Assert.NotSame(handlerTask, completedTask);
        Assert.False(ws.KickFinished.Task.IsCompleted);

        ws.AllowReceive.TrySetResult(true);
        ws.ReleaseKick.TrySetResult(true);
        await handlerTask;

        Assert.True(ws.KickFinished.Task.IsCompleted);
        Assert.Single(ws.SentTextMessages, message => message.Contains("\"type\":\"kicked\""));
        Assert.Equal(WebSocketCloseStatus.NormalClosure, ws.CapturedCloseStatus);
    }

    [Fact]
    public async Task HandleWebSocketAsync_CancelsBlockedInactivitySendAndCloseBeforeCleanup()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices(new RoomOptions
        {
            HeartbeatSeconds = 0,
            InactivityMinutes = 0
        });
        var ws = new NeverCompletingWebSocket
        {
            ReceiveGate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously),
            ShouldBlockSend = text => text?.Contains("\"type\":\"kicked\"", StringComparison.Ordinal) == true
        };
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);
        roomService.GetParticipant("conn1")!.LastSeen = DateTime.UtcNow.AddMinutes(-1);
        ws.EnqueueCloseFrame();

        var handlerTask = sut.HandleWebSocketAsync("conn1", ws);
        await ws.SendStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        ws.ReceiveGate.TrySetResult(true);

        var completed = false;
        try
        {
            await handlerTask.WaitAsync(TimeSpan.FromSeconds(2));
            completed = true;
        }
        finally
        {
            ws.ReleaseAll();
            await handlerTask;
        }

        Assert.True(completed);
        Assert.True(ws.SendCanceled.Task.IsCompleted);
        Assert.True(ws.CloseStarted.Task.IsCompleted);
        Assert.True(ws.CloseCanceled.Task.IsCompleted);
    }

    private sealed class ThrowingCloseWebSocket : FakeWebSocket
    {
        public override Task CloseAsync(
            WebSocketCloseStatus closeStatus,
            string? statusDescription,
            CancellationToken cancellationToken)
            => Task.FromException(new WebSocketException("close failed"));
    }

    [Fact]
    public async Task CloseReplacedConnectionAsync_ClosesOldSocketWithReplacedStatus()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);

        await sut.CloseReplacedConnectionAsync("conn1", ws, CancellationToken.None);

        Assert.Equal((WebSocketCloseStatus)4001, ws.CapturedCloseStatus);
        Assert.Null(connectionService.GetConnection("conn1"));
        Assert.NotNull(roomService.GetParticipant("conn1"));
    }

    [Fact]
    public async Task CloseReplacedConnectionAsync_WhenCloseThrows_StillCleansUp()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new ThrowingCloseWebSocket();
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);

        await sut.CloseReplacedConnectionAsync("conn1", ws, CancellationToken.None);

        Assert.Null(connectionService.GetConnection("conn1"));
        Assert.NotNull(roomService.GetParticipant("conn1"));
    }

    [Fact]
    public async Task CloseReplacedConnectionAsync_WhenCloseNeverCompletes_TimesOutAndCleansUp()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new NeverCompletingWebSocket();
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);

        try
        {
            await sut.CloseReplacedConnectionAsync("conn1", ws, CancellationToken.None)
                .WaitAsync(TimeSpan.FromSeconds(10));
        }
        finally
        {
            ws.ReleaseAll();
        }

        Assert.True(ws.CloseCanceled.Task.IsCompleted);
        Assert.Null(connectionService.GetConnection("conn1"));
        Assert.NotNull(roomService.GetParticipant("conn1"));
    }

    [Fact]
    public void CleanupConnection_WithStaleSocket_DoesNotRemoveNewerConnectionOrParticipant()
    {
        var connectionService = new WebSocketConnectionService();
        var roomService = new RoomService();
        var sut = CreateSut(connectionService, roomService, out _);

        var staleWs = new FakeWebSocket();
        var newWs = new FakeWebSocket();
        connectionService.AddConnection("conn1", staleWs);
        roomService.AddParticipant("conn1", "Alice", false);

        connectionService.AddConnection("conn1", newWs);

        sut.CleanupConnection("conn1", staleWs);

        Assert.Same(newWs, connectionService.GetConnection("conn1"));
        Assert.NotNull(roomService.GetParticipant("conn1"));
    }

    [Fact]
    public async Task CleanupConnection_WithCurrentSocket_RemovesConnectionAndParticipant()
    {
        var connectionService = new WebSocketConnectionService();
        var roomService = new RoomService();
        var sut = CreateSut(connectionService, roomService, out _);

        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        roomService.AddParticipant("conn1", "Alice", false);

        ws.EnqueueCloseFrame();
        await ws.ReceiveAsync(new ArraySegment<byte>(new byte[1]), CancellationToken.None);

        sut.CleanupConnection("conn1", ws);

        Assert.Null(connectionService.GetConnection("conn1"));
        Assert.Null(roomService.GetParticipant("conn1"));
    }
}
