using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Defender.ChatRoom.Models;
using Microsoft.Extensions.Options;

namespace Defender.ChatRoom.Services;

public class SignalingService
{
    public const int MinimumClientProtocol = 4;
    public const string ClientOutdatedErrorCode = "client-outdated";

    private readonly RoomService _roomService;
    private readonly WebSocketConnectionService _connectionService;
    private readonly ChallengeService _challengeService;
    private readonly CryptographyService _cryptographyService;
    private readonly WebSocketMessageService _messageService;
    private readonly BroadcastService _broadcastService;
    private readonly RoomOptions _roomOptions;
    private readonly string? _roomPassphraseHash;

    public SignalingService(
        RoomService roomService,
        WebSocketConnectionService connectionService,
        ChallengeService challengeService,
        CryptographyService cryptographyService,
        WebSocketMessageService messageService,
        BroadcastService broadcastService,
        IOptions<RoomOptions> roomOptions)
    {
        _roomService = roomService;
        _connectionService = connectionService;
        _challengeService = challengeService;
        _cryptographyService = cryptographyService;
        _messageService = messageService;
        _broadcastService = broadcastService;
        _roomOptions = roomOptions.Value;
        
        if (!string.IsNullOrEmpty(_roomOptions.Passphrase))
        {
            _roomPassphraseHash = _cryptographyService.ComputeSha256Hash(_roomOptions.Passphrase);
        }
    }

    public async Task ProcessMessageAsync(string connectionId, WebSocket ws, string message)
    {
        await _connectionService.ExecuteIfCurrentAsync(
            connectionId,
            ws,
            () => ProcessCurrentMessageAsync(connectionId, ws, message));
    }

