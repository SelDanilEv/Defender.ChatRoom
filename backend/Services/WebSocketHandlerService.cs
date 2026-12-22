using System.Net.WebSockets;
using System.Text;
using Defender.ChatRoom.Models;
using Microsoft.Extensions.Options;

namespace Defender.ChatRoom.Services;

public class WebSocketHandlerService
{
    public const WebSocketCloseStatus ReplacedConnectionCloseStatus = (WebSocketCloseStatus)4001;
    private const int MaxMessageBytes = 64 * 1024;
    private static readonly Encoding StrictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private enum ReceivedWebSocketMessageKind
    {
        Text,
        Close,
        Binary,
        TooLarge
    }

    private readonly record struct ReceivedWebSocketMessage(
        ReceivedWebSocketMessageKind Kind,
        string? Text = null);

    private readonly SignalingService _signalingService;
    private readonly RoomService _roomService;
    private readonly WebSocketConnectionService _connectionService;
    private readonly RoomOptions _roomOptions;
    private readonly WebSocketMessageService _messageService;
    private readonly DisconnectGraceService _disconnectGraceService;

    public WebSocketHandlerService(
        SignalingService signalingService,
        RoomService roomService,
        WebSocketConnectionService connectionService,
        IOptions<RoomOptions> roomOptions,
        WebSocketMessageService messageService,
        DisconnectGraceService disconnectGraceService)
    {
        _signalingService = signalingService;
        _roomService = roomService;
        _connectionService = connectionService;
        _roomOptions = roomOptions.Value;
        _messageService = messageService;
        _disconnectGraceService = disconnectGraceService;
    }

