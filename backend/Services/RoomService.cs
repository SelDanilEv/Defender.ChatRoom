using Defender.ChatRoom.Models;

namespace Defender.ChatRoom.Services;

public class RoomService
{
    private readonly Dictionary<string, Participant> _participants = new();
    private readonly object _lockObj = new();

    public void AddParticipant(string connectionId, string name, bool muted)
    {
        lock (_lockObj)
        {
            _participants[connectionId] = new Participant
            {
                Id = connectionId,
                Name = name,
                LastSeen = DateTime.UtcNow,
                Muted = muted
            };
        }
    }

    public Participant? GetParticipant(string connectionId)
    {
        lock (_lockObj)
        {
            return _participants.TryGetValue(connectionId, out var participant) ? participant : null;
        }
    }

    public void UpdateLastSeen(string connectionId)
    {
        lock (_lockObj)
        {
            if (_participants.TryGetValue(connectionId, out var participant))
            {
                participant.LastSeen = DateTime.UtcNow;
            }
        }
    }

    public object? BeginDisconnect(string connectionId)
    {
        lock (_lockObj)
        {
            if (!_participants.TryGetValue(connectionId, out var participant) || participant.DisconnectToken != null)
            {
                return null;
            }

            participant.DisconnectToken = new object();
            return participant.DisconnectToken;
        }
    }

    public Participant? RemoveIfStillDisconnected(string connectionId, object token)
    {
        lock (_lockObj)
        {
            if (!_participants.TryGetValue(connectionId, out var participant)
                || !ReferenceEquals(participant.DisconnectToken, token))
            {
                return null;
            }

            _participants.Remove(connectionId);
            return participant;
        }
    }

    public Participant? TryResume(string connectionId, string? name, bool muted)
    {
        lock (_lockObj)
        {
            if (!_participants.TryGetValue(connectionId, out var participant))
            {
                return null;
            }

            participant.DisconnectToken = null;
            participant.LastSeen = DateTime.UtcNow;
            participant.Muted = muted;
            if (!string.IsNullOrWhiteSpace(name))
            {
                participant.Name = name;
            }

            return participant;
        }
    }

    public void RemoveParticipant(string connectionId)
    {
        lock (_lockObj)
        {
            _participants.Remove(connectionId);
        }
    }

    public List<Participant> GetAllParticipantsExcept(string excludeConnectionId)
    {
        lock (_lockObj)
        {
            return _participants.Values
                .Where(p => p.Id != excludeConnectionId)
                .ToList();
        }
    }

    public bool UpdateMuteState(string connectionId, bool muted)
    {
        lock (_lockObj)
        {
            if (_participants.TryGetValue(connectionId, out var participant))
            {
                if (participant.Muted == muted)
                {
                    return false;
                }
                participant.Muted = muted;
                return true;
            }
        }
        return false;
    }

    public bool HasParticipant(string connectionId)
    {
        lock (_lockObj)
        {
            return _participants.ContainsKey(connectionId);
        }
    }

    public List<Participant> GetAllParticipants()
    {
        lock (_lockObj)
        {
            return _participants.Values.ToList();
        }
    }

    public void ClearAllParticipants()
    {
        lock (_lockObj)
        {
            _participants.Clear();
        }
    }
}
