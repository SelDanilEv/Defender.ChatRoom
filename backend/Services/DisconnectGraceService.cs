using Microsoft.Extensions.Options;

namespace Defender.ChatRoom.Services;

public class DisconnectGraceService
{
    private readonly RoomService _roomService;
    private readonly BroadcastService _broadcastService;
    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _gracePeriod;
    private readonly Dictionary<object, ITimer> _timers = new();
    private readonly object _lockObj = new();

    public DisconnectGraceService(
        RoomService roomService,
        BroadcastService broadcastService,
        IOptions<RoomOptions> roomOptions,
        TimeProvider? timeProvider = null)
    {
        _roomService = roomService;
        _broadcastService = broadcastService;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _gracePeriod = TimeSpan.FromSeconds(Math.Max(0, roomOptions.Value.DisconnectGraceSeconds));
    }

    public void Begin(string connectionId)
    {
        var token = _roomService.BeginDisconnect(connectionId);
        if (token == null)
        {
            return;
        }

        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Connection lost, waiting for resume - ClientId: {connectionId}, GraceSeconds: {_gracePeriod.TotalSeconds}");
        var timer = _timeProvider.CreateTimer(
            _ => Expire(connectionId, token),
            null,
            Timeout.InfiniteTimeSpan,
            Timeout.InfiniteTimeSpan);
        lock (_lockObj)
        {
            _timers[token] = timer;
        }

        timer.Change(_gracePeriod, Timeout.InfiniteTimeSpan);
    }

    private void Expire(string connectionId, object token)
    {
        lock (_lockObj)
        {
            if (_timers.Remove(token, out var timer))
            {
                timer.Dispose();
            }
        }

        var participant = _roomService.RemoveIfStillDisconnected(connectionId, token);
        if (participant != null)
        {
            _broadcastService.BroadcastParticipantLeft(connectionId, participant.Name, "disconnect");
        }
    }
}