    public async Task HandleWebSocketAsync(string connectionId, WebSocket ws)
    {
        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Starting WebSocket handler - ClientId: {connectionId}, State: {ws.State}, PingInterval: {Math.Min(_roomOptions.HeartbeatSeconds, 60)}s");
        
        var buffer = new byte[4096];
        using var cts = new CancellationTokenSource();
        var pingInterval = TimeSpan.FromSeconds(Math.Min(_roomOptions.HeartbeatSeconds, 60));

        var heartbeatTask = Task.Run(async () =>
        {
            while (ws.State == WebSocketState.Open && !cts.Token.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(pingInterval, cts.Token);
                    
                    if (ws.State == WebSocketState.Open)
                    {
                        await _messageService.SendRawAsync(ws, "ping", cts.Token);
                    }
                    
                    var participant = _roomService.GetParticipant(connectionId);
                    if (participant != null)
                    {
                        var elapsed = DateTime.UtcNow - participant.LastSeen;
                        if (elapsed.TotalMinutes >= _roomOptions.InactivityMinutes)
                        {
                            await _connectionService.ExecuteIfCurrentAsync(connectionId, ws, () =>
                            {
                                RemoveAndAnnounce(connectionId);
                                return Task.CompletedTask;
                            });
                            using var inactivityCancellation = _messageService.CreateBoundedCancellationTokenSource(cts.Token);
                            await _messageService.SendMessageAsync(
                                ws,
                                new { type = "kicked", reason = "inactivity" },
                                inactivityCancellation.Token);
                            await ws.CloseAsync(
                                WebSocketCloseStatus.NormalClosure,
                                "Inactivity",
                                inactivityCancellation.Token);
                            return;
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Console.WriteLine($"Error in heartbeat task for {connectionId}: {ex.Message}");
                    break;
                }
            }
        }, cts.Token);

        try
        {
            while (ws.State == WebSocketState.Open)
            {
                var receivedMessage = await ReceiveMessageAsync(ws, buffer, cts.Token);

                if (receivedMessage.Kind == ReceivedWebSocketMessageKind.Close)
                {
                    Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] WebSocket close received - ClientId: {connectionId}");
                    break;
                }

                if (receivedMessage.Kind == ReceivedWebSocketMessageKind.TooLarge)
                {
                    Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] WebSocket message too large - ClientId: {connectionId}");
                    break;
                }

                if (receivedMessage.Kind == ReceivedWebSocketMessageKind.Binary)
                {
                    await _messageService.SendMessageAsync(ws, new
                    {
                        type = "error",
                        message = "Binary messages are not supported"
                    });
                    continue;
                }

                if (!_connectionService.ExecuteIfCurrent(
                    connectionId,
                    ws,
                    () => _roomService.UpdateLastSeen(connectionId)))
                {
                    break;
                }

                if (receivedMessage.Text == "pong")
                {
                    continue;
                }

                await _signalingService.ProcessMessageAsync(connectionId, ws, receivedMessage.Text!);
            }
        }
        catch (OperationCanceledException)
        {
            Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] WebSocket handler cancelled - ClientId: {connectionId}, State: {ws.State}");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] WebSocket handler error - ClientId: {connectionId}, Error: {ex.Message}, State: {ws.State}");
        }
        finally
        {
            cts.Cancel();
            try
            {
                await heartbeatTask;
            }
            catch (OperationCanceledException)
            {
            }
            Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] WebSocket handler ended - ClientId: {connectionId}, FinalState: {ws.State}");
        }
    }

    private async Task<ReceivedWebSocketMessage> ReceiveMessageAsync(
        WebSocket ws,
        byte[] transportBuffer,
        CancellationToken cancellationToken)
    {
        using var messageBuffer = new MemoryStream();

        while (true)
        {
            var result = await ws.ReceiveAsync(new ArraySegment<byte>(transportBuffer), cancellationToken);

            if (result.MessageType == WebSocketMessageType.Close)
            {
                return new ReceivedWebSocketMessage(ReceivedWebSocketMessageKind.Close);
            }

            if (result.MessageType == WebSocketMessageType.Binary)
            {
                while (!result.EndOfMessage)
                {
                    result = await ws.ReceiveAsync(new ArraySegment<byte>(transportBuffer), cancellationToken);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        return new ReceivedWebSocketMessage(ReceivedWebSocketMessageKind.Close);
                    }
                }

                return new ReceivedWebSocketMessage(ReceivedWebSocketMessageKind.Binary);
            }

            if (result.Count > MaxMessageBytes - messageBuffer.Length)
            {
                using var closeCancellation = _messageService.CreateBoundedCancellationTokenSource(cancellationToken);
                try
                {
                    await ws.CloseAsync(
                        WebSocketCloseStatus.MessageTooBig,
                        "Message exceeds the maximum allowed size",
                        closeCancellation.Token);
                }
                catch (OperationCanceledException)
                {
                }
                return new ReceivedWebSocketMessage(ReceivedWebSocketMessageKind.TooLarge);
            }

            messageBuffer.Write(transportBuffer, 0, result.Count);

            if (result.EndOfMessage)
            {
                var messageBytes = messageBuffer.ToArray();
                return new ReceivedWebSocketMessage(
                    ReceivedWebSocketMessageKind.Text,
                    StrictUtf8.GetString(messageBytes));
            }
        }
    }

    public async Task CloseReplacedConnectionAsync(string clientId, WebSocket replacedConnection, CancellationToken cancellationToken)
    {
        Console.WriteLine($"Replacing existing connection for client ID: {clientId}");
        try
        {
            using var replacementCancellation = _messageService.CreateBoundedCancellationTokenSource(cancellationToken);
            await replacedConnection.CloseAsync(
                ReplacedConnectionCloseStatus,
                "Replaced by new connection",
                replacementCancellation.Token);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Error closing existing connection - ClientId: {clientId}, Error: {ex.Message}");
        }
        finally
        {
            CleanupConnection(clientId, replacedConnection);
        }
    }

    public void CleanupConnection(string connectionId, WebSocket ws)
    {
        var removed = _connectionService.RemoveConnection(connectionId, ws, () =>
        {
            if (IsDeliberateClientClose(ws.CloseStatus))
            {
                RemoveAndAnnounce(connectionId);
            }
            else
            {
                _disconnectGraceService.Begin(connectionId);
            }
        });

        if (!removed)
        {
            Console.WriteLine($"Skipped cleanup for superseded socket - ClientId: {connectionId}");
            return;
        }

        Console.WriteLine($"Connection {connectionId} removed from connection service");
    }

    private static bool IsDeliberateClientClose(WebSocketCloseStatus? closeStatus) =>
        closeStatus is WebSocketCloseStatus.NormalClosure or WebSocketCloseStatus.EndpointUnavailable;

    private void RemoveAndAnnounce(string connectionId)
    {
        var participant = _roomService.GetParticipant(connectionId);
        if (participant == null)
        {
            Console.WriteLine($"Cleaning up connection for ID: {connectionId} (participant already removed)");
            return;
        }

        Console.WriteLine($"Cleaning up connection for {participant.Name} (ID: {connectionId})");
        _roomService.RemoveParticipant(connectionId);
        _signalingService.BroadcastParticipantLeft(connectionId, participant.Name, "disconnect");
    }
}
