using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Defender.ChatRoom.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class SessionResumeTests
{
    private static readonly TimeSpan Grace = TimeSpan.FromSeconds(45);
    private static readonly TimeSpan Second = TimeSpan.FromSeconds(1);

    [Fact]
    public async Task AbruptLoss_KeepsParticipantUntilGraceExpires_ThenAnnouncesOnce()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        var alice = room.Join("alice", "Alice");

        await room.DropAsync("alice", alice);
        room.Time.Advance(Grace - Second);
        await SettleAsync();

        Assert.NotNull(room.Participants.GetParticipant("alice"));
        Assert.Empty(Messages(observer, "participant-left"));

        room.Time.Advance(Second);
        room.Time.Advance(Grace);
        await SettleAsync();

        Assert.Null(room.Participants.GetParticipant("alice"));
        var left = Assert.Single(Messages(observer, "participant-left"));
        Assert.Equal("disconnect", left.GetProperty("reason").GetString());
    }

    [Theory]
    [InlineData(WebSocketCloseStatus.NormalClosure)]
    [InlineData(WebSocketCloseStatus.EndpointUnavailable)]
    public async Task DeliberateClientClose_RemovesAtOnce(WebSocketCloseStatus status)
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        var alice = room.Join("alice", "Alice");
        alice.EnqueueCloseFrame(status);

        await room.DropAsync("alice", alice);

        await AssertRemovedOnceAsync(room, observer, "disconnect");
    }

    [Fact]
    public async Task Leave_RemovesAtOnce()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        var alice = room.Join("alice", "Alice");
        alice.EnqueueTextFrame("{\"type\":\"leave\"}");

        await room.DropAsync("alice", alice);

        await AssertRemovedOnceAsync(room, observer, "left");
    }

    [Fact]
    public async Task InactivityKick_RemovesAtOnce_EvenWithoutCloseReply()
    {
        var room = new Room(new RoomOptions { HeartbeatSeconds = 0, InactivityMinutes = 0 });
        var observer = room.Join("observer", "Olga");
        var alice = new NeverCompletingWebSocket
        {
            ReceiveGate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously),
            ShouldBlockSend = _ => false,
            ShouldBlockClose = false
        };
        room.Connect("alice", alice);
        room.Participants.AddParticipant("alice", "Alice", false);
        room.Participants.GetParticipant("alice")!.LastSeen = DateTime.UtcNow.AddMinutes(-1);

        var handling = room.DropAsync("alice", alice);
        await WaitUntilAsync(() => alice.CapturedCloseStatus != null);
        alice.ReceiveGate.TrySetResult(true);
        await handling;

        await AssertRemovedOnceAsync(room, observer, "disconnect");
    }

    [Fact]
    public async Task RoomReset_ClearsParticipantsUnderGrace_WithoutLaterBroadcast()
    {
        var room = new Room(new RoomOptions { Passphrase = "secret" });
        var observer = room.Join("observer", "Olga");
        var alice = room.Join("alice", "Alice");
        await room.DropAsync("alice", alice);
        var request = new DefaultHttpContext();
        request.Request.QueryString = new QueryString("?passphrase=secret");

        await room.Reset.HandleAsync(request);
        room.Time.Advance(Grace);
        await SettleAsync();

        Assert.Empty(room.Participants.GetAllParticipants());
        Assert.Empty(Messages(observer, "participant-left"));
    }

    [Fact]
    public async Task ReplacedConnection_KeepsParticipantUnderGrace()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        var alice = room.Join("alice", "Alice");

        await room.Handler.CloseReplacedConnectionAsync("alice", alice, CancellationToken.None);
        await SettleAsync();

        Assert.Equal((WebSocketCloseStatus)4001, alice.CapturedCloseStatus);
        Assert.NotNull(room.Participants.GetParticipant("alice"));
        Assert.Empty(Messages(observer, "participant-left"));

        room.Time.Advance(Grace);
        await SettleAsync();

        Assert.Null(room.Participants.GetParticipant("alice"));
        Assert.Single(Messages(observer, "participant-left"));
    }

    [Fact]
    public async Task ResumeWithinGrace_AnnouncesResumedOnly_AndCancelsExpiry()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        await room.DropAsync("alice", room.Join("alice", "Alice"));
        var returned = room.Connect("alice");

        await room.SendAsync("alice", returned, ResumeJoin(muted: true, name: "  ", livePeers: "[\"observer\",\" \",7,null]"));
        room.Time.Advance(Grace);
        await SettleAsync();

        var resumed = Assert.Single(Messages(observer, "participant-resumed"));
        Assert.Equal("alice", resumed.GetProperty("id").GetString());
        Assert.Equal("Alice", resumed.GetProperty("name").GetString());
        Assert.True(resumed.GetProperty("muted").GetBoolean());
        Assert.Equal(new[] { "observer" }, resumed.GetProperty("livePeers").EnumerateArray().Select(p => p.GetString()));
        Assert.Empty(Messages(observer, "participant-left"));
        Assert.Empty(Messages(observer, "participant-joined"));
        var joined = Assert.Single(Messages(returned, "joined"));
        Assert.True(joined.GetProperty("resumed").GetBoolean());
        Assert.Equal("observer", Assert.Single(joined.GetProperty("participants").EnumerateArray()).GetProperty("id").GetString());
        Assert.NotNull(room.Participants.GetParticipant("alice"));
    }

    [Fact]
    public async Task Resume_DeliversToOthersBeforeJoined_AndSurvivesStuckRecipient()
    {
        var room = new Room();
        var returned = new FakeWebSocket();
        var slow = new ObservingWebSocket(returned) { SendDelay = TimeSpan.FromMilliseconds(100) };
        var stuck = new NeverCompletingWebSocket
        {
            ShouldBlockSend = text => text?.Contains("participant-resumed", StringComparison.Ordinal) == true
        };
        room.Connect("slow", slow);
        room.Connect("stuck", stuck);
        room.Participants.AddParticipant("slow", "Slow", false);
        room.Participants.AddParticipant("stuck", "Stuck", false);
        room.Participants.AddParticipant("alice", "Alice", false);
        room.Connect("alice", returned);

        await room.SendAsync("alice", returned, ResumeJoin()).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.False(slow.JoinedWasSentWhenDelivered);
        Assert.True(stuck.SendCanceled.Task.IsCompleted);
        Assert.Single(Messages(slow, "participant-resumed"));
        Assert.True(Assert.Single(Messages(returned, "joined")).GetProperty("resumed").GetBoolean());
    }

    [Fact]
    public async Task ResumeAfterExpiry_IsOrdinaryJoin()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        await room.DropAsync("alice", room.Join("alice", "Alice"));
        room.Time.Advance(Grace);
        await SettleAsync();
        var returned = room.Connect("alice");

        await room.SendAsync("alice", returned, ResumeJoin());
        await SettleAsync();

        Assert.False(Assert.Single(Messages(returned, "joined")).GetProperty("resumed").GetBoolean());
        Assert.Single(Messages(observer, "participant-joined"));
        Assert.Empty(Messages(observer, "participant-resumed"));
    }

    [Fact]
    public async Task JoinWithoutResume_DuringGrace_ReconnectsAsBefore()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        await room.DropAsync("alice", room.Join("alice", "Alice"));
        var returned = room.Connect("alice");

        await room.SendAsync("alice", returned, Join());
        room.Time.Advance(Grace);
        await SettleAsync();

        Assert.False(Assert.Single(Messages(returned, "joined")).GetProperty("resumed").GetBoolean());
        Assert.Equal("reconnected", Assert.Single(Messages(observer, "participant-left")).GetProperty("reason").GetString());
        Assert.Single(Messages(observer, "participant-joined"));
        Assert.NotNull(room.Participants.GetParticipant("alice"));
    }

    [Fact]
    public async Task SecondLossBeforeJoin_KeepsOriginalDeadline()
    {
        var room = new Room();
        room.Join("observer", "Olga");
        await room.DropAsync("alice", room.Join("alice", "Alice"));
        room.Time.Advance(TimeSpan.FromSeconds(30));
        await room.DropAsync("alice", room.Connect("alice"));

        room.Time.Advance(TimeSpan.FromSeconds(15));

        Assert.Null(room.Participants.GetParticipant("alice"));
    }

    [Fact]
    public async Task ExpiryRacingResume_HasExactlyOneWinner()
    {
        var participants = new RoomService();
        for (var attempt = 0; attempt < 500; attempt++)
        {
            participants.AddParticipant("alice", "Alice", false);
            var token = participants.BeginDisconnect("alice")!;
            using var start = new Barrier(2);

            var expiry = Task.Run(() =>
            {
                start.SignalAndWait();
                return participants.RemoveIfStillDisconnected("alice", token) != null;
            });
            var resume = Task.Run(() =>
            {
                start.SignalAndWait();
                return participants.TryResume("alice", null, false) != null;
            });
            var results = await Task.WhenAll(expiry, resume);

            Assert.Single(results, won => won);
            Assert.Equal(results[1], participants.HasParticipant("alice"));
        }
    }

    [Fact]
    public async Task DropInfo_IsLoggedInOneSanitizedLine()
    {
        var room = new Room();
        var id = $"drop-{Guid.NewGuid():N}";
        var ws = room.Connect(id);
        var dropInfo = "{\"closeCode\":1006,\"downSeconds\":1e400,\"wentOffline\":true,\"wasHidden\":\"yes\\nFORGED\","
            + "\"timerGapSeconds\":-5,\"networkBefore\":\"wifi\",\"networkAfter\":\"cellular\\nFORGED\"}";

        var lines = await CaptureLinesAsync(id, () => room.SendAsync(id, ws, ResumeJoin(dropInfo: dropInfo)));

        var line = Assert.Single(lines, l => l.Contains("Drop info", StringComparison.Ordinal));
        Assert.Contains($"ClientId: {id}", line);
        Assert.Contains(
            "closeCode=1006, downSeconds=unknown, wentOffline=true, wasHidden=unknown, timerGapSeconds=0, networkBefore=wifi, networkAfter=unknown",
            line);
        Assert.DoesNotContain("FORGED", line);
    }

    [Theory]
    [InlineData("null", "null")]
    [InlineData("7", "\"observer\"")]
    [InlineData("[]", "{}")]
    [InlineData("{\"networkBefore\":\"\\ud800\",\"closeCode\":\"x\",\"downSeconds\":{}}", "[\"\\ud800\",[],{}]")]
    public async Task MalformedDropInfoOrLivePeers_DoesNotBreakResume(string dropInfo, string livePeers)
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        room.Participants.AddParticipant("alice", "Alice", false);
        var returned = room.Connect("alice");

        await room.SendAsync("alice", returned, ResumeJoin(livePeers: livePeers, dropInfo: dropInfo));

        Assert.True(Assert.Single(Messages(returned, "joined")).GetProperty("resumed").GetBoolean());
        Assert.Empty(Assert.Single(Messages(observer, "participant-resumed")).GetProperty("livePeers").EnumerateArray());
    }

    [Fact]
    public async Task LivePeers_AreLimitedToFifty()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        room.Participants.AddParticipant("alice", "Alice", false);
        var livePeers = JsonSerializer.Serialize(Enumerable.Range(0, 60).Select(i => $"p{i}"));

        await room.SendAsync("alice", room.Connect("alice"), ResumeJoin(livePeers: livePeers));

        Assert.Equal(50, Assert.Single(Messages(observer, "participant-resumed")).GetProperty("livePeers").GetArrayLength());
    }

    [Fact]
    public async Task Resume_IsGuardedByProtocolCheck()
    {
        var room = new Room();
        var observer = room.Join("observer", "Olga");
        room.Participants.AddParticipant("alice", "Alice", false);
        var returned = room.Connect("alice");

        await room.SendAsync("alice", returned, "{\"type\":\"join\",\"name\":\"Alice\",\"protocol\":3,\"resume\":true}");

        Assert.Equal(4, SignalingService.MinimumClientProtocol);
        Assert.Equal("client-outdated", Assert.Single(Messages(returned, "join-error")).GetProperty("code").GetString());
        Assert.Empty(Messages(returned, "joined"));
        Assert.Empty(Messages(observer, "participant-resumed"));
    }

    [Fact]
    public async Task Resume_IsGuardedByPassphrase()
    {
        var room = new Room(new RoomOptions { Passphrase = "secret" });
        var observer = room.Join("observer", "Olga");
        room.Participants.AddParticipant("alice", "Alice", false);
        var cryptography = new CryptographyService();

        var bypass = room.Connect("alice");
        await room.SendAsync("alice", bypass, ResumeJoin());

        Assert.Single(Messages(bypass, "join-error"));
        Assert.Empty(Messages(observer, "participant-resumed"));

        await room.Signaling.SendChallengeAsync("alice", bypass);
        var challenge = Assert.Single(Messages(bypass, "challenge")).GetProperty("challenge").GetString();
        var response = cryptography.ComputeSha256Hash(cryptography.ComputeSha256Hash("secret") + challenge);
        await room.SendAsync(
            "alice",
            bypass,
            $"{{\"type\":\"join-response\",\"protocol\":4,\"resume\":true,\"response\":\"{response}\"}}");

        Assert.True(Assert.Single(Messages(bypass, "joined")).GetProperty("resumed").GetBoolean());
        Assert.Single(Messages(observer, "participant-resumed"));
    }

    private static string Join() => "{\"type\":\"join\",\"name\":\"Alice\",\"muted\":false,\"protocol\":4}";

    private static string ResumeJoin(
        bool muted = false,
        string name = "Alice",
        string livePeers = "[]",
        string dropInfo = "null") =>
        $"{{\"type\":\"join\",\"name\":\"{name}\",\"muted\":{(muted ? "true" : "false")},\"protocol\":4,"
        + $"\"resume\":true,\"livePeers\":{livePeers},\"dropInfo\":{dropInfo}}}";

    private static async Task AssertRemovedOnceAsync(Room room, FakeWebSocket observer, string reason)
    {
        await SettleAsync();
        Assert.Null(room.Participants.GetParticipant("alice"));
        Assert.Equal(reason, Assert.Single(Messages(observer, "participant-left")).GetProperty("reason").GetString());

        room.Time.Advance(Grace);
        await SettleAsync();

        Assert.Single(Messages(observer, "participant-left"));
    }

    private static Task SettleAsync() => Task.Delay(100);

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        while (!condition())
        {
            await Task.Delay(10, timeout.Token);
        }
    }

    private static List<JsonElement> Messages(FakeWebSocket ws, string type) =>
        ws.SentTextMessages
            .Where(text => text.StartsWith('{'))
            .Select(text => JsonDocument.Parse(text).RootElement.Clone())
            .Where(message => message.GetProperty("type").GetString() == type)
            .ToList();

    private static async Task<List<string>> CaptureLinesAsync(string marker, Func<Task> action)
    {
        var original = Console.Out;
        var captured = new StringWriter();
        Console.SetOut(TextWriter.Synchronized(captured));
        try
        {
            await action();
        }
        finally
        {
            Console.SetOut(original);
        }

        return captured.ToString()
            .Split('\n')
            .Where(line => line.Contains(marker, StringComparison.Ordinal))
            .ToList();
    }

    private sealed class ObservingWebSocket(FakeWebSocket resuming) : FakeWebSocket
    {
        public bool? JoinedWasSentWhenDelivered { get; private set; }

        public override async Task SendAsync(
            ArraySegment<byte> buffer,
            WebSocketMessageType messageType,
            bool endOfMessage,
            CancellationToken cancellationToken)
        {
            var text = Encoding.UTF8.GetString(buffer.Array!, buffer.Offset, buffer.Count);
            await base.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
            if (text.Contains("participant-resumed", StringComparison.Ordinal))
            {
                JoinedWasSentWhenDelivered = Messages(resuming, "joined").Count > 0;
            }
        }
    }

    private sealed class Room
    {
        private readonly WebSocketConnectionService _connections = new();

        public Room(RoomOptions? options = null)
        {
            var roomOptions = Options.Create(options ?? new RoomOptions());
            var messages = new WebSocketMessageService();
            var broadcast = new BroadcastService(_connections, Participants, messages);
            Signaling = new SignalingService(
                Participants,
                _connections,
                new ChallengeService(),
                new CryptographyService(),
                messages,
                broadcast,
                roomOptions);
            Handler = new WebSocketHandlerService(
                Signaling,
                Participants,
                _connections,
                roomOptions,
                messages,
                new DisconnectGraceService(Participants, broadcast, roomOptions, Time));
            Reset = new RoomResetHandler(roomOptions, _connections, Participants, messages, new CryptographyService());
        }

        public ManualTimeProvider Time { get; } = new();
        public RoomService Participants { get; } = new();
        public SignalingService Signaling { get; }
        public WebSocketHandlerService Handler { get; }
        public RoomResetHandler Reset { get; }

        public FakeWebSocket Connect(string id) => Connect(id, new FakeWebSocket());

        public FakeWebSocket Connect(string id, FakeWebSocket ws)
        {
            _connections.AddConnection(id, ws);
            return ws;
        }

        public FakeWebSocket Join(string id, string name)
        {
            Participants.AddParticipant(id, name, false);
            return Connect(id);
        }

        public Task SendAsync(string id, FakeWebSocket ws, string message) =>
            Signaling.ProcessMessageAsync(id, ws, message);

        public async Task DropAsync(string id, FakeWebSocket ws)
        {
            await Handler.HandleWebSocketAsync(id, ws);
            Handler.CleanupConnection(id, ws);
        }
    }
}
