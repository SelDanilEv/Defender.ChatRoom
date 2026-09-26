using System.Net.WebSockets;
using System.Text.Json;
using Defender.ChatRoom.Services;
using Microsoft.Extensions.Options;
using Xunit;

namespace Defender.ChatRoom.Tests;

public class SignalingServiceTests
{
    [Theory]
    [InlineData("missing")]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"\"")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidAnswerToId(string value)
    {
        var context = CreateContext();
        var message = value == "missing"
            ? "{\"type\":\"answer\",\"sdp\":\"answer\"}"
            : $"{{\"type\":\"answer\",\"toId\":{value},\"sdp\":\"answer\"}}";

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        AssertInvalidPayload(context.Sender, context.Target, "Invalid answer payload");
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"\"")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidAnswerSdp(string value)
    {
        var context = CreateContext();
        var message = value == "missing"
            ? "{\"type\":\"answer\",\"toId\":\"target\"}"
            : $"{{\"type\":\"answer\",\"toId\":\"target\",\"sdp\":{value}}}";

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        AssertInvalidPayload(context.Sender, context.Target, "Invalid answer payload");
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"\"")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidIceToId(string value)
    {
        var context = CreateContext();
        var message = value == "missing"
            ? "{\"type\":\"ice\",\"candidate\":\"candidate\"}"
            : $"{{\"type\":\"ice\",\"toId\":{value},\"candidate\":\"candidate\"}}";

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        AssertInvalidPayload(context.Sender, context.Target, "Invalid ice payload");
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidIceCandidate(string value)
    {
        var context = CreateContext();
        var message = value == "missing"
            ? "{\"type\":\"ice\",\"toId\":\"target\"}"
            : $"{{\"type\":\"ice\",\"toId\":\"target\",\"candidate\":{value}}}";

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        AssertInvalidPayload(context.Sender, context.Target, "Invalid ice payload");
    }

    [Theory]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"\"")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidType(string value)
    {
        var context = CreateContext();
        var message = $"{{\"type\":{value}}}";

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        Assert.Single(context.Sender.SentTextMessages);
        Assert.Contains("Invalid type", context.Sender.SentTextMessages.Single());
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Fact]
    public async Task ProcessMessageAsync_RejectsNonObjectRootWithoutThrowing()
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync("sender", context.Sender, "[]");

        Assert.Single(context.Sender.SentTextMessages);
        Assert.Contains("Invalid type", context.Sender.SentTextMessages.Single());
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Fact]
    public async Task ProcessMessageAsync_RelaysValidAnswer()
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"answer\",\"toId\":\"target\",\"sdp\":\"answer sdp\"}");

        var relay = ParseSingle(context.Target);
        Assert.Equal("answer", relay.GetProperty("type").GetString());
        Assert.Equal("sender", relay.GetProperty("fromId").GetString());
        Assert.Equal("answer sdp", relay.GetProperty("sdp").GetString());
        Assert.Empty(context.Sender.SentTextMessages);
    }

    [Fact]
    public async Task ProcessMessageAsync_RelaysValidIce()
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"ice\",\"toId\":\"target\",\"candidate\":\"candidate\"}");

        var relay = ParseSingle(context.Target);
        Assert.Equal("ice", relay.GetProperty("type").GetString());
        Assert.Equal("sender", relay.GetProperty("fromId").GetString());
        Assert.Equal("candidate", relay.GetProperty("candidate").GetString());
        Assert.Empty(context.Sender.SentTextMessages);
    }

    [Fact]
    public async Task ProcessMessageAsync_RelaysEmptyIceCandidateAsEndOfCandidates()
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"ice\",\"toId\":\"target\",\"candidate\":\"\"}");

        var relay = ParseSingle(context.Target);
        Assert.Equal("ice", relay.GetProperty("type").GetString());
        Assert.Equal("sender", relay.GetProperty("fromId").GetString());
        Assert.Equal(string.Empty, relay.GetProperty("candidate").GetString());
        Assert.Empty(context.Sender.SentTextMessages);
    }

    [Fact]
    public async Task ProcessMessageAsync_IgnoresStaleSocketJoinLeaveAndSignalingAfterReplacement()
    {
        var context = CreateContext();
        var replacement = new FakeWebSocket();
        context.ConnectionService.AddConnection("sender", replacement);

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"join\",\"name\":\"Stale\",\"muted\":true}");
        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"leave\"}");
        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            "{\"type\":\"offer\",\"toId\":\"target\",\"sdp\":\"stale-offer\"}");

        Assert.Equal("Sender", context.RoomService.GetParticipant("sender")?.Name);
        Assert.Empty(context.Sender.SentTextMessages);
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Theory]
    [InlineData("{\"type\":\"join\",\"name\":123,\"muted\":false}", "Invalid join payload")]
    [InlineData("{\"type\":\"join\",\"name\":\"Sender\",\"muted\":\"false\"}", "Invalid join payload")]
    [InlineData("{\"type\":\"mute\",\"muted\":\"false\"}", "Invalid mute payload")]
    public async Task ProcessMessageAsync_RejectsWrongJoinAndMuteFieldKinds(string message, string error)
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        Assert.Equal("Sender", context.RoomService.GetParticipant("sender")?.Name);
        Assert.False(context.RoomService.GetParticipant("sender")?.Muted);
        Assert.Contains(error, context.Sender.SentTextMessages.Single(message => message.Contains("\"type\":\"error\"")));
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Theory]
    [InlineData("{\"type\":\"offer\",\"toId\":123,\"sdp\":\"offer\"}")]
    [InlineData("{\"type\":\"offer\",\"toId\":\"target\",\"sdp\":123}")]
    public async Task ProcessMessageAsync_RejectsWrongOfferFieldKinds(string message)
    {
        var context = CreateContext();

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        Assert.Contains("Invalid offer payload", context.Sender.SentTextMessages.Single(message => message.Contains("\"type\":\"error\"")));
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Theory]
    [InlineData("response")]
    [InlineData("name")]
    [InlineData("muted")]
    public async Task ProcessMessageAsync_RejectsWrongJoinResponseFieldKinds(string invalidField)
    {
        const string passphrase = "secret";
        var context = CreateContext(passphrase);
        var cryptography = new CryptographyService();
        context.RoomService.RemoveParticipant("sender");

        await context.Service.SendChallengeAsync("sender", context.Sender);
        var challenge = GetMessage(context.Sender, "challenge").GetProperty("challenge").GetString();
        Assert.False(string.IsNullOrEmpty(challenge));
        var passphraseHash = cryptography.ComputeSha256Hash(passphrase);
        var response = cryptography.ComputeSha256Hash(passphraseHash + challenge);
        var message = invalidField switch
        {
            "response" => "{\"type\":\"join-response\",\"name\":\"Sender\",\"muted\":false,\"response\":123}",
            "name" => $"{{\"type\":\"join-response\",\"name\":123,\"muted\":false,\"response\":\"{response}\"}}",
            _ => $"{{\"type\":\"join-response\",\"name\":\"Sender\",\"muted\":\"false\",\"response\":\"{response}\"}}"
        };

        await context.Service.ProcessMessageAsync("sender", context.Sender, message);

        Assert.Null(context.RoomService.GetParticipant("sender"));
        Assert.Contains("Invalid join payload", context.Sender.SentTextMessages.Single(message => message.Contains("\"type\":\"error\"")));
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Fact]
    public async Task PassphraseConnection_SendsChallengeThenAcceptsMatchingResponse()
    {
        const string passphrase = "secret";
        var context = CreateContext(passphrase);
        var cryptography = new CryptographyService();

        await context.Service.SendChallengeAsync("sender", context.Sender);

        var challenge = GetMessage(context.Sender, "challenge").GetProperty("challenge").GetString();
        Assert.False(string.IsNullOrEmpty(challenge));

        var passphraseHash = cryptography.ComputeSha256Hash(passphrase);
        var response = cryptography.ComputeSha256Hash(passphraseHash + challenge);
        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            $"{{\"type\":\"join-response\",\"name\":\"Sender\",\"muted\":false,\"protocol\":{SignalingService.MinimumClientProtocol},\"response\":\"{response}\"}}");

        Assert.Equal("sender", GetMessage(context.Sender, "joined").GetProperty("selfId").GetString());
    }

    [Fact]
    public async Task Join_WithCurrentProtocol_JoinsAndNotifiesOthers()
    {
        var context = CreateContext();
        context.RoomService.RemoveParticipant("sender");

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            $"{{\"type\":\"join\",\"name\":\"Sender\",\"muted\":false,\"protocol\":{SignalingService.MinimumClientProtocol}}}");

        Assert.Equal("sender", GetMessage(context.Sender, "joined").GetProperty("selfId").GetString());
        Assert.Equal("Sender", context.RoomService.GetParticipant("sender")?.Name);
    }

    [Theory]
    [InlineData("")]
    [InlineData(",\"protocol\":1")]
    [InlineData(",\"protocol\":\"2\"")]
    public async Task Join_WithMissingOrOutdatedProtocol_RejectsAsClientOutdated(string protocolField)
    {
        var context = CreateContext();
        context.RoomService.RemoveParticipant("sender");

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            $"{{\"type\":\"join\",\"name\":\"Sender\",\"muted\":false{protocolField}}}");

        var joinError = GetMessage(context.Sender, "join-error");
        Assert.Equal(SignalingService.ClientOutdatedErrorCode, joinError.GetProperty("code").GetString());
        Assert.Null(context.RoomService.GetParticipant("sender"));
        Assert.Empty(context.Target.SentTextMessages);
    }

    [Fact]
    public async Task JoinResponse_WithoutProtocol_RejectsAsClientOutdated()
    {
        const string passphrase = "secret";
        var context = CreateContext(passphrase);
        var cryptography = new CryptographyService();
        context.RoomService.RemoveParticipant("sender");

        await context.Service.SendChallengeAsync("sender", context.Sender);
        var challenge = GetMessage(context.Sender, "challenge").GetProperty("challenge").GetString();
        var response = cryptography.ComputeSha256Hash(cryptography.ComputeSha256Hash(passphrase) + challenge);

        await context.Service.ProcessMessageAsync(
            "sender",
            context.Sender,
            $"{{\"type\":\"join-response\",\"name\":\"Sender\",\"muted\":false,\"response\":\"{response}\"}}");

        var joinError = GetMessage(context.Sender, "join-error");
        Assert.Equal(SignalingService.ClientOutdatedErrorCode, joinError.GetProperty("code").GetString());
        Assert.Null(context.RoomService.GetParticipant("sender"));
        Assert.Empty(context.Target.SentTextMessages);
    }

    private static void AssertInvalidPayload(FakeWebSocket sender, FakeWebSocket target, string category)
    {
        Assert.Single(sender.SentTextMessages);
        Assert.Contains(category, sender.SentTextMessages.Single());
        Assert.Empty(target.SentTextMessages);
    }

    private static JsonElement ParseSingle(FakeWebSocket webSocket)
    {
        return JsonDocument.Parse(Assert.Single(webSocket.SentTextMessages)).RootElement.Clone();
    }

    private static JsonElement GetMessage(FakeWebSocket webSocket, string type)
    {
        return webSocket.SentTextMessages
            .Select(payload => JsonDocument.Parse(payload))
            .Select(document => document.RootElement.Clone())
            .Single(message => message.GetProperty("type").GetString() == type);
    }

    private static TestContext CreateContext(string? passphrase = null)
    {
        var roomService = new RoomService();
        var connectionService = new WebSocketConnectionService();
        var messageService = new WebSocketMessageService();
        var broadcastService = new BroadcastService(connectionService, roomService, messageService);
        var service = new SignalingService(
            roomService,
            connectionService,
            new ChallengeService(),
            new CryptographyService(),
            messageService,
            broadcastService,
            Options.Create(new RoomOptions { Passphrase = passphrase }));
        var sender = new FakeWebSocket();
        var target = new FakeWebSocket();

        connectionService.AddConnection("sender", sender);
        connectionService.AddConnection("target", target);
        roomService.AddParticipant("sender", "Sender", false);
        roomService.AddParticipant("target", "Target", false);

        return new TestContext(service, sender, target, roomService, connectionService);
    }

    private sealed record TestContext(
        SignalingService Service,
        FakeWebSocket Sender,
        FakeWebSocket Target,
        RoomService RoomService,
        WebSocketConnectionService ConnectionService);
}