    private async Task ProcessCurrentMessageAsync(string connectionId, WebSocket ws, string message)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(message);
        }
        catch (JsonException ex)
        {
            Console.WriteLine($"Error parsing message: {ex.Message}");
            await SendErrorAsync(ws, "Invalid JSON");
            return;
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                await SendErrorAsync(ws, "Invalid type");
                return;
            }

            if (!root.TryGetProperty("type", out var typeProp))
            {
                await SendErrorAsync(ws, "Missing type");
                return;
            }

            if (typeProp.ValueKind != JsonValueKind.String)
            {
                await SendErrorAsync(ws, "Invalid type");
                return;
            }

            var type = typeProp.GetString();
            if (string.IsNullOrWhiteSpace(type))
            {
                await SendErrorAsync(ws, "Invalid type");
                return;
            }

            try
            {
                switch (type)
                {
                    case "join":
                        await HandleJoinAsync(connectionId, ws, root);
                        break;
                    case "join-response":
                        await HandleJoinResponseAsync(connectionId, ws, root);
                        break;
                    case "leave":
                        HandleLeave(connectionId);
                        break;
                    case "heartbeat":
                        _roomService.UpdateLastSeen(connectionId);
                        break;
                    case "mute":
                        await HandleMuteAsync(connectionId, ws, root);
                        break;
                    case "offer":
                        await HandleOfferAsync(connectionId, ws, root);
                        break;
                    case "answer":
                        await HandleAnswerAsync(connectionId, ws, root);
                        break;
                    case "ice":
                        await HandleIceAsync(connectionId, ws, root);
                        break;
                    default:
                        await SendErrorAsync(ws, "Unknown message type");
                        break;
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine($"Error processing message: {ex.Message}");
                await SendErrorAsync(ws, "Processing failed");
            }
        }
    }

    private async Task SendErrorAsync(WebSocket ws, string message)
    {
        if (ws.State == WebSocketState.Open)
        {
            await _messageService.SendMessageAsync(ws, new { type = "error", message = message });
        }
    }

    public async Task SendChallengeAsync(string connectionId, WebSocket ws)
    {
        if (!string.IsNullOrEmpty(_roomPassphraseHash))
        {
            await _connectionService.SendIfCurrentAsync(
                connectionId,
                ws,
                async cancellationToken =>
                {
                    var challenge = _challengeService.GenerateAndStoreChallenge(connectionId);
                    await _messageService.SendMessageAsync(ws, new { type = "challenge", challenge }, cancellationToken);
                });
        }
    }

    private async Task HandleJoinAsync(string connectionId, WebSocket ws, JsonElement data)
    {
        if (!TryGetJoinFields(data, out var name, out var muted))
        {
            await SendErrorAsync(ws, "Invalid join payload");
            return;
        }

        if (!IsSupportedClientProtocol(data))
        {
            await RejectOutdatedClientAsync(ws);
            return;
        }

        if (!string.IsNullOrEmpty(_roomPassphraseHash))
        {
            await _messageService.SendMessageAsync(ws, new
            {
                type = "join-error",
                message = "Passphrase required. Please respond to challenge."
            });
            return;
        }

        await CompleteJoinAsync(connectionId, ws, data, name, muted);
    }

    private async Task HandleJoinResponseAsync(string connectionId, WebSocket ws, JsonElement data)
    {
        if (!TryGetJoinFields(data, out var name, out var muted)
            || !TryGetOptionalString(data, "response", out var providedResponse))
        {
            await SendErrorAsync(ws, "Invalid join payload");
            return;
        }

        if (!IsSupportedClientProtocol(data))
        {
            await RejectOutdatedClientAsync(ws);
            return;
        }

        if (!string.IsNullOrEmpty(_roomPassphraseHash))
        {
            var challenge = _challengeService.GetChallenge(connectionId);

            if (string.IsNullOrEmpty(challenge))
            {
                await SendAndCloseAsync(ws, new
                {
                    type = "join-error",
                    message = "No pending challenge. Please reconnect."
                }, WebSocketCloseStatus.PolicyViolation, "No challenge");
                return;
            }

            if (string.IsNullOrEmpty(providedResponse))
            {
                await SendAndCloseAsync(ws, new
                {
                    type = "join-error",
                    message = "Invalid response"
                }, WebSocketCloseStatus.PolicyViolation, "Invalid response");
                return;
            }

            var expectedResponse = _cryptographyService.ComputeSha256Hash(_roomPassphraseHash + challenge);

            if (providedResponse != expectedResponse)
            {
                await SendAndCloseAsync(ws, new
                {
                    type = "join-error",
                    message = "Invalid passphrase"
                }, WebSocketCloseStatus.PolicyViolation, "Invalid passphrase");
                return;
            }

            _challengeService.RemoveChallenge(connectionId);
        }

        await CompleteJoinAsync(connectionId, ws, data, name, muted);
    }

    private static bool IsSupportedClientProtocol(JsonElement data)
    {
        return data.TryGetProperty("protocol", out var protocolProp)
            && protocolProp.ValueKind == JsonValueKind.Number
            && protocolProp.TryGetInt32(out var protocol)
            && protocol >= MinimumClientProtocol;
    }

    private Task RejectOutdatedClientAsync(WebSocket ws)
    {
        return _messageService.SendMessageAsync(ws, new
        {
            type = "join-error",
            code = ClientOutdatedErrorCode,
            message = "The app was updated. Please reload the page."
        });
    }

    private async Task CompleteJoinAsync(string connectionId, WebSocket ws, JsonElement data, string? name, bool muted)
    {
        ResumeRequest.LogDropInfo(connectionId, data);

        if (ResumeRequest.IsResume(data) && await TryResumeAsync(connectionId, ws, data, name, muted))
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(name))
            name = $"Guest-{Random.Shared.Next(1000, 9999)}";
        
        var existingParticipant = _roomService.GetParticipant(connectionId);
        if (existingParticipant != null)
        {
            _roomService.RemoveParticipant(connectionId);
            BroadcastParticipantLeft(connectionId, existingParticipant.Name, "reconnected");
        }
        
        _roomService.AddParticipant(connectionId, name, muted);

        await SendJoinedAsync(connectionId, ws, resumed: false);

        BroadcastParticipantJoined(connectionId, name, muted);
    }

    private async Task<bool> TryResumeAsync(string connectionId, WebSocket ws, JsonElement data, string? name, bool muted)
    {
        var participant = _roomService.TryResume(connectionId, name, muted);
        if (participant == null)
        {
            return false;
        }

        await _broadcastService.BroadcastToParticipantsAsync(connectionId, new
        {
            type = "participant-resumed",
            id = connectionId,
            name = participant.Name,
            muted = participant.Muted,
            livePeers = ResumeRequest.ReadLivePeers(data)
        });
        Console.WriteLine($"Resumed session - ClientId: {connectionId}");

        await SendJoinedAsync(connectionId, ws, resumed: true);
        return true;
    }

    private Task SendJoinedAsync(string connectionId, WebSocket ws, bool resumed)
    {
        var existingParticipants = _roomService.GetAllParticipantsExcept(connectionId)
            .Select(p => new { id = p.Id, name = p.Name, muted = p.Muted })
            .ToList();

        return _messageService.SendMessageAsync(ws, new
        {
            type = "joined",
            selfId = connectionId,
            participants = existingParticipants,
            resumed
        });
    }

    private void HandleLeave(string connectionId)
    {
        var participant = _roomService.GetParticipant(connectionId);
        if (participant != null)
        {
            Console.WriteLine($"User {participant.Name} (ID: {connectionId}) left the room");
            _roomService.RemoveParticipant(connectionId);
            BroadcastParticipantLeft(connectionId, participant.Name, "left");
        }
        else
        {
            Console.WriteLine($"Leave message received for unknown connection ID: {connectionId}");
        }
    }

    private async Task HandleMuteAsync(string connectionId, WebSocket ws, JsonElement data)
    {
        if (!data.TryGetProperty("muted", out var mutedProp))
        {
            await SendErrorAsync(ws, "Missing muted");
            return;
        }

        if (mutedProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            await SendErrorAsync(ws, "Invalid mute payload");
            return;
        }

        var muted = mutedProp.GetBoolean();
        if (_roomService.UpdateMuteState(connectionId, muted))
        {
            BroadcastMuteState(connectionId, muted);
        }
    }

    private async Task HandleOfferAsync(string connectionId, WebSocket senderWs, JsonElement data)
    {
        if (!TryGetRequiredString(data, "toId", out var toId)
            || !TryGetRequiredString(data, "sdp", out var sdp))
        {
            await SendErrorAsync(senderWs, "Invalid offer payload");
            return;
        }

        var targetWs = _connectionService.GetConnection(toId);
        if (targetWs != null)
        {
            var participant = _roomService.GetParticipant(connectionId);
            var name = participant?.Name ?? "Guest";
            var muted = participant?.Muted ?? false;
            await _connectionService.SendIfCurrentAsync(
                toId,
                targetWs,
                cancellationToken => _messageService.SendMessageAsync(targetWs, new
                {
                    type = "offer",
                    fromId = connectionId,
                    name = name,
                    muted = muted,
                    sdp = sdp
                }, cancellationToken));
        }
    }

    private async Task HandleAnswerAsync(string connectionId, WebSocket senderWs, JsonElement data)
    {
        if (!TryGetRequiredString(data, "toId", out var toId)
            || !TryGetRequiredString(data, "sdp", out var sdp))
        {
            Console.WriteLine($"Invalid answer payload - ClientId: {connectionId}");
            await SendErrorAsync(senderWs, "Invalid answer payload");
            return;
        }

        var targetWs = _connectionService.GetConnection(toId);
        if (targetWs != null)
        {
            await _connectionService.SendIfCurrentAsync(
                toId,
                targetWs,
                cancellationToken => _messageService.SendMessageAsync(targetWs, new
                {
                    type = "answer",
                    fromId = connectionId,
                    sdp = sdp
                }, cancellationToken));
        }
    }

    private async Task HandleIceAsync(string connectionId, WebSocket senderWs, JsonElement data)
    {
        if (!TryGetRequiredString(data, "toId", out var toId)
            || !data.TryGetProperty("candidate", out var candidateProp)
            || candidateProp.ValueKind != JsonValueKind.String)
        {
            Console.WriteLine($"Invalid ice payload - ClientId: {connectionId}");
            await SendErrorAsync(senderWs, "Invalid ice payload");
            return;
        }

        var candidate = candidateProp.GetString();
        if (candidate is null || (candidate.Length > 0 && string.IsNullOrWhiteSpace(candidate)))
        {
            Console.WriteLine($"Invalid ice payload - ClientId: {connectionId}");
            await SendErrorAsync(senderWs, "Invalid ice payload");
            return;
        }

        var targetWs = _connectionService.GetConnection(toId);
        if (targetWs != null)
        {
            await _connectionService.SendIfCurrentAsync(
                toId,
                targetWs,
                cancellationToken => _messageService.SendMessageAsync(targetWs, new
                {
                    type = "ice",
                    fromId = connectionId,
                    candidate = candidate
                }, cancellationToken));
        }
    }

    private async Task SendAndCloseAsync(
        WebSocket ws,
        object message,
        WebSocketCloseStatus closeStatus,
        string closeDescription)
    {
        using var operationCancellation = _messageService.CreateBoundedCancellationTokenSource();
        await _messageService.SendMessageAsync(ws, message, operationCancellation.Token);
        if (operationCancellation.IsCancellationRequested)
        {
            return;
        }

        try
        {
            await ws.CloseAsync(closeStatus, closeDescription, operationCancellation.Token);
        }
        catch (OperationCanceledException)
        {
        }
    }

    private static bool TryGetRequiredString(JsonElement data, string propertyName, out string value)
    {
        value = string.Empty;

        if (data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty(propertyName, out var property)
            || property.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var candidate = property.GetString();
        if (string.IsNullOrWhiteSpace(candidate))
        {
            return false;
        }

        value = candidate;
        return true;
    }

    private static bool TryGetJoinFields(JsonElement data, out string? name, out bool muted)
    {
        name = null;
        muted = false;

        if (data.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        if (data.TryGetProperty("name", out var nameProp))
        {
            if (nameProp.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            name = nameProp.GetString();
        }

        if (data.TryGetProperty("muted", out var mutedProp))
        {
            if (mutedProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            {
                return false;
            }

            muted = mutedProp.GetBoolean();
        }

        return true;
    }

    private static bool TryGetOptionalString(JsonElement data, string propertyName, out string? value)
    {
        value = null;

        if (!data.TryGetProperty(propertyName, out var property))
        {
            return true;
        }

        if (property.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        value = property.GetString();
        return true;
    }

    private void BroadcastParticipantJoined(string connectionId, string name, bool muted)
    {
        _broadcastService.BroadcastToParticipants(connectionId, new
        {
            type = "participant-joined",
            id = connectionId,
            name,
            muted
        });
    }

    public void BroadcastParticipantLeft(string connectionId, string name, string reason)
    {
        _broadcastService.BroadcastParticipantLeft(connectionId, name, reason);
    }

    private void BroadcastMuteState(string connectionId, bool muted)
    {
        _broadcastService.BroadcastToParticipants(connectionId, new
        {
            type = "participant-mute",
            id = connectionId,
            muted
        });
    }
}
