using System.Net.WebSockets;

namespace Defender.ChatRoom.Services;

public class BroadcastService
{
    private readonly WebSocketConnectionService _connectionService;
    private readonly RoomService _roomService;
    private readonly WebSocketMessageService _messageService;

    public BroadcastService(
        WebSocketConnectionService connectionService,
        RoomService roomService,
        WebSocketMessageService messageService)
    {
        _connectionService = connectionService;
        _roomService = roomService;
        _messageService = messageService;
    }

    public void BroadcastToParticipants(string excludeConnectionId, object message)
    {
        foreach (var kvp in GetParticipantConnectionsExcept(excludeConnectionId))
        {
            _ = Task.Run(() => TrySendAsync(kvp.Key, kvp.Value, message));
        }
    }

    public Task BroadcastToParticipantsAsync(string excludeConnectionId, object message)
    {
        return Task.WhenAll(GetParticipantConnectionsExcept(excludeConnectionId)
            .Select(kvp => TrySendAsync(kvp.Key, kvp.Value, message)));
    }

    public void BroadcastParticipantLeft(string connectionId, string name, string reason)
    {
        BroadcastToParticipants(connectionId, new
        {
            type = "participant-left",
            id = connectionId,
            reason
        });
        Console.WriteLine($"Broadcasted participant-left for {name} (ID: {connectionId}, reason: {reason})");
    }

    private List<KeyValuePair<string, WebSocket>> GetParticipantConnectionsExcept(string excludeConnectionId)
    {
        return _connectionService.GetAllConnectionsExcept(excludeConnectionId)
            .Where(kvp => _roomService.HasParticipant(kvp.Key))
            .ToList();
    }

    private async Task TrySendAsync(string connectionId, WebSocket ws, object message)
    {
        try
        {
            await _connectionService.SendIfCurrentAsync(
                connectionId,
                ws,
                cancellationToken => _messageService.SendMessageAsync(ws, message, cancellationToken));
        }
        catch (Exception ex)
        {
            Console.WriteLine($"Error broadcasting to {connectionId}: {ex.Message}");
        }
    }
}
